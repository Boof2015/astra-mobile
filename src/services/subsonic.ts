// Subsonic client — ported from desktop Astra (src/main/services/subsonic.ts).
// ExoPlayer and expo-image fetch the signed stream and cover URLs directly.

import { getRandomValues } from 'expo-crypto';
import { fetchRemote } from '@/services/remoteTransport';
import { md5Hex } from '@/lib/hash';
import type {
  RemoteCatalogTrack,
  RemoteConnectionConfig,
  RemotePlaylist,
  RemotePlaylistTrack,
  RemoteSyncProgress,
} from '@/types/remote';

const SUBSONIC_API_VERSION = '1.16.1';
const SUBSONIC_CLIENT_ID = 'astra';
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_RETRIES = 1;
const MAX_SYNC_CONCURRENCY = 4;

export interface SubsonicRequestOptions {
  timeoutMs?: number;
  retries?: number;
  signal?: AbortSignal;
}

export interface SubsonicCatalogSyncOptions extends SubsonicRequestOptions {
  onProgress?: (progress: RemoteSyncProgress) => void;
  /** Awaited after each bounded batch so callers can stream directly to native storage. */
  onTracksBatch?: (tracks: RemoteCatalogTrack[]) => Promise<void>;
  /** Defaults to true for compatibility; sync orchestration disables collection. */
  collectTracks?: boolean;
}

export interface SubsonicCatalogSyncResult {
  artistsScanned: number;
  albumsScanned: number;
  tracksScanned: number;
  tracks: RemoteCatalogTrack[];
}

interface SubsonicResponseEnvelope {
  'subsonic-response'?: {
    status?: string;
    error?: { code?: number; message?: string };
    [key: string]: unknown;
  };
}

interface SubsonicCatalogRef {
  id: string;
  count?: number;
}

interface SubsonicPlaylistRef {
  id: string;
  name: string;
  songCount: unknown;
}

interface SubsonicAlbumSongs {
  coverArtId: string | null;
  songs: SubsonicSong[];
}

interface SubsonicSong {
  artists?: unknown;
  albumArtists?: unknown;
  id?: unknown;
  title?: unknown;
  artist?: unknown;
  album?: unknown;
  albumArtist?: unknown;
  coverArt?: unknown;
  duration?: unknown;
  track?: unknown;
  discNumber?: unknown;
  year?: unknown;
  genre?: unknown;
  suffix?: unknown;
  contentType?: unknown;
  bitRate?: unknown;
  samplingRate?: unknown;
  sampleRate?: unknown;
  bitDepth?: unknown;
  channelCount?: unknown;
  replayGain?: { trackGain?: unknown; albumGain?: unknown } | null;
  path?: unknown;
}

function asArray<T>(value: unknown): T[] {
  if (!value) return [];
  return Array.isArray(value) ? (value as T[]) : [value as T];
}

function toTrimmedText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toFiniteInteger(value: unknown): number | null {
  const parsed = toFiniteNumber(value);
  if (parsed == null) return null;
  const integer = Math.trunc(parsed);
  return Number.isFinite(integer) ? integer : null;
}

function toPositiveInteger(value: unknown): number | null {
  const number = toFiniteNumber(value);
  return number !== null && Number.isInteger(number) && number > 0 ? number : null;
}

function replayGainDb(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeSubsonicFormat(song: SubsonicSong): string {
  const suffix = toTrimmedText(song.suffix);
  if (suffix) return suffix.toLowerCase();

  const pathValue = toTrimmedText(song.path);
  if (pathValue && pathValue.includes('.')) {
    const ext = pathValue.split('.').pop()?.trim().toLowerCase();
    if (ext) return ext;
  }

  const contentType = toTrimmedText(song.contentType);
  if (contentType?.includes('/')) {
    const subtype = contentType.split('/')[1]?.trim().toLowerCase();
    if (subtype) return subtype;
  }

  return 'unknown';
}

export function normalizeSubsonicBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    throw new Error('Server URL is required.');
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    throw new Error('Server URL is invalid.');
  }

  const protocol = parsedUrl.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error('Server URL must use http:// or https://');
  }

  parsedUrl.hash = '';
  parsedUrl.search = '';
  parsedUrl.pathname = parsedUrl.pathname.replace(/\/+$/, '');
  return parsedUrl.toString().replace(/\/+$/, '');
}

function buildAuthQuery(
  config: RemoteConnectionConfig,
  options: { includeFormat?: boolean } = {}
): Record<string, string> {
  const username = config.username.trim();
  const password = config.password;
  if (!username) {
    throw new Error('Username is required.');
  }
  if (!password) {
    throw new Error('Password is required.');
  }

  const bytes = getRandomValues(new Uint8Array(6));
  const salt = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  const token = md5Hex(`${password}${salt}`);

  const query: Record<string, string> = {
    u: username,
    t: token,
    s: salt,
    v: SUBSONIC_API_VERSION,
    c: SUBSONIC_CLIENT_ID,
  };
  if (options.includeFormat !== false) {
    query.f = 'json';
  }
  return query;
}

export function subsonicEndpointUrl(baseUrl: string, endpoint: string): URL {
  return new URL(`${normalizeSubsonicBaseUrl(baseUrl)}/rest/${endpoint}.view`);
}

function buildSubsonicEndpointUrl(
  config: RemoteConnectionConfig,
  endpoint: string,
  params: Record<string, string | number | boolean | null | undefined>,
  options: { includeFormat?: boolean } = {}
): URL {
  const url = subsonicEndpointUrl(config.baseUrl, endpoint);
  const auth = buildAuthQuery(config, options);
  for (const [key, value] of Object.entries(auth)) {
    url.searchParams.set(key, value);
  }
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

function mergeAbortSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeoutId);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

async function requestSubsonicJson(
  config: RemoteConnectionConfig,
  endpoint: string,
  params: Record<string, string | number | boolean | null | undefined>,
  options: SubsonicRequestOptions = {}
): Promise<Record<string, unknown>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = Math.max(0, options.retries ?? DEFAULT_RETRIES);
  const url = buildSubsonicEndpointUrl(config, endpoint, params, { includeFormat: true });

  let lastError: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (options.signal?.aborted) throw new Error('Remote request was cancelled.');
    const merged = mergeAbortSignals(options.signal, timeoutMs);
    try {
      const response = await fetchRemote(url, { method: 'GET', signal: merged.signal });
      if (!response.ok) {
        throw new Error(`Subsonic request failed (${response.status})`);
      }

      const json = (await response.json()) as SubsonicResponseEnvelope;
      const envelope = json['subsonic-response'];
      if (!envelope || typeof envelope !== 'object') {
        throw new Error('Invalid Subsonic response payload.');
      }
      if (envelope.status !== 'ok') {
        const message = toTrimmedText(envelope.error?.message) ?? 'Subsonic request failed.';
        throw new Error(message);
      }

      return envelope as Record<string, unknown>;
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted || attempt >= retries) throw error;
    } finally {
      merged.cleanup();
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Subsonic request failed.');
}

async function runWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>
): Promise<R[]> {
  if (values.length === 0) return [];

  const maxWorkers = Math.max(1, Math.min(concurrency, values.length));
  const results: R[] = new Array(values.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (nextIndex < values.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await worker(values[currentIndex], currentIndex);
    }
  };

  // Stop handing out work after a failed read and drain requests already in
  // flight before the caller clears its sync progress or retries.
  const workers = Array.from({ length: maxWorkers }, () => runWorker().catch(error => {
    nextIndex = values.length;
    throw error;
  }));
  const settled = await Promise.allSettled(workers);
  const failure = settled.find(result => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
  return results;
}

export async function testSubsonicConnection(
  config: RemoteConnectionConfig,
  options: SubsonicRequestOptions = {}
): Promise<void> {
  await requestSubsonicJson(config, 'ping', {}, options);
}

function catalogCount(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw new Error('Subsonic returned an invalid catalog count.');
  }
  return count;
}

function catalogRefs(rows: Record<string, unknown>[], countKey: 'albumCount' | 'songCount'): SubsonicCatalogRef[] {
  const refs = new Map<string, SubsonicCatalogRef>();
  for (const row of rows) {
    const id = snapshotId(row);
    const count = catalogCount(row[countKey]);
    const previous = refs.get(id)?.count;
    if (previous !== undefined && count !== undefined && previous !== count) {
      throw new Error('The Subsonic catalog changed during refresh.');
    }
    refs.set(id, { id, count: count ?? previous });
  }
  return [...refs.values()];
}

function catalogChildren(
  detail: Record<string, unknown>,
  ref: SubsonicCatalogRef,
  child: 'album' | 'song',
  countKey: 'albumCount' | 'songCount'
): Record<string, unknown>[] {
  if (detail.id !== undefined && snapshotId(detail) !== ref.id) {
    throw new Error('Subsonic returned a catalog detail for a different ID.');
  }
  const rows = snapshotRows(detail[child]);
  const unique = new Set(rows.map(snapshotId)).size;
  const detailCount = catalogCount(detail[countKey]);
  if ((detail[child] === undefined && detailCount === undefined && ref.count === undefined) ||
      (detailCount !== undefined && detailCount !== unique) ||
      (ref.count !== undefined && ref.count !== unique)) {
    throw new Error('Subsonic returned an incomplete catalog detail.');
  }
  return rows;
}

function mapSongToCatalogTrack(
  sourceId: number,
  song: SubsonicSong,
  fallbackCoverArtId: string | null
): RemoteCatalogTrack | null {
  const sourceTrackId = toTrimmedText(song.id);
  if (!sourceTrackId) return null;

  const title = toTrimmedText(song.title) ?? `Track ${sourceTrackId}`;
  const artist = toTrimmedText(song.artist) ?? 'Unknown Artist';
  const album = toTrimmedText(song.album) ?? 'Unknown Album';
  const albumArtist = toTrimmedText(song.albumArtist);
  const duration = toFiniteNumber(song.duration);
  const bitrate = toFiniteInteger(song.bitRate);
  const sampleRate = toPositiveInteger(song.samplingRate) ?? toPositiveInteger(song.sampleRate);
  const bitDepth = toFiniteInteger(song.bitDepth);
  const channels = toPositiveInteger(song.channelCount);
  const trackNumber = toFiniteInteger(song.track);
  const discNumber = toFiniteInteger(song.discNumber);
  const year = toFiniteInteger(song.year);
  const genre = toTrimmedText(song.genre);
  const sourcePath = toTrimmedText(song.path);
  const contentType = toTrimmedText(song.contentType);
  const artworkSourceId = toTrimmedText(song.coverArt) ?? fallbackCoverArtId;

  return {
    path: buildSubsonicTrackPath(sourceId, sourceTrackId),
    source_track_id: sourceTrackId,
    source_path: sourcePath,
    artwork_source_id: artworkSourceId,
    title,
    artist,
    artist_names: asArray<Record<string, unknown>>(song.artists).map(value => toTrimmedText(value?.name)).filter((value): value is string => value !== null),
    album_artist_names: asArray<Record<string, unknown>>(song.albumArtists).map(value => toTrimmedText(value?.name)).filter((value): value is string => value !== null),
    album,
    album_artist: albumArtist,
    duration: duration && duration > 0 ? duration : 0,
    track_number: trackNumber,
    disc_number: discNumber,
    year,
    genre,
    artwork_hash: null,
    format: normalizeSubsonicFormat(song),
    sample_rate: sampleRate,
    bit_depth: bitDepth,
    bitrate,
    channels,
    codec: contentType,
    codec_profile: null,
    is_atmos_joc: null,
    replaygain_track_gain_db: replayGainDb(song.replayGain?.trackGain),
    replaygain_album_gain_db: replayGainDb(song.replayGain?.albumGain),
    bpm: null,
    musical_key: null,
  };
}

export async function syncSubsonicCatalog(
  sourceId: number,
  config: RemoteConnectionConfig,
  options: SubsonicCatalogSyncOptions = {}
): Promise<SubsonicCatalogSyncResult> {
  const indexResponse = await requestSubsonicJson(config, 'getArtists', {}, options);
  const indexes = snapshotRows(snapshotObject(indexResponse.artists).index);
  const artistRefs = catalogRefs(indexes.flatMap(index => {
    if (index.artist === undefined) throw new Error('Subsonic returned an incomplete artist index.');
    return snapshotRows(index.artist);
  }), 'albumCount');
  options.onProgress?.({ phase: 'artists', current: 0, total: artistRefs.length, detail: null });
  if (artistRefs.length === 0) {
    return { artistsScanned: 0, albumsScanned: 0, tracksScanned: 0, tracks: [] };
  }

  let artistsProcessed = 0;
  const albumsByArtist = await runWithConcurrency(
    artistRefs,
    MAX_SYNC_CONCURRENCY,
    async (artistRef) => {
      const artistResponse = await requestSubsonicJson(
        config,
        'getArtist',
        { id: artistRef.id },
        options
      );
      const albums = catalogChildren(snapshotObject(artistResponse.artist), artistRef, 'album', 'albumCount');
      artistsProcessed += 1;
      options.onProgress?.({
        phase: 'artists',
        current: artistsProcessed,
        total: artistRefs.length,
        detail: artistRef.id,
      });
      return albums.map(({ id, songCount }) => ({ id, songCount }));
    }
  );

  const albumRefs = catalogRefs(albumsByArtist.flat(), 'songCount');
  options.onProgress?.({ phase: 'albums', current: 0, total: albumRefs.length, detail: null });

  let albumsProcessed = 0;
  const tracks: RemoteCatalogTrack[] = [];
  const seenTrackIds = new Set<string>();
  options.onProgress?.({ phase: 'tracks', current: 0, total: albumRefs.length, detail: null });
  let trackAlbumProcessed = 0;
  const albumBatchSize = MAX_SYNC_CONCURRENCY * 6;
  for (let start = 0; start < albumRefs.length; start += albumBatchSize) {
    const batch = albumRefs.slice(start, start + albumBatchSize);
    const albumSongLists = await runWithConcurrency(
      batch,
      MAX_SYNC_CONCURRENCY,
      async (ref): Promise<SubsonicAlbumSongs> => {
        const albumResponse = await requestSubsonicJson(config, 'getAlbum', { id: ref.id }, options);
        const albumContainer = snapshotObject(albumResponse.album);
        const songs = catalogChildren(albumContainer, ref, 'song', 'songCount');
        albumsProcessed += 1;
        options.onProgress?.({
          phase: 'albums',
          current: albumsProcessed,
          total: albumRefs.length,
          detail: ref.id,
        });
        return {
          coverArtId: toTrimmedText(albumContainer.coverArt),
          songs,
        };
      }
    );
    const trackBatch: RemoteCatalogTrack[] = [];
    for (const albumSongs of albumSongLists) {
      for (const song of albumSongs.songs) {
        const mapped = mapSongToCatalogTrack(sourceId, song, albumSongs.coverArtId);
        if (!mapped) throw new Error('Subsonic returned a song without an ID.');
        if (seenTrackIds.has(mapped.source_track_id)) continue;
        seenTrackIds.add(mapped.source_track_id);
        trackBatch.push(mapped);
        if (options.collectTracks !== false) tracks.push(mapped);
      }
      trackAlbumProcessed += 1;
      options.onProgress?.({
        phase: 'tracks',
        current: trackAlbumProcessed,
        total: albumRefs.length,
        detail: null,
      });
    }
    if (trackBatch.length > 0) await options.onTracksBatch?.(trackBatch);
  }

  return {
    artistsScanned: artistRefs.length,
    albumsScanned: albumRefs.length,
    tracksScanned: seenTrackIds.size,
    tracks,
  };
}

export function buildSubsonicTrackPath(sourceId: number, sourceTrackId: string): string {
  return `subsonic://${sourceId}/track/${encodeURIComponent(sourceTrackId)}`;
}

export function parseSubsonicTrackPath(
  path: string
): { sourceId: number; sourceTrackId: string } | null {
  const match = /^subsonic:\/\/(\d+)\/track\/(.+)$/.exec(path);
  if (!match) return null;

  const sourceId = Number.parseInt(match[1], 10);
  if (!Number.isInteger(sourceId) || sourceId <= 0) return null;

  const sourceTrackIdRaw = match[2];
  if (!sourceTrackIdRaw) return null;
  try {
    const sourceTrackId = decodeURIComponent(sourceTrackIdRaw);
    if (!sourceTrackId) return null;
    return { sourceId, sourceTrackId };
  } catch {
    return null;
  }
}

export function buildSubsonicStreamUrl(
  config: RemoteConnectionConfig,
  sourceTrackId: string,
  options: { maxBitRateKbps?: number } = {}
): string {
  const maxBitRateKbps = options.maxBitRateKbps;
  const hasBitrateLimit =
    typeof maxBitRateKbps === 'number' && Number.isFinite(maxBitRateKbps) && maxBitRateKbps >= 1;
  return buildSubsonicEndpointUrl(
    config,
    'stream',
    {
      id: sourceTrackId,
      format: hasBitrateLimit ? undefined : 'raw',
      maxBitRate: hasBitrateLimit ? Math.trunc(maxBitRateKbps) : 0,
    },
    { includeFormat: false }
  ).toString();
}

export function buildSubsonicCoverArtUrl(
  config: RemoteConnectionConfig,
  coverArtId: string,
  options: { size?: number } = {}
): string {
  return buildSubsonicEndpointUrl(
    config,
    'getCoverArt',
    { id: coverArtId, size: options.size },
    { includeFormat: false }
  ).toString();
}

// --- Favorites (starred) + playlists -----------------------------------------

function snapshotObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Server returned an incomplete Subsonic response.');
  }
  return value as Record<string, unknown>;
}

function snapshotRows(value: unknown): Record<string, unknown>[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).map(snapshotObject);
}

function snapshotId(row: Record<string, unknown>): string {
  const id = toTrimmedText(row.id);
  if (!id) throw new Error('Server returned a Subsonic entry without an ID.');
  return id;
}

function toStarredTrackIds(starredResponse: Record<string, unknown>): string[] {
  const starred = snapshotObject(starredResponse.starred);
  return [...new Set(snapshotRows(starred.song).map(snapshotId))];
}

function toPlaylistRefs(playlistsResponse: Record<string, unknown>): SubsonicPlaylistRef[] {
  const container = snapshotObject(playlistsResponse.playlists);
  const seen = new Set<string>();
  return snapshotRows(container.playlist).map(playlist => {
    const id = snapshotId(playlist);
    if (seen.has(id)) throw new Error('Server returned a duplicate playlist ID.');
    seen.add(id);
    return { id, name: toTrimmedText(playlist.name) ?? `Playlist ${id}`, songCount: playlist.songCount };
  });
}

function toPlaylistTracks(
  sourceId: number,
  ref: SubsonicPlaylistRef,
  playlistResponse: Record<string, unknown>
): RemotePlaylistTrack[] {
  const playlist = snapshotObject(playlistResponse.playlist);
  if (snapshotId(playlist) !== ref.id) throw new Error('Server returned a different playlist.');
  const entries = snapshotRows(playlist.entry === undefined ? playlist.song : playlist.entry);
  const expected = playlist.songCount ?? ref.songCount;
  // Compare the number of server occurrences before applying the existing local deduplication.
  const count = typeof expected === 'string' && /^\d+$/.test(expected) ? Number(expected) : expected;
  if (count !== entries.length) throw new Error('Server returned an incomplete playlist.');
  const tracks: RemotePlaylistTrack[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const sourceTrackId = snapshotId(entry);
    if (seen.has(sourceTrackId)) continue;
    seen.add(sourceTrackId);
    tracks.push({
      path: buildSubsonicTrackPath(sourceId, sourceTrackId),
      source_track_id: sourceTrackId,
      title: toTrimmedText(entry.title),
      artist: toTrimmedText(entry.artist),
      album: toTrimmedText(entry.album),
    });
  }
  return tracks;
}

/** Server-side starred (favorite) track ids. */
export async function fetchSubsonicStarredTrackIds(
  config: RemoteConnectionConfig,
  options: SubsonicRequestOptions = {}
): Promise<string[]> {
  const starredResponse = await requestSubsonicJson(config, 'getStarred', {}, options);
  return toStarredTrackIds(starredResponse);
}

/** Server playlists with their track lists (getPlaylists -> getPlaylist per playlist). */
export async function syncSubsonicPlaylists(
  sourceId: number,
  config: RemoteConnectionConfig,
  options: SubsonicCatalogSyncOptions = {}
): Promise<RemotePlaylist[]> {
  const playlistsResponse = await requestSubsonicJson(config, 'getPlaylists', {}, options);
  const playlistRefs = toPlaylistRefs(playlistsResponse);
  options.onProgress?.({ phase: 'playlists', current: 0, total: playlistRefs.length, detail: null });

  let processed = 0;
  return runWithConcurrency(
    playlistRefs,
    MAX_SYNC_CONCURRENCY,
    async (playlistRef): Promise<RemotePlaylist> => {
      const playlistResponse = await requestSubsonicJson(
        config,
        'getPlaylist',
        { id: playlistRef.id },
        options
      );
      processed += 1;
      options.onProgress?.({
        phase: 'playlists',
        current: processed,
        total: playlistRefs.length,
        detail: playlistRef.id,
      });
      return {
        source_playlist_id: playlistRef.id,
        name: playlistRef.name,
        tracks: toPlaylistTracks(sourceId, playlistRef, playlistResponse),
      };
    }
  );
}
