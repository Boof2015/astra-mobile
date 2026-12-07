import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { clearResolvedRemoteConfig, setResolvedRemoteConfig } from './remoteConfig.ts';

const hook = registerHooks({
  resolve(specifier, context, next) {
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
hook.deregister();

const source = {
  id: 7, type: 'subsonic' as const, baseUrl: 'https://music.invalid/navidrome',
  username: 'listener', password: 'fixture',
};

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
  assert.equal(streamUrlForTrack(track), null);
  setResolvedRemoteConfig({ ...config, accessToken: 'fixture-token' });
  const url = streamUrlForTrack(track);
  assert.ok(url);
  const { pathname, searchParams } = new URL(url);
  assert.equal(pathname, '/jellyfin/Audio/disc%201%2FA%26B/stream');
  assert.equal(searchParams.get('static'), 'true');
  assert.equal(searchParams.get('api_key'), 'fixture-token');
});
