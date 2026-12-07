import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { clearResolvedRemoteConfig, setResolvedRemoteConfig } from './remoteConfig.ts';

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'expo-crypto') {
      return next('data:text/javascript,export const getRandomValues = bytes => globalThis.crypto.getRandomValues(bytes)', context);
    }
    if (specifier.startsWith('@/')) {
      return next(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
    }
    if (specifier.startsWith('./') && !specifier.endsWith('.ts')) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});
const { streamUrlForTrack } = await import('./remoteUrls.ts');
const { buildSubsonicStreamUrl } = await import('./subsonic.ts');
const { buildJellyfinOriginalStreamUrl, buildJellyfinStreamRequestHeaders } = await import('./jellyfin.ts');
hook.deregister();

const source = {
  id: 7, type: 'subsonic' as const, baseUrl: 'https://music.invalid/navidrome',
  username: 'listener', password: 'fixture',
};

test('each Subsonic signature uses six new secure bytes encoded as lowercase hex', t => {
  const samples = [[0, 1, 15, 16, 128, 255], [255, 254, 253, 252, 251, 250]];
  const fill = t.mock.method(globalThis.crypto, 'getRandomValues', (bytes: Uint8Array) => {
    assert.equal(bytes.length, 6);
    bytes.set(samples.shift()!);
    return bytes;
  });
  for (const salt of ['00010f1080ff', 'fffefdfcfbfa']) {
    const { searchParams } = new URL(buildSubsonicStreamUrl(source, 'song'));
    assert.equal(searchParams.get('s'), salt);
    assert.equal(searchParams.get('t'), createHash('md5').update(source.password + salt).digest('hex'));
  }
  assert.equal(fill.mock.callCount(), 2);
});

test('Subsonic playback requests the original even when the server defaults to transcoding', t => {
  setResolvedRemoteConfig(source);
  t.after(() => clearResolvedRemoteConfig(source.id));
  const trackId = 'disc 1/A&B';
  const url = streamUrlForTrack({
    id: '12', path: `subsonic://7/track/${encodeURIComponent(trackId)}`,
    sourceType: 'subsonic', sourceId: source.id, sourceTrackId: trackId,
    title: 'Fixture', artist: 'Artist', album: 'Album', duration: 20, format: 'OPUS',
  });
  assert.ok(url);
  const { pathname, searchParams } = new URL(url);
  assert.equal(pathname, '/navidrome/rest/stream.view');
  assert.equal(searchParams.get('id'), trackId);
  assert.equal(searchParams.get('format'), 'raw');
  assert.equal(searchParams.get('maxBitRate'), '0');
  assert.match(searchParams.get('s')!, /^[\da-f]{12}$/);
  assert.equal(searchParams.get('t'), createHash('md5').update(source.password + searchParams.get('s')).digest('hex'));
  assert.equal(searchParams.has('p'), false);
});

test('a capped Subsonic stream still allows server transcoding', () => {
  const { searchParams } = new URL(buildSubsonicStreamUrl(source, 'song', { maxBitRateKbps: 192 }));
  assert.equal(searchParams.has('format'), false);
  assert.equal(searchParams.get('maxBitRate'), '192');
});

test('Jellyfin Original uses the authenticated static audio endpoint', t => {
  const config = {
    ...source, id: 8, type: 'jellyfin' as const, baseUrl: 'https://music.invalid/jellyfin/',
  };
  setResolvedRemoteConfig(config);
  t.after(() => clearResolvedRemoteConfig(config.id));
  const trackId = 'disc 1/A&B';
  const track = {
    id: '12', path: `jellyfin://8/track/${encodeURIComponent(trackId)}`,
    sourceType: config.type, sourceId: config.id, sourceTrackId: trackId,
    title: 'Fixture', artist: 'Artist', album: 'Album', duration: 20, format: 'FLAC',
  };
  const identity = streamUrlForTrack(track);
  assert.ok(identity?.startsWith(track.path + '?generation='));
  setResolvedRemoteConfig({ ...config, accessToken: 'fixture-token' });
  assert.equal(streamUrlForTrack(track), identity, 'token rotation preserves the queued identity');
  const { pathname, searchParams } = new URL(buildJellyfinOriginalStreamUrl(config, trackId));
  assert.equal(pathname, '/jellyfin/Audio/disc%201%2FA%26B/stream');
  assert.equal(searchParams.get('static'), 'true');
  assert.equal(searchParams.has('api_key'), false);
  const headers = buildJellyfinStreamRequestHeaders(config, 'fixture-token');
  assert.equal(headers['X-Emby-Token'], 'fixture-token');
  assert.match(headers['X-Emby-Authorization'], /Token="fixture-token"/);
  setResolvedRemoteConfig({ ...config, username: 'another-account' });
  assert.notEqual(streamUrlForTrack(track), identity);
});
