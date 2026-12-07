import { requireNativeModule, type NativeModule } from 'expo-modules-core';
import type { RecentTrackSummary } from '../../src/types/library';
import type { RemoteCatalogTrack, RemotePlaylist } from '../../src/types/remote';

/** A single audio file found through SAF or the TV MediaStore adapter. */
export interface ScannedFile {
  /** Content URI — playable directly by ExoPlayer and readable by Astra. */
  uri: string;
  name: string;
  size: number | null;
  lastModified: number;
  mimeType: string | null;
  /** Directory URI (SAF document or TV storage scope); key into `ListResult.covers`. */
  parentUri: string;
}

export interface ListResult {
  files: ScannedFile[];
  /** Best external cover-art candidate per directory (cover/folder/front/albumart). */
  covers: Record<string, string>;
}

export interface ExtractedMetadata {
  uri: string;
  ok: boolean;
  error?: string;
  title?: string | null;
  artist?: string | null;
  /** Ordered repeated ARTIST tag values; empty when the file has no multi-value credit. */
  artistNames?: string[];
  album?: string | null;
  albumArtist?: string | null;
  /** Ordered repeated ALBUMARTIST tag values; empty when not multi-valued. */
  albumArtistNames?: string[];
  genre?: string | null;
  /** Container mime type reported by MediaMetadataRetriever. */
  mimeType?: string | null;
  /** Audio track mime type from MediaExtractor (e.g. "audio/flac"). */
  codecMime?: string | null;
  codecProfile?: string | null;
  isAtmosJoc?: boolean | null;
  durationMs?: number | null;
  bitrate?: number | null;
  trackNumber?: number | null;
  trackTotal?: number | null;
  discTotal?: number | null;
  discNumber?: number | null;
  year?: number | null;
  sampleRate?: number | null;
  channels?: number | null;
  bitsPerSample?: number | null;
  /** File name in the artwork cache dir: `md5(bytes) + extension`. */
  artworkHash?: string | null;
}

/** ReplayGain tags read from a file's container (null = tag absent). */
export interface ReplayGainTags {
  trackGainDb: number | null;
  albumGainDb: number | null;
  trackPeak: number | null;
  albumPeak: number | null;
}

/** A `.xlrc`/`.lrc` file found next to the track. */
export interface SidecarLyrics {
  text: string;
  format: 'xlrc' | 'lrc';
}

export interface EmbeddedLyricsSyncText {
  timestampMs: number;
  text: string;
}

/** Embedded lyrics read from container tags without decoding audio. */
export type EmbeddedLyricsReadResult =
  | {
      status: 'hit';
      text: string | null;
      syncText: EmbeddedLyricsSyncText[];
    }
  | { status: 'missing' }
  | { status: 'unavailable' };

export interface ScanProgressEvent {
  phase: 'discovering' | 'extracting' | 'indexing';
  found?: number;
  processed?: number;
  total?: number;
  folderName?: string;
}

export interface NativeScanResult {
  added: number;
  updated: number;
  removed: number;
  errors: number;
  total: number;
  catalogRevision: string;
  cancelled: boolean;
}

/**
 * Partial waveform emitted while `analyzeTrack` decodes, so the seek bar can fill in
 * left-to-right. `peaks` holds RAW (un-normalized) RMS for bins `[0, filledBins)` — the
 * global max isn't known until the decode ends, so callers normalize against the max of
 * what they've received so far and accept a slight rescale as louder material arrives.
 */
export interface WaveformProgressEvent {
  attemptId: string;
  /** Track URI this partial belongs to — callers must filter, decodes overlap. */
  uri: string;
  filledBins: number;
  totalBins: number;
  peaks: number[];
}

type AstraLibraryScannerEvents = {
  onScanProgress: (event: ScanProgressEvent) => void;
  onWaveformProgress: (event: WaveformProgressEvent) => void;
};

/** One decode pass: waveform peaks + (optionally) loudness, plus timing. */
export interface TrackAnalysis {
  completed: boolean;
  decoderRoute: string;
  fallbackReason: string | null;
  /** `bins` RMS peaks normalized to [0,1]; empty on failure. */
  peaks: number[];
  /** Integrated LUFS; null when unmeasured (withLoudness false) or unmeasurable. */
  lufs: number | null;
  /** Absolute sample peak, linear [0,1]; null when unmeasured. */
  peak: number | null;
  /** True if the decode bailed early — do NOT persist peaks or loudness. */
  cancelled: boolean;
  decodeMs: number | null;
  durationMs: number | null;
  /** durationMs / decodeMs — how many times faster than realtime the decode ran. */
  realtimeFactor: number | null;
  decoderName: string | null;
  mime: string | null;
  withLoudness: boolean;
  queueWaitMs: number;
  setupMs: number | null;
  firstPcmMs: number | null;
  firstProgressMs: number | null;
  decodeToEosMs: number | null;
  finalizeMs: number | null;
  cleanupMs: number | null;
  endToEndMs: number | null;
  sampleRate: number | null;
  channelCount: number | null;
}

export type TvMusicVolume = { id: string; label: string; folders: { path: string; count: number; uri: string }[] };

declare class AstraLibraryScannerModuleType extends NativeModule<AstraLibraryScannerEvents> {
  discoverTvMusic(extensions: string[]): Promise<TvMusicVolume[]>;
  listAudioFiles(treeUri: string, extensions: string[]): Promise<ListResult>;
  extractMetadata(files: { uri: string; coverUri?: string | null }[]): Promise<ExtractedMetadata[]>;
  scanFolderNative(
    folderId: number,
    mode: 'incremental' | 'full',
    extensions: string[]
  ): Promise<NativeScanResult>;
  /** Cooperatively stop every active or queued library scan at its next safe checkpoint. */
  cancelScan(): void;
  /**
   * ONE whole-file PCM decode producing `bins` RMS waveform peaks and, when
   * `withLoudness`, gated integrated LUFS + sample peak. Both analyses need every
   * sample, so they share a pass — ask for loudness here whenever you'd otherwise
   * measure it separately. Heavy; concurrency is capped natively at 2 and results
   * should be cached. Emits `onWaveformProgress` as bins finalize.
   */
  analyzeTrack(uri: string, bins: number, withLoudness: boolean, attemptId: string, durationMs: number): Promise<TrackAnalysis>;
  /**
   * Stop one analysis attempt, including a request still entering the native queue.
   * Attempt IDs prevent late cancellation from affecting a newer run for the same URI.
   */
  cancelAnalysis(attemptId: string): Promise<void>;
  /**
   * Read ReplayGain track/album gain (dB) + peak (linear) from container tags
   * (ID3 TXXX / Vorbis comments / MP4 freeform) without decoding audio. All fields
   * are null when the tag is absent; the whole call is cheap (metadata only).
   */
  readReplayGain(uri: string): Promise<ReplayGainTags>;
  /**
   * Look for a sibling lyrics file next to the track (`<name>.xlrc` preferred, then
   * `<name>.lrc`) and return its text + format, or null. Read fresh on demand so
   * files authored after a scan are picked up.
   */
  readSidecarLyrics(uri: string): Promise<SidecarLyrics | null>;
  /**
   * Read embedded lyrics from Vorbis, ID3 (USLT/SYLT/TXXX), and MP4/M4A tags
   * without decoding audio. `missing` means metadata was read successfully but
   * no supported tag was present; `unavailable` preserves cache on I/O failure.
   */
  readEmbeddedLyrics(uri: string): Promise<EmbeddedLyricsReadResult>;
  getArtworkDirPath(): string;
  getArtworkThumbDirPath(): string;
  ensureArtworkThumbnails(hashes: string[]): Promise<number>;
  /** Validate and content-addressably cache a JPEG, PNG, or WebP URI plus thumbnail. */
  cacheArtworkFromUri(uri: string): Promise<string>;
  /**
   * A wait that still elapses while the app is backgrounded, unlike `setTimeout`
   * — React Native stops firing JS timers once the activity pauses.
   */
  backgroundDelay(milliseconds: number): Promise<void>;
  getPersistedTreeUris(): string[];
  takePersistableUriPermission(uri: string): Promise<boolean>;
  releasePersistedUriPermission(uri: string): Promise<void>;
  /**
   * Scan keepalive (Android). `startScanService` promotes a `dataSync` foreground
   * service + partial wakelock so a JS-orchestrated scan keeps running when the app
   * is backgrounded / the screen sleeps, and shows a progress notification;
   * `updateScanNotification` refreshes it; `stopScanService` tears it down. The
   * wakelock/keepalive work even if the notification itself is not permitted.
   */
  startScanService(title: string, text: string): void;
  updateScanNotification(
    title: string,
    text: string,
    subText: string | null,
    current: number,
    total: number,
    indeterminate: boolean
  ): void;
  stopScanService(): void;
}

export const AstraLibraryScanner =
  requireNativeModule<AstraLibraryScannerModuleType>('AstraLibraryScanner');

export type LibraryStatus =
  | 'initializing'
  | 'empty'
  | 'ready'
  | 'scanning'
  | 'rebuilding'
  | 'degraded'
  | 'fatalUserData';

export interface LibraryStatusSnapshot {
  status: LibraryStatus;
  catalogRevision: string;
  trackCount: number;
  message: string | null;
  recoveryNotice: string | null;
}

export interface NativePage<T> {
  items: T[];
  nextCursor: string | null;
  previousCursor: string | null;
  totalCount: number;
  catalogRevision: string;
  error?: 'STALE_REVISION';
}

export type LibraryQuery =
  | {
      kind: 'library';
      sort: 'artist' | 'title' | 'recently_added' | 'duration';
      direction: 'asc' | 'desc';
    }
  | { kind: 'album'; albumKey: string }
  | {
      kind: 'artist';
      artistKey: string;
      groupingMode: 'astra' | 'fileTags';
      section: 'songs' | 'appearances' | 'all';
    }
  | { kind: 'folder'; folderNodeId?: string; folderId?: number }
  | { kind: 'playlist'; playlistId: number }
  | { kind: 'favorites'; sort?: 'title' }
  | { kind: 'recent' }
  | { kind: 'recentDay'; generation: string; entryKind: 'session' | 'summary'; id: string; playedAt: number; dayEnd: number }
  | { kind: 'search'; query: string; literalFallback?: boolean }
  | { kind: 'manual'; paths: string[] }
  | { kind: 'dynamicPlaylist'; playlistId: number };

export interface RecentTimelineCursor {
  generation: string;
  kind: 'session' | 'summary';
  before: number | null;
  id: string | null;
}

export interface RecentTimelineEntry<T> {
  availability_reason?: RecentTrackSummary['availability_reason'];
  kind: 'session' | 'summary';
  id: string;
  path: string;
  playedAt: number;
  title: string | null;
  artist: string | null;
  track: T | null;
}

export interface RecentTimelinePage<T> {
  generation: string;
  items: RecentTimelineEntry<T>[];
  nextCursor: RecentTimelineCursor | null;
}

export interface NativePlaybackWindow<T> {
  /** Stable for edits; changes when this saved queue is replaced. */
  sessionEpoch: number;
  sessionId: string;
  items: (T & { queuePosition: number; queueEntryId: number })[];
  windowStart: number;
  activePosition: number;
  totalCount: number;
  contextJson: string;
  shuffleSeed: number | null;
  queueRevision: number;
  catalogRevision: string;
}

export interface LibrarySectionAnchor {
  label: string;
  cursor: string;
}

export interface NativeFolderNode {
  id: string;
  folderId: number;
  parentNodeId: string | null;
  name: string;
  depth: number;
  directTrackCount: number;
  totalTrackCount: number;
  available: boolean;
  catalogRevision: string;
}

export interface NativeTrackLoudness {
  path: string;
  loudness_lufs: number | null;
  sample_peak: number | null;
  replay_gain_track_db: number | null;
  replay_gain_album_db: number | null;
  replay_gain_track_peak: number | null;
  replay_gain_album_peak: number | null;
  rg_scanned: number;
}

export interface NativeLibraryLoudnessStats {
  lufsCount: number;
  medianLufs: number | null;
  rgCount: number;
  medianRgTrackDb: number | null;
}

export interface NativeArtistImageLookupTarget {
  groupingMode: 'astra' | 'fileTags';
  artistKey: string;
  artistName: string;
  retryCount: number;
}

export interface NativeArtistImageState {
  groupingMode: 'astra' | 'fileTags';
  artistKey: string;
  artistName?: string;
  manualImageHash: string | null;
  automaticImageHash: string | null;
  automaticProvider: 'deezer' | null;
  automaticSourceId: string | null;
  lookupStatus: 'never' | 'found' | 'not_found' | 'transient_error';
  retryCount: number;
  lastAttemptAt: number | null;
  nextRetryAt: number | null;
  updatedAt: number | null;
}

export type HomeSpotlightIdentity =
  | { kind: 'album'; key: string }
  | { kind: 'artist'; key: string; groupingMode: 'astra' | 'fileTags' };

export interface HomeSpotlightPreferences {
  includeSingles: boolean;
  groupingMode: 'astra' | 'fileTags';
  includeCollaborations: boolean;
}

export interface HomeSpotlightRequest extends HomeSpotlightPreferences {
  recent: readonly HomeSpotlightIdentity[];
  retain: HomeSpotlightIdentity | null;
}

export type NativeHomeSpotlight<A, R> = { catalogRevision: string } & (
  | { kind: 'album'; identity: HomeSpotlightIdentity & { kind: 'album' }; album: A }
  | { kind: 'artist'; identity: HomeSpotlightIdentity & { kind: 'artist' }; artist: R }
);

type AstraLibraryDataEvents = {
  onLibraryStatus: (event: LibraryStatusSnapshot) => void;
  onScanProgress: (event: {
    scanId: string;
    phase: 'discovering' | 'extracting' | 'publishing';
    processed: number;
    total: number;
    folderName: string;
  }) => void;
  onCatalogChanged: (event: { catalogRevision: string }) => void;
  onArtistImagesChanged: (event: { all: true } | {
    artistKey: string;
    groupingMode: 'astra' | 'fileTags';
  }) => void;
};

declare class AstraLibraryDataModuleType extends NativeModule<AstraLibraryDataEvents> {
  initialize(): Promise<LibraryStatusSnapshot>;
  yieldPlaybackQueue(): Promise<void>;
  getCurrentStatus(): LibraryStatusSnapshot;
  getSettings(keys: string[]): Promise<Record<string, string | null>>;
  setSettings(values: Record<string, string | null>): Promise<void>;
  listFolders(): Promise<Record<string, unknown>[]>;
  getFolderNodes(parentNodeId: string | null): Promise<NativeFolderNode[]>;
  getFolderTracks<T>(
    nodeId: string,
    offset: number,
    limit: number
  ): Promise<{
    items: T[];
    nextOffset: number | null;
    totalCount: number;
    catalogRevision: string;
  }>;
  registerFolder(treeUri: string, displayName: string): Promise<Record<string, unknown>>;
  removeFolder(folderId: number): Promise<void>;
  getTrackPage<T>(
    sort: 'artist' | 'title' | 'recently_added' | 'duration',
    direction: 'asc' | 'desc',
    cursor: string | null,
    limit: number
  ): Promise<NativePage<T>>;
  /**
   * The page immediately above `cursor` — how the lists refill upwards after an A-Z
   * jump lands mid-catalog. Items come back ascending; `previousCursor` is null once
   * there is nothing left above. Only the rail's sorts can be walked backwards.
   */
  getTrackPageBefore<T>(
    sort: 'artist' | 'title',
    direction: 'asc' | 'desc',
    cursor: string | null,
    limit: number
  ): Promise<NativePage<T>>;
  getTrack<T>(path: string): Promise<T | null>;
  getTrackLoudness(paths: string[]): Promise<NativeTrackLoudness[]>;
  setTrackLoudness(path: string, lufs: number | null, samplePeak: number | null): Promise<void>;
  setTrackReplayGain(
    path: string,
    trackGainDb: number | null,
    albumGainDb: number | null,
    trackPeak: number | null,
    albumPeak: number | null
  ): Promise<void>;
  getLibraryLoudnessStats(): Promise<NativeLibraryLoudnessStats>;
  getWaveform(path: string): Promise<number[] | null>;
  putWaveform(path: string, peaks: number[]): Promise<void>;
  countWaveforms(): Promise<number>;
  clearWaveforms(): Promise<void>;
  getLyrics<T>(path: string, metadataSignature: string): Promise<T | null>;
  putLyrics(path: string, values: Record<string, unknown>): Promise<void>;
  deleteLyrics(path: string): Promise<void>;
  countLyrics(): Promise<number>;
  clearLyrics(): Promise<void>;
  readMobileSession(): Promise<string | null>;
  writeMobileSession(snapshotJson: string): Promise<void>;
  createPlaybackContext<T>(
    context: LibraryQuery,
    anchorPath: string | null,
    shuffle: boolean,
    seed: number | null
  ): Promise<NativePlaybackWindow<T>>;
  getPlaybackWindow<T>(
    sessionId: string,
    start: number,
    limit: number
  ): Promise<NativePlaybackWindow<T>>;
  updatePlaybackPosition(sessionId: string, activePosition: number): Promise<void>;
  restorePlaybackContext<T>(): Promise<NativePlaybackWindow<T> | null>;
  mutatePlaybackContext<T>(
    operation:
      | 'insertAndPlay'
      | 'insertAfterActive'
      | 'append'
      | 'insertQueryAfterActive'
      | 'appendQuery'
      | 'remove'
      | 'move'
      | 'moveManyAfterActive'
      | 'shuffle',
    values: Record<string, unknown>
  ): Promise<NativePlaybackWindow<T> | null>;
  recordTrackPlayed(path: string): Promise<boolean>;
  getListeningHistoryStatus<T>(): Promise<T>;
  checkpointListeningSession<T>(payload: Record<string, unknown>): Promise<T>;
  getListeningStatsDashboard<T>(query: Record<string, unknown>): Promise<T>;
  getTvAmbientMoment<T>(playingPath: string, artist: string, grouping: 'astra' | 'fileTags', excluded: string[]): Promise<T | null>;
  clearDetailedListeningHistory<T>(): Promise<T>;
  getRecentlyPlayed<T>(limit: number): Promise<T[]>;
  getRecentTimelinePage(cursor: RecentTimelineCursor | null, limit: number): Promise<RecentTimelinePage<RecentTrackSummary>>;
  listRemoteSources<T>(): Promise<T[]>;
  getRemoteSource<T>(sourceId: number): Promise<T | null>;
  createRemoteSource<T>(
    type: 'subsonic' | 'jellyfin',
    name: string,
    baseUrl: string,
    username: string,
    enabled: boolean
  ): Promise<T>;
  updateRemoteSource(sourceId: number, fields: Record<string, unknown>): Promise<void>;
  setRemoteSourceStatus(sourceId: number, status: string, error: string | null): Promise<void>;
  countRemoteSourceTracks(sourceId: number): Promise<number>;
  deleteRemoteSource(sourceId: number, purgeCatalog: boolean): Promise<void>;
  replaceRemoteUserState(
    sourceId: number,
    sourceType: 'subsonic' | 'jellyfin',
    favoritePaths: string[] | null,
    playlists: RemotePlaylist[] | null
  ): Promise<void>;
  beginRemoteSync(sourceId: number, sourceType: 'subsonic' | 'jellyfin'): Promise<string>;
  appendRemoteTracks(syncId: string, rows: RemoteCatalogTrack[]): Promise<number>;
  commitRemoteSync(
    syncId: string
  ): Promise<{ tracksScanned: number; removed: number; catalogRevision: string }>;
  abortRemoteSync(syncId: string): Promise<void>;
  listPlaylists<T>(): Promise<T[]>;
  createPlaylist<T>(name: string, kind: 'normal' | 'dynamic', rulesJson: string | null): Promise<T>;
  getDynamicPlaylistRules(playlistId: number): Promise<string>;
  updateDynamicPlaylistRules(playlistId: number, rulesJson: string): Promise<void>;
  previewDynamicPlaylist<T>(rulesJson: string): Promise<T>;
  renamePlaylist(playlistId: number, name: string): Promise<void>;
  deletePlaylist(playlistId: number): Promise<void>;
  markPlaylistPlayed(playlistId: number): Promise<void>;
  addPlaylistEntries(
    playlistId: number,
    entries: {
      trackPath: string;
      fallbackTitle?: string | null;
      fallbackArtist?: string | null;
      fallbackAlbum?: string | null;
    }[]
  ): Promise<number>;
  removePlaylistEntry(playlistId: number, path: string): Promise<void>;
  movePlaylistEntry(playlistId: number, path: string, direction: -1 | 1): Promise<void>;
  getPlaylistEntries<T>(
    playlistId: number,
    offset: number,
    limit: number
  ): Promise<{ items: T[]; nextOffset: number | null; totalCount: number }>;
  getFavoriteEntries<T>(offset: number, limit: number): Promise<{ items: T[]; nextOffset: number | null; totalCount: number }>;
  getFavoritePaths(): Promise<string[]>;
  getFavoriteSummary<T>(): Promise<T>;
  getFavoriteTracks<T>(limit: number): Promise<T[]>;
  setFavorite(path: string, favorite: boolean): Promise<void>;
  getDesktopSyncState<T>(): Promise<T>;
  applyDesktopSyncPlan<T>(plan: Record<string, unknown>): Promise<T>;
  resolveDesktopSyncConflict(
    conflict: Record<string, unknown>,
    resolution: 'desktop' | 'phone' | 'both' | 'merge',
    mergedPlaylist: Record<string, unknown> | null
  ): Promise<void>;
  clearDesktopSyncBaselines(): Promise<void>;
  getHomeSpotlight<A, R>(options: HomeSpotlightRequest): Promise<NativeHomeSpotlight<A, R> | null>;
  getAlbumPage<T>(
    sort: 'artist' | 'name' | 'recently_added' | 'year',
    direction: 'asc' | 'desc',
    includeSingles: boolean,
    cursor: string | null,
    limit: number
  ): Promise<NativePage<T>>;
  /** Backward twin of `getAlbumPage`; see `getTrackPageBefore`. */
  getAlbumPageBefore<T>(
    sort: 'artist' | 'name',
    direction: 'asc' | 'desc',
    includeSingles: boolean,
    cursor: string | null,
    limit: number
  ): Promise<NativePage<T>>;
  getArtistPage<T>(
    sort: 'name' | 'track_count',
    direction: 'asc' | 'desc',
    groupingMode: 'astra' | 'fileTags',
    includeCollaborations: boolean,
    cursor: string | null,
    limit: number
  ): Promise<NativePage<T>>;
  /** Backward twin of `getArtistPage`; see `getTrackPageBefore`. */
  getArtistPageBefore<T>(
    sort: 'name',
    direction: 'asc' | 'desc',
    groupingMode: 'astra' | 'fileTags',
    includeCollaborations: boolean,
    cursor: string | null,
    limit: number
  ): Promise<NativePage<T>>;
  getAlbumDetail<T, S = Record<string, unknown>>(
    albumKey: string,
    cursor: string | null,
    limit: number
  ): Promise<NativePage<T> & { summary: S | null }>;
  getArtistDetail<T, S = Record<string, unknown>>(
    artistKey: string,
    groupingMode: 'astra' | 'fileTags',
    section: 'songs' | 'appearances' | 'all',
    cursor: string | null,
    limit: number
  ): Promise<NativePage<T> & { summary: S | null }>;
  /**
   * Current rows for the given artists (display names or keys), portraits
   * applied. For patching loaded rows after `onArtistImagesChanged` — never
   * re-read page 1 for that, it collapses the list under a live scroll.
   */
  getArtistSummaries<T>(
    groupingMode: 'astra' | 'fileTags',
    artists: string[]
  ): Promise<T[]>;
  getArtistAlbums<T>(
    artistKey: string,
    groupingMode: 'astra' | 'fileTags',
    offset: number,
    limit: number
  ): Promise<{
    items: T[];
    nextOffset: number | null;
    totalCount: number;
    catalogRevision: string;
  }>;
  getPendingArtistImageLookups(
    limit: number,
    now: number
  ): Promise<NativeArtistImageLookupTarget[]>;
  /**
   * Re-queues artists a provider previously had no match for, returning how many
   * became pending. `not_found` is otherwise terminal.
   */
  clearArtistImageLookupFailures(): Promise<number>;
  /** Clears one portrait layer across both grouping modes. Deezer also disables automatic downloads. */
  clearArtistImages(source: 'deezer' | 'manual'): Promise<void>;
  /**
   * `pending` = distinct artists awaiting a lookup across both grouping modes
   * (the denominator for sweep progress). `missing` = artists in `groupingMode`
   * with no portrait at all, including ones already written off as not_found.
   */
  getArtistImageStats(
    groupingMode: 'astra' | 'fileTags',
    now: number
  ): Promise<{ pending: number; missing: number }>;
  getArtistImageState(
    artistKey: string,
    groupingMode: 'astra' | 'fileTags'
  ): Promise<NativeArtistImageState>;
  recordArtistImageLookup(
    artistKey: string,
    artistName: string,
    groupingMode: 'astra' | 'fileTags',
    values: {
      status: 'found' | 'not_found' | 'transient_error';
      automaticImageHash?: string | null;
      provider?: 'deezer' | null;
      sourceId?: string | null;
      attemptedAt: number;
      nextRetryAt?: number | null;
      clearManual?: boolean;
    }
  ): Promise<void>;
  setManualArtistImage(
    artistKey: string,
    artistName: string,
    groupingMode: 'astra' | 'fileTags',
    artworkHash: string
  ): Promise<void>;
  clearManualArtistImage(
    artistKey: string,
    artistName: string,
    groupingMode: 'astra' | 'fileTags'
  ): Promise<void>;
  searchTracks<T>(query: string, limit: number): Promise<T[]>;
  getTvSearchNames(query: string, includeSingles: boolean, grouping: 'astra' | 'fileTags', includeCollaborations: boolean): Promise<{ name: string; kind: 'Artist' | 'Album' | 'Track' }[]>;
  getTvSearchPage<T>(kind: 'tracks' | 'albums' | 'artists', query: string, offset: number, limit: number, revision: number | null, includeSingles: boolean, grouping: 'astra' | 'fileTags', includeCollaborations: boolean): Promise<{ items: T[]; totalCount: number; nextOffset: number | null; revision: number; error?: string }>;
  searchLibrary<TTrack, TAlbum, TArtist>(
    query: string,
    limit: number,
    includeSingles: boolean,
    groupingMode: 'astra' | 'fileTags',
    includeCollaborations: boolean
  ): Promise<{ tracks: TTrack[]; albums: TAlbum[]; artists: TArtist[] }>;
  matchSignal<T>(
    title: string,
    artist: string,
    durationSeconds: number | null
  ): Promise<{
    kind: 'match' | 'ambiguous' | 'none';
    candidates: { track: T; match: 'exact' | 'normalized'; durationDeltaSec: number | null }[];
  }>;
  getSectionAnchors(
    kind: 'tracks' | 'albums' | 'artists',
    sort: 'artist' | 'title' | 'name',
    direction: 'asc' | 'desc',
    includeSingles: boolean,
    groupingMode: 'astra' | 'fileTags',
    includeCollaborations: boolean
  ): Promise<LibrarySectionAnchor[]>;
  flushUserSnapshot(): Promise<void>;
}

export const AstraLibraryData =
  requireNativeModule<AstraLibraryDataModuleType>('AstraLibraryData');

export {
  AstraQueue,
  AstraQueueView,
  toNativeQueuePalette,
} from './queue';
export type {
  AstraQueueViewProps,
  NativeQueuePlaybackRequest,
  NativeQueuePalette,
  NativeQueuePresentationOptions,
  NativeQueueRevisionEvent,
} from './queue';
