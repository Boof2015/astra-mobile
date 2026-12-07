import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';

// Use the production source store, sync orchestration and HTTP clients. Replace
// the device services so a test can release an old reply at an exact boundary.
const moduleUrl = (source: string) => 'data:text/javascript,' + encodeURIComponent(source);
const bridge = moduleUrl('export const AstraLibraryData = {}');
const secrets = moduleUrl(`
  export const auth = new Map(), passwords = new Map();
  export const getRemoteSecret = async id => passwords.get(id);
  export const getRemoteSecureAuth = async id => auth.get(id) ?? {};
  export const setRemoteSecureAuth = async (id, values) => auth.set(id, values);
  export const setRemoteSecret = async (id, value) => passwords.set(id, value);
  export const setRemoteArtAuth = async () => {};
  export const deleteRemoteSecret = async id => { auth.delete(id); passwords.delete(id); };
`);
const aliases: Record<string, string> = {
  'expo-crypto': 'node:crypto',
  '../../modules/astra-library-scanner': bridge,
  '../../modules/astra-car': moduleUrl('export const AstraCar = { registerArtworkSource() {} }'),
  '@/services/remoteCredentials': secrets,
  '@/services/remoteUrls': moduleUrl('export const buildCoverArtUrlTemplate = () => null'),
  '@/stores/libraryStore': moduleUrl('export const useLibraryStore = { getState: () => ({ refresh: async () => {} }) }'),
};
const hook = registerHooks({ resolve(name, context, next) {
  if (Object.hasOwn(aliases, name)) return next(aliases[name], context);
  if (name.startsWith('@/')) return next(new URL(`../${name.slice(2)}.ts`, import.meta.url).href, context);
  return next(name, context);
} });
const { useRemoteSourcesStore: store, resolveJellyfinPlaybackRequest } = await import('./remoteSourcesStore.ts');
const { setResolvedRemoteConfig, getResolvedRemoteConfig, clearResolvedRemoteConfig } = await import('../services/remoteConfig.ts');
const { AstraLibraryData: db } = await import(bridge);
const { auth, passwords } = await import(secrets);
hook.deregister();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}
const items = (id: string) => Response.json({ Items: [{ Id: id }], TotalRecordCount: 1 });
function setup(t: TestContext, type = 'jellyfin') {
  const source = { id: 1, type, name: 'Fixture', base_url: 'https://fixture.invalid', username: 'old', enabled: true, last_status: 'unknown' };
  let row: typeof source | null = source;
  let catalog = ['saved'];
  let staged = 0;
  const generations = new Map<number, string[]>();
  const statuses: string[] = [];
  const personal: unknown[][] = [];
  auth.set(1, { accessToken: 'old-token', userId: 'old' });
  passwords.set(1, 'fixture');
  Object.assign(db, {
    getRemoteSource: async () => row && { ...row },
    listRemoteSources: async () => row ? [{ ...row }] : [],
    updateRemoteSource: async (_id: number, changes: Partial<typeof source>) => {
      if (row) Object.assign(row, Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)));
    },
    deleteRemoteSource: async () => { row = null; catalog = []; },
    setRemoteSourceStatus: async (_id: number, status: string) => { statuses.push(status); if (row) row.last_status = status; },
    beginRemoteSync: async () => { generations.set(++staged, []); return staged; },
    appendRemoteTracks: async (id: number, rows: { source_track_id: string }[]) => {
      generations.get(id)!.push(...rows.map(track => track.source_track_id));
      return rows.length;
    },
    commitRemoteSync: async (id: number) => {
      catalog = generations.get(id)!;
      generations.delete(id);
      return { tracksScanned: catalog.length, removed: 0 };
    },
    abortRemoteSync: async (id: number) => { generations.delete(id); },
    replaceRemoteUserState: async (...args: unknown[]) => { personal.push(args); },
  });
  store.setState({ sources: [], progressById: {} });
  const started = deferred<AbortSignal>();
  const reply = deferred<Response>();
  const responses: (Response | (() => Promise<Response>))[] = [];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    requests++;
    if (requests === 1) {
      started.resolve(init.signal!);
      return reply.promise; // Deliberately ignores cancellation until the test releases it.
    }
    assert.ok(responses.length, 'Unexpected extra request');
    const next = responses.shift()!;
    return typeof next === 'function' ? next() : next;
  });
  return {
    ...store.getState(), started: started.promise, reply, responses, statuses, personal, generations,
    get catalog() { return catalog; }, get requests() { return requests; },
  };
}

function playbackAccount(t: TestContext) {
  const config = { id: 1, type: 'jellyfin' as const, baseUrl: 'https://fixture.invalid',
    username: 'old', password: 'fixture', accessToken: 'old', userId: 'user' };
  setResolvedRemoteConfig(config);
  t.after(() => clearResolvedRemoteConfig(1));
  const generation = getResolvedRemoteConfig(1)!.generation;
  return () => resolveJellyfinPlaybackRequest(1, generation, 'song', 'old');
}

test('preparing retained Jellyfin playback checks the queued account without signing in', async t => {
  const f = setup(t);
  const config = { id: 1, type: 'jellyfin' as const, baseUrl: 'https://fixture.invalid',
    username: 'listener', password: 'fixture' };
  setResolvedRemoteConfig(config);
  t.after(() => clearResolvedRemoteConfig(config.id));
  const generation = getResolvedRemoteConfig(1)!.generation;
  const prepare = () => resolveJellyfinPlaybackRequest(1, generation, 'song', null, false);
  assert.deepEqual(await prepare(), { url: 'https://fixture.invalid/Audio/song/stream?static=true', headers: null });
  setResolvedRemoteConfig({ ...config, accessToken: 'cached' });
  assert.equal((await prepare()).headers?.['X-Emby-Token'], 'cached');
  setResolvedRemoteConfig({ ...config, username: 'new' });
  await assert.rejects(prepare(), /source changed/i);
  clearResolvedRemoteConfig(1);
  await assert.rejects(prepare(), /source changed/i);
  assert.equal(f.requests, 0);
});

test('overlapping playback reads renew one rejected token and reuse the saved replacement', async t => {
  const f = setup(t);
  const open = playbackAccount(t);
  const reads = [open(), open()];
  await f.started;
  f.reply.resolve(Response.json({ AccessToken: 'renewed', User: { Id: 'user' } }));
  for (const response of [...await Promise.all(reads), await open()]) {
    assert.equal(response.headers?.['X-Emby-Token'], 'renewed');
    assert.equal(response.url, 'https://fixture.invalid/Audio/song/stream?static=true');
  }
  assert.equal(auth.get(1).accessToken, 'renewed');
  assert.equal(f.requests, 1);
});

test('a late playback sign-in cannot write credentials after an account switch', async t => {
  const f = setup(t);
  const open = playbackAccount(t);
  const read = open();
  await f.started;
  await f.updateSource(1, { username: 'new' });
  f.reply.resolve(Response.json({ AccessToken: 'obsolete', User: { Id: 'user' } }));
  await assert.rejects(read, /source changed/i);
  await assert.rejects(open(), /source changed/i);
  assert.equal(auth.get(1).accessToken, null);
  assert.equal(f.requests, 1);
});

for (const action of ['disable', 'remove', 'account', 'server', 'password']) {
  test(`${action} cancels a pending catalog and discards its late result`, async t => {
    const f = setup(t);
    const old = f.syncSource(1);
    const signal = await f.started;
    if (action === 'remove') await f.deleteSource(1, true);
    else {
      const edit = { disable: { enabled: false }, account: { username: 'new' },
        server: { baseUrl: 'https://replacement.invalid' }, password: { password: 'replacement' } }[action]!;
      await f.updateSource(1, edit);
    }
    assert.equal(signal.aborted, true);
    assert.equal(f.generations.size, 0, 'Room staging was released before the old response arrived');
    if (action === 'disable') await f.syncSource(1);
    f.reply.resolve(items('obsolete'));
    await old;
    assert.deepEqual(f.catalog, action === 'remove' ? [] : ['saved']);
    assert.deepEqual(f.statuses, []);
    assert.deepEqual(f.personal, []);
    assert.equal(f.requests, 1);
    assert.equal(f.generations.size, 0);
  });
}

test('two simultaneous syncs share one import and a rename lets it finish', async t => {
  const f = setup(t);
  const first = f.syncSource(1);
  const second = f.syncSource(1);
  const signal = await f.started;
  await f.updateSource(1, { name: 'New label' });
  assert.equal(signal.aborted, false);
  f.reply.resolve(items('current'));
  await Promise.all([first, second]);
  assert.equal(f.requests, 1);
  assert.deepEqual(f.catalog, ['current']);
  assert.deepEqual(f.statuses, ['ok']);
});

test('a replacement account can sync before a cancelled sign-in returns', async t => {
  const f = setup(t);
  auth.delete(1);
  const old = f.syncSource(1);
  await f.started;
  await f.updateSource(1, { username: 'new', password: 'new-password' });
  f.responses.push(Response.json({ AccessToken: 'new-token', User: { Id: 'new' } }), items('new-song'));
  await f.syncSource(1);
  f.reply.resolve(Response.json({ AccessToken: 'old-token', User: { Id: 'old' } }));
  await old;
  assert.equal(auth.get(1).accessToken, 'new-token');
  assert.deepEqual(f.catalog, ['new-song']);
  assert.deepEqual(f.statuses, ['ok']);
});

test('an edit waits for a native publish already dispatched and suppresses stale status', async t => {
  const f = setup(t);
  const started = deferred<void>();
  const finish = deferred<void>();
  const commit = db.commitRemoteSync;
  db.commitRemoteSync = async (id: number) => { started.resolve(); await finish.promise; return commit(id); };
  const sync = f.syncSource(1);
  await f.started;
  f.reply.resolve(items('old-account'));
  await started.promise;
  const removal = f.deleteSource(1, true);
  finish.resolve();
  await Promise.all([sync, removal]);
  assert.deepEqual(f.catalog, []);
  assert.deepEqual(f.statuses, []);
});

test('a late Subsonic playlist response cannot restore personal state after removal', async t => {
  const f = setup(t, 'subsonic');
  const body = (fields: object) => Response.json({ 'subsonic-response': { status: 'ok', ...fields } });
  const readingPlaylists = deferred<void>();
  const playlists = deferred<Response>();
  f.responses.push(body({ starred: { song: [{ id: 'saved' }] } }), () => {
    readingPlaylists.resolve();
    return playlists.promise;
  });
  const sync = f.syncSource(1);
  await f.started;
  f.reply.resolve(body({ artists: {} }));
  await readingPlaylists.promise;
  await f.deleteSource(1, true);
  playlists.resolve(body({ playlists: {} }));
  await sync;
  assert.deepEqual(f.personal, []);
  assert.deepEqual(f.statuses, []);
  assert.deepEqual(f.catalog, []);
});

for (const type of ['subsonic', 'jellyfin']) {
  test(`${type} recovers after an outage when the next catalog read still fails`, async t => {
    const f = setup(t, type);
    const offline = () => new Response(null, { status: 503 });
    f.responses.push(offline(), offline());
    const first = f.syncSource(1);
    f.reply.resolve(offline());
    await first;
    assert.deepEqual(f.statuses, ['offline']);
    f.responses.push(type === 'jellyfin' ? Response.json({ Id: 'old' })
      : Response.json({ 'subsonic-response': { status: 'ok' } }), offline(), offline());
    await f.syncSource(1);
    assert.deepEqual(f.statuses, ['offline', 'reachable', 'error']);
    assert.deepEqual(f.catalog, ['saved']);
    assert.equal(f.generations.size, 0);
  });
}

test('removal defaults to keep and requires reviewing a changed count', async t => {
  const f = setup(t);
  let removed: boolean | undefined;
  db.countRemoteSourceTracks = async () => 2;
  db.deleteRemoteSource = async (_id: number, purge: boolean) => { removed = purge; };
  await assert.rejects(f.deleteSource(1, true, 1), /count changed/);
  assert.equal(removed, undefined);
  await f.deleteSource(1);
  assert.equal(removed, false);
});

test('a catalog-only service error leaves a reachable server online', async t => {
  const f = setup(t);
  f.responses.push(new Response(null, { status: 503 }), Response.json({ Id: 'old' }));
  const sync = f.syncSource(1);
  f.reply.resolve(new Response(null, { status: 503 }));
  await sync;
  assert.deepEqual(f.statuses, ['error']);
  assert.deepEqual(f.catalog, ['saved']);
});
