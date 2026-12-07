import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import type { RemoteCatalogTrack, RemoteSourceRow } from '../types/remote.ts';

// Run the shipped sync entry point and both HTTP clients. Room has a separate
// instrumentation fixture covering the same bridge calls on an actual database.
const nativeModule = 'data:text/javascript,export const AstraLibraryData = {}';
const { AstraLibraryData } = await import(nativeModule);
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'expo-crypto') return next('node:crypto', context);
  if (specifier.endsWith('/modules/astra-library-scanner')) return next(nativeModule, context);
  if (specifier.startsWith('@/')) return next(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
  return next(specifier, context);
} });
const { syncRemoteSource } = await import('./remoteSync.ts');
const { syncJellyfinCatalog } = await import('../services/jellyfin.ts');
const { syncSubsonicCatalog } = await import('../services/subsonic.ts');
hook.deregister();

const songPath = 'subsonic://1/track/new';
const playlist = { id: 'mix', name: 'Mix', songCount: 1 };
function fixture(t: TestContext, overrides: Record<string, unknown> = {}) {
  const endpoints: Record<string, unknown> = {
    Items: { Items: [{ Id: 'new', Name: 'New track' }], TotalRecordCount: 1 },
    getArtists: { artists: { index: [{ artist: [{ id: 'artist' }] }] } },
    getArtist: { artist: { album: [{ id: 'album' }] } },
    getAlbum: { album: { song: [{ id: 'new' }] } },
    getStarred: { starred: { song: [{ id: 'new' }] } },
    getPlaylists: { playlists: { playlist: [playlist] } },
    getPlaylist: { playlist: { ...playlist, entry: [{ id: 'new' }] } },
    ...overrides,
  };
  const requests: string[] = [];
  const unexpectedRequests: string[] = [];
  t.after(() => assert.deepEqual(unexpectedRequests, []));
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const endpoint = new URL(input).pathname.split('/').pop()!.replace(/\.view$/, '');
    requests.push(endpoint);
    if ((init.method ?? 'GET') !== 'GET' || !Object.hasOwn(endpoints, endpoint)) {
      unexpectedRequests.push(`${init.method} ${endpoint}`);
      throw new Error('Unexpected fixture request');
    }
    const handler = endpoints[endpoint];
    const body = typeof handler === 'function' ? await handler(new URL(input), init) : handler;
    if (body === null) return new Response(null, { status: 503 });
    return Response.json(endpoint === 'Items' ? body : { 'subsonic-response': { status: 'ok', ...body as object } });
  });
  const staged: string[] = [];
  const catalog: string[] = [];
  const writes: { favorites: string[] | null; playlists: { name: string }[] | null }[] = [];
  let aborts = 0;
  Object.assign(AstraLibraryData, {
    beginRemoteSync: async () => 'generation',
    appendRemoteTracks: async (_id: string, rows: { path: string }[]) => staged.push(...rows.map(row => row.path)),
    commitRemoteSync: async () => {
      catalog.splice(0, catalog.length, ...staged);
      return { tracksScanned: staged.length, removed: 0 };
    },
    abortRemoteSync: async () => { aborts++; },
    replaceRemoteUserState: async (_id: number, _type: string, favorites: string[] | null, playlists: { name: string }[] | null) => {
      writes.push({ favorites, playlists });
    },
  });
  return {
    requests, catalog, writes, get aborts() { return aborts; },
    sync: (type: RemoteSourceRow['type'] = 'subsonic') => syncRemoteSource(
      { id: 1, type } as RemoteSourceRow,
      { baseUrl: 'https://fixture.invalid', username: 'user', password: 'fixture' },
      { authContext: { userId: 'user', accessToken: 'fixture' } },
    ),
  };
}

test('Jellyfin publishes the catalog without submitting a personal snapshot', async t => {
  const f = fixture(t);
  await f.sync('jellyfin');
  assert.deepEqual(f.catalog, ['jellyfin://1/track/new']);
  assert.deepEqual(f.requests, ['Items']);
  assert.deepEqual(f.writes, []);
});

for (const [label, overrides] of Object.entries({
  'unavailable list': { getPlaylists: null },
  'unavailable detail': { getPlaylist: null },
  'missing list': { getPlaylists: {} },
  'duplicate list ID': { getPlaylists: { playlists: { playlist: [playlist, playlist] } } },
  'missing playlist ID': { getPlaylists: { playlists: { playlist: [playlist, {}] } } },
  'only one of two complete details': {
    getPlaylists: { playlists: { playlist: [playlist, { ...playlist, id: 'other' }] } },
  },
  'wrong detail ID': { getPlaylist: { playlist: { ...playlist, id: 'other', entry: [{ id: 'new' }] } } },
  'truncated detail': { getPlaylist: { playlist } },
  'missing entry ID': { getPlaylist: { playlist: { ...playlist, entry: [{}] } } },
})) {
  test(`Subsonic publishes the catalog and favorites while preserving playlists on ${label}`, async t => {
    const f = fixture(t, overrides);
    const result = await f.sync();
    assert.deepEqual(f.catalog, [songPath]);
    assert.deepEqual(f.writes, [{ favorites: [songPath], playlists: null }]);
    assert.match(result.userStateWarning!, /playlists/i);
    assert.equal(f.aborts, 0);
  });
}

for (const getStarred of [null, {}, { starred: [] }, { starred: { song: [{ id: 'ok' }, {}] } }]) {
  test(`Subsonic retains favorites and imports playlists on starred response ${JSON.stringify(getStarred)}`, async t => {
    const f = fixture(t, { getStarred });
    const result = await f.sync();
    assert.deepEqual(f.catalog, [songPath]);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].favorites, null);
    assert.deepEqual(f.writes[0].playlists?.map(row => row.name), ['Mix']);
    assert.match(result.userStateWarning!, /favorites/i);
  });
}

test('complete empty personal snapshots explicitly clear both imports', async t => {
  const f = fixture(t, { getStarred: { starred: {} }, getPlaylists: { playlists: {} } });
  const result = await f.sync();
  assert.deepEqual(f.writes, [{ favorites: [], playlists: [] }]);
  assert.equal(result.userStateWarning, null);
});

test('a confirmed empty playlist keeps its identity and clears its entries', async t => {
  const f = fixture(t, { getPlaylist: { playlist: { ...playlist, songCount: 0 } } });
  const result = await f.sync();
  assert.equal(result.userStateWarning, null);
  assert.deepEqual(f.writes[0].playlists, [{ name: 'Mix', source_playlist_id: 'mix', tracks: [] }]);
});

test('playlist completeness counts server occurrences before local deduplication', async t => {
  const f = fixture(t, { getPlaylist: { playlist: { ...playlist, songCount: 2, entry: [{ id: 'new' }, { id: 'new' }] } } });
  const result = await f.sync();
  assert.equal(result.userStateWarning, null);
  assert.deepEqual(f.writes[0].playlists, [{
    name: 'Mix', source_playlist_id: 'mix',
    tracks: [{ path: songPath, source_track_id: 'new', title: null, artist: null, album: null }],
  }]);
});

test('two unavailable personal snapshots leave both imports alone', async t => {
  const f = fixture(t, { getStarred: null, getPlaylists: null });
  await f.sync();
  assert.deepEqual(f.catalog, [songPath]);
  assert.deepEqual(f.writes, []);
  assert.equal(f.aborts, 0);
});

test('a personal storage error reports a warning after catalog commit', async t => {
  const f = fixture(t);
  AstraLibraryData.replaceRemoteUserState = async () => { throw Error('Storage error'); };
  const result = await f.sync();
  assert.deepEqual(f.catalog, [songPath]);
  assert.match(result.userStateWarning!, /could not be saved/i);
  assert.equal(f.aborts, 0);
});

test('catalog failure aborts the staged generation and leaves personal data alone', async t => {
  const f = fixture(t, { getAlbum: null });
  await assert.rejects(f.sync());
  assert.deepEqual(f.catalog, []);
  assert.deepEqual(f.writes, []);
  assert.equal(f.aborts, 1);
});

const jellyfinSong = (Id: string) => ({ Id, Name: Id });
const artist = { id: 'artist', albumCount: 1 };
const album = { id: 'album', songCount: 2 };

for (const [name, Items] of Object.entries({
  'early end': (url: URL) => ({ Items: url.searchParams.get('StartIndex') === '0' ? [jellyfinSong('partial')] : [], TotalRecordCount: 12 }),
  'repeated page': () => ({ Items: [jellyfinSong('repeated')], TotalRecordCount: 12 }),
  'changing total': (url: URL) => ({ Items: [jellyfinSong(url.searchParams.get('StartIndex')!)], TotalRecordCount: url.searchParams.get('StartIndex') === '0' ? 2 : 1 }),
  'missing Items': { TotalRecordCount: 0 },
  'invalid total': { Items: [], TotalRecordCount: -1 },
  'missing ID': { Items: [{}], TotalRecordCount: 1 },
  'overlapping IDs hide a missing track': { Items: [jellyfinSong('a'), jellyfinSong('a')], TotalRecordCount: 2 },
})) {
  test(`Jellyfin preserves the published catalog on ${name}`, async t => {
    const f = fixture(t, { Items });
    f.catalog.push('old track');
    await assert.rejects(f.sync('jellyfin'));
    assert.deepEqual(f.catalog, ['old track']);
    assert.equal(f.aborts, 1);
  });
}

test('Jellyfin follows capped pages to the declared total', async t => {
  const f = fixture(t, { Items: (url: URL) => ({
    Items: [jellyfinSong(url.searchParams.get('StartIndex')!)], TotalRecordCount: 3,
  }) });
  assert.equal((await f.sync('jellyfin')).tracksScanned, 3);
  assert.deepEqual(f.catalog, ['0', '1', '2'].map(id => 'jellyfin://1/track/' + id));
});

test('Jellyfin without a total follows offsets through the empty page and stages each ID once', async t => {
  const pages: Record<string, string[]> = { '0': ['a', 'a'], '2': ['a', 'b'], '4': [] };
  const f = fixture(t, { Items: (url: URL) => ({ Items: pages[url.searchParams.get('StartIndex')!].map(jellyfinSong) }) });
  assert.equal((await f.sync('jellyfin')).tracksScanned, 2);
  assert.deepEqual(f.catalog, ['jellyfin://1/track/a', 'jellyfin://1/track/b']);
  assert.equal(f.requests.length, 3);
});

for (const [name, overrides] of Object.entries({
  'missing artists': { getArtists: {} },
  'malformed index': { getArtists: { artists: { index: [{ artist: null }] } } },
  'missing artist detail': { getArtist: {} },
  'wrong artist': { getArtist: { artist: { id: 'another', album: [album] } } },
  'incomplete artist albums': { getArtists: { artists: { index: [{ artist }] } }, getArtist: { artist: { id: artist.id, album: [] } } },
  'invalid album reference': { getArtist: { artist: { album: [album, {}] } } },
  'missing album': { getAlbum: {} },
  'truncated album songs': { getArtist: { artist: { album: [album] } } },
  'conflicting counts for one album': {
    getArtist: { artist: { album: [album, { ...album, songCount: 1 }] } },
  },
  'missing song ID': { getAlbum: { album: { song: [{ id: 'ok' }, {}] } } },
  'unconfirmed empty detail': { getAlbum: { album: {} } },
})) {
  test(`Subsonic preserves the published catalog on ${name}`, async t => {
    const f = fixture(t, overrides);
    f.catalog.push('old track');
    await assert.rejects(f.sync());
    assert.deepEqual(f.catalog, ['old track']);
    assert.deepEqual(f.writes, []);
    assert.equal(f.aborts, 1);
  });
}

test('Subsonic stages a shared song once across albums', async t => {
  const f = fixture(t, { getArtist: { artist: { album: [{ id: 'a' }, { id: 'b' }] } } });
  assert.equal((await f.sync()).tracksScanned, 1);
  assert.deepEqual(f.catalog, [songPath]);
});

test('Subsonic sync stages audio properties and each supplied ReplayGain value', async t => {
  const songs = [
    { id: 'open', samplingRate: 96000, sampleRate: 44100, channelCount: 6, replayGain: { trackGain: -5.4, albumGain: 0 } },
    { id: 'legacy', sampleRate: '44100', channelCount: '2' },
    { id: 'partial', samplingRate: 0, sampleRate: 48000, channelCount: 1, replayGain: { albumGain: 1.25 } },
    { id: 'malformed', samplingRate: ' ', channelCount: -1, replayGain: { trackGain: '3', albumGain: false } },
    { id: 'absent' },
  ];
  const f = fixture(t, { getAlbum: { album: { song: songs } } });
  const append = t.mock.method(AstraLibraryData, 'appendRemoteTracks');
  await f.sync();
  const rows = append.mock.calls[0].arguments[1] as RemoteCatalogTrack[];
  assert.deepEqual(rows.map(row => [
    row.source_track_id, row.sample_rate, row.channels, row.replaygain_track_gain_db, row.replaygain_album_gain_db,
  ]), [
    ['open', 96000, 6, -5.4, 0],
    ['legacy', 44100, 2, null, null],
    ['partial', 48000, 1, null, 1.25],
    ['malformed', null, null, null, null],
    ['absent', null, null, null, null],
  ]);
});

test('complete empty catalogs can replace an earlier catalog', async t => {
  const f = fixture(t, { Items: { Items: [], TotalRecordCount: 0 }, getArtists: { artists: {} } });
  for (const type of ['jellyfin', 'subsonic'] as const) {
    f.catalog.push('old track');
    assert.equal((await f.sync(type)).tracksScanned, 0);
    assert.deepEqual(f.catalog, []);
  }
});

test('collected and streamed track counts agree for duplicate IDs', async t => {
  fixture(t, {
    Items: (url: URL) => ({ Items: url.searchParams.get('StartIndex') === '0' ? [jellyfinSong('new'), jellyfinSong('new')] : [] }),
    getAlbum: { album: { song: [{ id: 'new' }, { id: 'new' }] } },
  });
  const config = { baseUrl: 'https://fixture.invalid', username: 'user', password: 'fixture' };
  const jellyfin = await syncJellyfinCatalog(1, config, { authContext: { userId: 'user', accessToken: 'fixture' } });
  assert.equal(jellyfin.itemsScanned, 1);
  for (const result of [jellyfin, await syncSubsonicCatalog(1, config)]) {
    assert.equal(result.tracksScanned, 1);
    assert.deepEqual(result.tracks.map(track => track.source_track_id), ['new']);
  }
});
