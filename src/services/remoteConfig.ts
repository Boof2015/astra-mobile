// In-memory registry of resolved remote-source configs (incl. the decrypted password
// and cached Jellyfin token), keyed by remote_sources.id. Populated by the remote
// sources store on init / create / update; read synchronously by remoteUrls.ts so the
// library UI and playback can build stream/cover URLs without an async hop.
//
// This is a plain module Map (not zustand) on purpose — secrets never enter store
// state / devtools, and lookups are synchronous.

import type { RemoteSourceType } from '@/types/remote';

export interface ResolvedRemoteConfig {
  id: number;
  type: RemoteSourceType;
  baseUrl: string;
  username: string;
  password: string;
  /** Jellyfin only. */
  accessToken?: string;
  userId?: string;
}

const registry = new Map<number, ResolvedRemoteConfig & { generation: number }>();
// A native player may outlive a JS runtime. Its queued account handles must expire too.
let nextGeneration = Date.now();

export function setResolvedRemoteConfig(config: ResolvedRemoteConfig): void {
  const old = registry.get(config.id);
  const sameAccount = old && old.type === config.type && old.baseUrl === config.baseUrl &&
    old.username === config.username && old.password === config.password &&
    (!old.userId || !config.userId || old.userId === config.userId);
  registry.set(config.id, { ...config, generation: sameAccount ? old.generation : nextGeneration++ });
}

export function getResolvedRemoteConfig(id: number) {
  return registry.get(id);
}

export function requirePlaybackConfig(id: number, generation: number, provider: RemoteSourceType) {
  const config = registry.get(id);
  if (config?.type !== provider || config.generation !== generation) {
    const label = provider === 'subsonic' ? 'Subsonic' : 'Jellyfin';
    throw new Error(`${label} source changed. Select the track again from your library.`);
  }
  return config;
}

export function updateResolvedRemoteAuth(
  id: number,
  auth: { accessToken: string; userId: string }
): void {
  const existing = registry.get(id);
  if (existing) {
    existing.accessToken = auth.accessToken;
    existing.userId = auth.userId;
  }
}

export function clearResolvedRemoteConfig(id: number): void {
  registry.delete(id);
}
