// Remote sources (Subsonic/Jellyfin) — config, connection test, and catalog sync.
// SQLite (remote_sources) + expo-secure-store (passwords) are the source of truth;
// this store mirrors the rows in memory and tracks per-source sync progress.
//
// The decrypted config + cached Jellyfin token are pushed into the synchronous
// registry (services/remoteConfig) so the library UI and playback can build URLs.

import { AstraCar } from '../../modules/astra-car';
import { create } from 'zustand';
import { AstraLibraryData } from '../../modules/astra-library-scanner';
import { buildCoverArtUrlTemplate } from '@/services/remoteUrls';
import {
  deleteRemoteSecret,
  getRemoteSecret,
  getRemoteSecureAuth,
  setRemoteArtAuth,
  setRemoteSecret,
  setRemoteSecureAuth,
} from '@/services/remoteCredentials';
import {
  clearResolvedRemoteConfig,
  getResolvedRemoteConfig,
  setResolvedRemoteConfig,
  updateResolvedRemoteAuth,
} from '@/services/remoteConfig';
import {
  authenticateJellyfin,
  checkJellyfinSession,
  buildJellyfinDeviceId,
  buildJellyfinOriginalStreamUrl,
  buildJellyfinStreamRequestHeaders,
  testJellyfinConnection,
  type JellyfinAuthContext,
} from '@/services/jellyfin';
import { RemoteSourceOfflineError } from '@/services/remoteTransport';
import { testSubsonicConnection } from '@/services/subsonic';
import { checkRemoteSyncSignal, syncRemoteSource, withRemoteSourceWrite } from '@/library/remoteSync';
import { useLibraryStore } from '@/stores/libraryStore';
import type {
  RemoteConnectionConfig,
  RemoteSourceCreateInput,
  RemoteSourceRow,
  RemoteSourceTestInput,
  RemoteSourceTestResult,
  RemoteSourceUpdateInput,
  RemoteSyncProgress,
} from '@/types/remote';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Hydrate the synchronous URL-building registry for one source (loads its secret). */
async function hydrateRegistry(source: RemoteSourceRow): Promise<RemoteConnectionConfig | null> {
  if (!source.enabled) {
    AstraCar.registerArtworkSource(source.id, null);
    clearResolvedRemoteConfig(source.id);
    return null;
  }
  const [password, auth] = await Promise.all([
    getRemoteSecret(source.id),
    getRemoteSecureAuth(source.id),
  ]);
  if (password == null) {
    clearResolvedRemoteConfig(source.id);
    AstraCar.registerArtworkSource(source.id, null);
    return null;
  }
  setResolvedRemoteConfig({
    id: source.id,
    type: source.type,
    baseUrl: source.base_url,
    username: source.username,
    password,
    accessToken: auth.accessToken ?? undefined,
    userId: auth.userId ?? undefined,
  });
  await persistArtAuthIfNeeded(source);
  return { baseUrl: source.base_url, username: source.username, password };
}

/**
 * Keep the cover-art URL template in SecureStore and register it in native memory. Done once per source (stable Subsonic salt; Jellyfin token); regenerated when
 * credentials change (updateSource clears it) or a Jellyfin token is refreshed.
 * Requires the source's config to already be in the registry.
 */
async function persistArtAuthIfNeeded(source: RemoteSourceRow): Promise<void> {
  const cached = (await getRemoteSecureAuth(source.id)).artAuth;
  const template = cached ?? buildCoverArtUrlTemplate(source.id);
  if (template && !cached) await setRemoteArtAuth(source.id, template);
  AstraCar.registerArtworkSource(source.id, template ?? null);
}

const activeSyncs = new Map<number, AbortController>();

function cancelSourceSync(id: number): void {
  const active = activeSyncs.get(id);
  if (!active) return;
  active.abort();
  activeSyncs.delete(id);
  useRemoteSourcesStore.setState(state => ({ progressById: { ...state.progressById, [id]: null } }));
}

// Call while holding the source write lock so an edit cannot interleave with these writes.
async function saveJellyfinAuth(id: number, config: RemoteConnectionConfig, auth: JellyfinAuthContext) {
  await setRemoteSecureAuth(id, { ...auth, deviceId: buildJellyfinDeviceId(config) });
  updateResolvedRemoteAuth(id, auth);
  const artTemplate = buildCoverArtUrlTemplate(id);
  await setRemoteArtAuth(id, artTemplate);
  AstraCar.registerArtworkSource(id, artTemplate);
}

/** Ensure a usable Jellyfin token, authenticating + persisting it if missing. */
async function ensureJellyfinAuth(
  source: RemoteSourceRow,
  config: RemoteConnectionConfig,
  signal: AbortSignal,
): Promise<JellyfinAuthContext> {
  const cached = await getRemoteSecureAuth(source.id);
  checkRemoteSyncSignal(signal);
  if (cached.accessToken && cached.userId) {
    return { accessToken: cached.accessToken, userId: cached.userId };
  }
  const auth = await authenticateJellyfin(config, { signal });
  await withRemoteSourceWrite(source.id, () => saveJellyfinAuth(source.id, config, auth), signal);
  return auth;
}

const playbackSignIns = new Map<number, Promise<JellyfinAuthContext>>();

export async function resolveJellyfinPlaybackRequest(
  sourceId: number, generation: number, trackId: string, rejectedToken: string | null, allowSignIn = true,
) {
  const config = getResolvedRemoteConfig(sourceId);
  if (!config || config.type !== 'jellyfin' || config.generation !== generation) {
    throw new Error('Jellyfin source changed. Select the track again from your library.');
  }
  let token = config.accessToken;
  const url = buildJellyfinOriginalStreamUrl(config, trackId);
  if (!token || token === rejectedToken) {
    if (!allowSignIn) return { url, headers: null };
    let signIn = playbackSignIns.get(generation);
    if (!signIn) {
      signIn = authenticateJellyfin(config, { retries: 0 }).then(async auth => {
        await withRemoteSourceWrite(sourceId, async () => {
          const current = getResolvedRemoteConfig(sourceId);
          if (current?.generation !== generation || (current.userId && current.userId !== auth.userId)) {
            throw new Error('Jellyfin source changed. Select the track again from your library.');
          }
          await saveJellyfinAuth(sourceId, config, auth);
        });
        return auth;
      }).finally(() => playbackSignIns.delete(generation));
      playbackSignIns.set(generation, signIn);
    }
    token = (await signIn).accessToken;
  }
  if (getResolvedRemoteConfig(sourceId)?.generation !== generation) {
    throw new Error('Jellyfin source changed. Select the track again from your library.');
  }
  return {
    url,
    headers: buildJellyfinStreamRequestHeaders(config, token),
  };
}

interface RemoteSourcesStore {
  sources: RemoteSourceRow[];
  initialized: boolean;
  /** Per-source live sync progress (null = not syncing). */
  progressById: Record<number, RemoteSyncProgress | null>;

  init: () => Promise<void>;
  refresh: () => Promise<void>;
  testSource: (input: RemoteSourceTestInput) => Promise<RemoteSourceTestResult>;
  createSource: (input: RemoteSourceCreateInput) => Promise<RemoteSourceRow>;
  updateSource: (id: number, input: RemoteSourceUpdateInput) => Promise<void>;
  deleteSource: (id: number, purgeTracks?: boolean, expectedCount?: number) => Promise<void>;
  syncSource: (id: number) => Promise<void>;
  syncAll: () => Promise<void>;
}

let initPromise: Promise<void> | null = null;
let recoverySubscriptionInstalled = false;

export const useRemoteSourcesStore = create<RemoteSourcesStore>((set, get) => ({
  sources: [],
  initialized: false,
  progressById: {},

  init: () => {
    if (get().initialized) return Promise.resolve();
    if (!initPromise) {
      initPromise = (async () => {
        const sources = await AstraLibraryData.listRemoteSources<RemoteSourceRow>();
        // Populate the URL registry from cached config/token (no network on launch).
        await Promise.all(sources.filter(s => s.enabled).map(s => withRemoteSourceWrite(s.id, async () => {
          const current = await AstraLibraryData.getRemoteSource<RemoteSourceRow>(s.id);
          if (current) await hydrateRegistry(current);
        })));
        await get().refresh();
        set({ initialized: true });
        if (!recoverySubscriptionInstalled) {
          recoverySubscriptionInstalled = true;
          AstraLibraryData.addListener('onLibraryStatus', (status) => {
            if (status.status === 'rebuilding') {
              void get().syncAll();
            }
          });
        }
        if (AstraLibraryData.getCurrentStatus().status === 'rebuilding') {
          void get().syncAll();
        }
        // The library's initial refresh may have run before the registry was hydrated,
        // leaving remote artwork URLs unresolved — refresh once more now that it's ready.
        if (sources.length > 0) {
          await useLibraryStore.getState().refresh();
        }
      })().catch((error) => {
        initPromise = null;
        throw error;
      });
    }
    return initPromise;
  },

  refresh: async () => {
    set({ sources: await AstraLibraryData.listRemoteSources<RemoteSourceRow>() });
  },

  testSource: async (input) => {
    try {
      const config: RemoteConnectionConfig = {
        baseUrl: input.baseUrl,
        username: input.username,
        password: input.password,
      };
      if (input.type === 'subsonic') {
        await testSubsonicConnection(config);
      } else {
        await testJellyfinConnection(config);
      }
      return { ok: true, message: 'Connection successful.' };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  },

  createSource: async (input) => {
    const config: RemoteConnectionConfig = {
      baseUrl: input.baseUrl,
      username: input.username,
      password: input.password,
    };

    // Validate before persisting anything.
    let auth: JellyfinAuthContext | null = null;
    if (input.type === 'subsonic') {
      await testSubsonicConnection(config);
    } else {
      auth = await authenticateJellyfin(config);
    }

    const row = await AstraLibraryData.createRemoteSource<RemoteSourceRow>(
      input.type,
      input.name,
      input.baseUrl,
      input.username,
      input.enabled
    );
    await withRemoteSourceWrite(row.id, async () => {
      await setRemoteSecret(row.id, input.password);

      if (auth) {
        await setRemoteSecureAuth(row.id, {
          accessToken: auth.accessToken,
          userId: auth.userId,
          deviceId: buildJellyfinDeviceId(config),
        });
      }

      await hydrateRegistry(row);
    });

    await get().refresh();
    // Kick off the first sync in the background (don't block the add flow).
    void get().syncSource(row.id);
    return row;
  },

  updateSource: async (id, input) => {
    const credentialsChanged = input.baseUrl !== undefined || input.username !== undefined || !!input.password;
    if (input.enabled === false || credentialsChanged) cancelSourceSync(id);
    await withRemoteSourceWrite(id, async () => {
      const existing = await AstraLibraryData.getRemoteSource<RemoteSourceRow>(id);
      if (!existing) return;
      if (credentialsChanged) {
        clearResolvedRemoteConfig(id);
        AstraCar.registerArtworkSource(id, null);
        await setRemoteSecureAuth(id, { accessToken: null, userId: null, deviceId: null });
        await setRemoteArtAuth(id, null);
      }
      if (input.password) await setRemoteSecret(id, input.password);
      await AstraLibraryData.updateRemoteSource(id, {
        name: input.name,
        base_url: input.baseUrl,
        username: input.username,
        enabled: input.enabled,
      });
      const updated = await AstraLibraryData.getRemoteSource<RemoteSourceRow>(id);
      if (updated) await hydrateRegistry(updated);
    });
    await get().refresh();
    if (input.enabled !== undefined) await useLibraryStore.getState().refresh();
  },

  deleteSource: async (id, purgeTracks = false, expectedCount) => {
    cancelSourceSync(id);
    await withRemoteSourceWrite(id, async () => {
      if (expectedCount !== undefined && await AstraLibraryData.countRemoteSourceTracks(id) !== expectedCount) {
        throw new Error('The track count changed. Review the updated count and try again.');
      }
      await AstraLibraryData.deleteRemoteSource(id, purgeTracks);
      AstraCar.registerArtworkSource(id, null);
      clearResolvedRemoteConfig(id);
      await deleteRemoteSecret(id);
    });
    await get().refresh();
    await useLibraryStore.getState().refresh();
  },

  syncSource: async (id) => {
    if (activeSyncs.has(id)) return;
    const controller = new AbortController();
    const { signal } = controller;
    activeSyncs.set(id, controller);
    const onProgress = (progress: RemoteSyncProgress) => {
      if (!signal.aborted) set(state => ({ progressById: { ...state.progressById, [id]: progress } }));
    };
    let wasOffline = false;
    let reachable = false;
    let probe: (() => Promise<void>) | undefined;
    onProgress({ phase: 'connecting', current: 0, total: 0, detail: null });

    try {
      const connection = await withRemoteSourceWrite(id, async () => {
        const source = await AstraLibraryData.getRemoteSource<RemoteSourceRow>(id);
        if (!source?.enabled) return null;
        wasOffline = source.last_status === 'offline';
        const config = await hydrateRegistry(source);
        if (!config) throw new Error('Missing stored password.');
        return { source, config };
      }, signal);
      if (!connection) return;
      checkRemoteSyncSignal(signal);
      const { source, config } = connection;
      const authContext = source.type === 'jellyfin' ? await ensureJellyfinAuth(source, config, signal) : undefined;
      probe = authContext ? () => checkJellyfinSession(config, authContext, signal)
        : () => testSubsonicConnection(config, { signal, retries: 0 });
      if (wasOffline) {
        await probe();
        reachable = true;
        await withRemoteSourceWrite(id, () => AstraLibraryData.setRemoteSourceStatus(id, 'reachable', null), signal);
      }
      const result = await syncRemoteSource(source, config, { onProgress, authContext, signal });
      await withRemoteSourceWrite(id, () => AstraLibraryData.setRemoteSourceStatus(id, 'ok', result.userStateWarning), signal);
      await useLibraryStore.getState().refresh();
    } catch (error) {
      // A failing catalog endpoint can coexist with a healthy server. Probe outside
      // the write lock so a disable or removal can still cancel this request.
      if (error instanceof RemoteSourceOfflineError && probe && !wasOffline && !signal.aborted) {
        reachable = await probe().then(() => true, () => false);
      }
      if (!signal.aborted) await withRemoteSourceWrite(id, async () => {
        if (signal.aborted) return;
        const status = !reachable && (wasOffline || error instanceof RemoteSourceOfflineError) ? 'offline' : 'error';
        await AstraLibraryData.setRemoteSourceStatus(id, status, errorMessage(error));
      });
    } finally {
      if (activeSyncs.get(id) === controller) {
        activeSyncs.delete(id);
        set(state => ({ progressById: { ...state.progressById, [id]: null } }));
        await get().refresh();
      }
    }
  },

  syncAll: async () => {
    const enabled = get().sources.filter((source) => source.enabled);
    for (const source of enabled) {
      await get().syncSource(source.id);
    }
  },
}));
