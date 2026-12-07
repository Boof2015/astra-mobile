import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import type { RemoteSourceRow } from '../types/remote.ts';

// Run the shipped sync entry point and both HTTP clients. Room has a separate
// instrumentation fixture covering the same bridge calls on an actual database.
const nativeModule = 'data:text/javascript,export const AstraLibraryData = {}';
const { AstraLibraryData } = await import(nativeModule);
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier.endsWith('/modules/astra-library-scanner')) return next(nativeModule, context);
  if (specifier.startsWith('@/')) return next(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
  return next(specifier, context);
} });
const { syncRemoteSource } = await import('./remoteSync.ts');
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
    const body = endpoints[endpoint];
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
      catalog.push(...staged);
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
