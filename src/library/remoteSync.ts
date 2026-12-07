// Remote catalog sync orchestration (M5). Mirrors src/library/scanner.ts for local
// folders: fetch the server catalog -> upsert into `tracks` -> prune removed tracks.
// The caller (remoteSourcesStore) owns status/progress writes and libraryStore.refresh.

import { AstraLibraryData } from '../../modules/astra-library-scanner';
import {
  buildSubsonicTrackPath,
  fetchSubsonicStarredTrackIds,
  syncSubsonicCatalog,
  syncSubsonicPlaylists,
} from '@/services/subsonic';
import { syncJellyfinCatalog, type JellyfinAuthContext } from '@/services/jellyfin';
import type {
  RemoteConnectionConfig,
  RemoteCatalogTrack,
  RemoteSourceRow,
  RemoteSyncProgress,
} from '@/types/remote';

const UPSERT_BATCH = 200;

export interface SyncRemoteResult {
  tracksScanned: number;
  removed: number;
  userStateWarning: string | null;
}

export interface SyncRemoteOptions {
  onProgress?: (progress: RemoteSyncProgress) => void;
  /** Reuse an already-obtained Jellyfin auth (avoids a second AuthenticateByName). */
  authContext?: JellyfinAuthContext;
  signal?: AbortSignal;
}

export function checkRemoteSyncSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Remote sync was cancelled.');
}

// Order database and credential changes for one source. Network reads stay
// outside the queue so a slow server cannot block editing or removing it.
const pendingWrites = new Map<number, Promise<unknown>>();

export async function withRemoteSourceWrite<T>(
  id: number,
  write: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const previous = pendingWrites.get(id) ?? Promise.resolve();
  const run = () => {
    checkRemoteSyncSignal(signal);
    return write();
  };
  const task = previous.then(run, run);
  pendingWrites.set(id, task);
  try {
    return await task;
  } finally {
    if (pendingWrites.get(id) === task) pendingWrites.delete(id);
  }
}

async function refreshSubsonicUserState(
  sourceId: number,
  config: RemoteConnectionConfig,
  options: SyncRemoteOptions
): Promise<string | null> {
  const [starred, playlists] = await Promise.allSettled([
    fetchSubsonicStarredTrackIds(config, options),
    syncSubsonicPlaylists(sourceId, config, options),
  ]);
  if (options.signal?.aborted) return 'Catalog synced. Personal data refresh was cancelled.';
  const favorites = starred.status === 'fulfilled'
    ? starred.value.map(id => buildSubsonicTrackPath(sourceId, id))
    : null;
  const mirrors = playlists.status === 'fulfilled' ? playlists.value : null;
  if (favorites === null && mirrors === null) return 'Catalog synced. Favorites and playlists could not be refreshed.';
  try {
    await withRemoteSourceWrite(sourceId,
      () => AstraLibraryData.replaceRemoteUserState(sourceId, 'subsonic', favorites, mirrors), options.signal);
  } catch {
    return 'Catalog synced. Personal data could not be saved.';
  }
  if (favorites === null) return 'Catalog synced. Favorites could not be refreshed.';
  if (mirrors === null) return 'Catalog synced. Playlists could not be refreshed.';
  return null;
}

export async function syncRemoteSource(
  source: RemoteSourceRow,
  config: RemoteConnectionConfig,
  options: SyncRemoteOptions = {}
): Promise<SyncRemoteResult> {
  options.onProgress?.({ phase: 'connecting', current: 0, total: 0, detail: null });

  const syncId = await withRemoteSourceWrite(source.id,
    () => AstraLibraryData.beginRemoteSync(source.id, source.type), options.signal);
  let streamedTracks = 0;
  const appendTracks = async (tracks: RemoteCatalogTrack[]) => {
    for (let index = 0; index < tracks.length; index += UPSERT_BATCH) {
      checkRemoteSyncSignal(options.signal);
      const batch = tracks.slice(index, index + UPSERT_BATCH);
      await AstraLibraryData.appendRemoteTracks(syncId, batch);
      streamedTracks += batch.length;
      options.onProgress?.({
        phase: 'saving',
        current: streamedTracks,
        total: streamedTracks,
        detail: null,
      });
    }
  };

  // Free the Room staging generation even if the transport ignores an abort.
  let aborting: Promise<void> | undefined;
  const discard = () => aborting ??= AstraLibraryData.abortRemoteSync(syncId).catch(() => {});
  options.signal?.addEventListener('abort', discard);
  let committed;
  try {
    checkRemoteSyncSignal(options.signal);
    const catalogOptions = { ...options, collectTracks: false, onTracksBatch: appendTracks };
    if (source.type === 'subsonic') {
      await syncSubsonicCatalog(source.id, config, catalogOptions);
    } else {
      await syncJellyfinCatalog(source.id, config, catalogOptions);
    }
    committed = await withRemoteSourceWrite(source.id, () => AstraLibraryData.commitRemoteSync(syncId), options.signal);
  } catch (error) {
    await discard();
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', discard);
  }
  checkRemoteSyncSignal(options.signal);
  const userStateWarning = source.type === 'subsonic'
    ? await refreshSubsonicUserState(source.id, config, options)
    : null;
  return { tracksScanned: committed.tracksScanned, removed: committed.removed, userStateWarning };
}
