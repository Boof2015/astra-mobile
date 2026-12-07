// Queue handles and artwork URLs use the in-memory source registry. The Android
// player resolves a handle when it opens a track or seeks to a new byte range.

import type { Track } from '@/types/audio';
import type { RemoteConnectionConfig } from '@/types/remote';
import { getResolvedRemoteConfig, requirePlaybackConfig, type ResolvedRemoteConfig } from './remoteConfig';
import { buildSubsonicCoverArtUrl, buildSubsonicStreamUrl, buildSubsonicTrackPath, subsonicEndpointUrl } from './subsonic';
import { buildJellyfinCoverArtUrl, buildJellyfinTrackPath, normalizeJellyfinBaseUrl } from './jellyfin';

function connection(cfg: ResolvedRemoteConfig): RemoteConnectionConfig {
  return { baseUrl: cfg.baseUrl, username: cfg.username, password: cfg.password };
}

function originalAudioKey(cfg: ResolvedRemoteConfig, track: Track, address: string): string {
  const endpoint = new URL(address);
  endpoint.search = '';
  endpoint.password = '';
  // The provider account and catalog audio revision survive token rotation and cold starts.
  return JSON.stringify([1, cfg.type, cfg.id, endpoint.href, cfg.username.trim(), track.sourceTrackId,
    'original', track.sourcePath, track.duration, track.format, track.codec, track.sampleRate,
    track.bitDepth, track.channels, track.bitrate]);
}

/** Android resolves a queued handle against the current source on each data-source open. */
export function streamRequestForTrack(track: Track): { url: string; retainedAudioKey?: string } | null {
  if (!track.sourceType || track.sourceType === 'local') return null;
  if (track.sourceId == null || !track.sourceTrackId) return null;
  const cfg = getResolvedRemoteConfig(track.sourceId);
  if (!cfg || cfg.type !== track.sourceType) return null;

  if (cfg.type === 'subsonic') {
    return {
      url: buildSubsonicTrackPath(cfg.id, track.sourceTrackId) + '?generation=' + cfg.generation,
      retainedAudioKey: originalAudioKey(cfg, track, subsonicEndpointUrl(cfg.baseUrl, 'stream').href),
    };
  }
  if (cfg.type === 'jellyfin') {
    return {
      url: buildJellyfinTrackPath(cfg.id, track.sourceTrackId) + '?generation=' + cfg.generation,
      retainedAudioKey: originalAudioKey(cfg, track, normalizeJellyfinBaseUrl(cfg.baseUrl)),
    };
  }
  return null;
}

export function resolveSubsonicPlaybackUrl(sourceId: number, generation: number, trackId: string): string {
  return buildSubsonicStreamUrl(requirePlaybackConfig(sourceId, generation, 'subsonic'), trackId);
}

/** Placeholder the native Android Auto artwork provider substitutes with the cover id. */
const ART_ID_PLACEHOLDER = '__ASTRA_ART_ID__';

/**
 * Build a self-contained cover-art URL with an `__ASTRA_ART_ID__` placeholder in place of
 * the cover id, for the given remote source. SecureStore retains the template; source
 * initialization registers it in native process memory for Android Auto artwork.
 * Returns null when the source is not loaded/authenticated yet.
 */
export function buildCoverArtUrlTemplate(sourceId: number): string | null {
  const cfg = getResolvedRemoteConfig(sourceId);
  if (!cfg) return null;

  if (cfg.type === 'subsonic') {
    return buildSubsonicCoverArtUrl(connection(cfg), ART_ID_PLACEHOLDER);
  }
  if (cfg.type === 'jellyfin') {
    if (!cfg.accessToken) return null;
    return buildJellyfinCoverArtUrl(connection(cfg), ART_ID_PLACEHOLDER, cfg.accessToken);
  }
  return null;
}

/** Build the cover-art URL for a remote track, or null if unavailable. */
export function artworkUrlForTrack(
  track: Pick<Track, 'sourceType' | 'sourceId' | 'artworkSourceId'>,
  options: { size?: number } = {}
): string | null {
  if (!track.sourceType || track.sourceType === 'local') return null;
  if (track.sourceId == null || !track.artworkSourceId) return null;
  const cfg = getResolvedRemoteConfig(track.sourceId);
  if (!cfg) return null;

  if (cfg.type === 'subsonic') {
    return buildSubsonicCoverArtUrl(connection(cfg), track.artworkSourceId, {
      size: options.size,
    });
  }
  if (cfg.type === 'jellyfin') {
    if (!cfg.accessToken) return null;
    return buildJellyfinCoverArtUrl(connection(cfg), track.artworkSourceId, cfg.accessToken, {
      maxWidth: options.size,
    });
  }
  return null;
}
