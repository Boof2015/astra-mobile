import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { clearResolvedRemoteConfig, setResolvedRemoteConfig } from './remoteConfig.ts';
import type { Track } from '../types/audio.ts';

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
const { resolveSubsonicPlaybackUrl, streamRequestForTrack } = await import('./remoteUrls.ts');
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
  const request = streamRequestForTrack({
    id: '12', path: `subsonic://7/track/${encodeURIComponent(trackId)}`,
    sourceType: 'subsonic', sourceId: source.id, sourceTrackId: trackId,
    title: 'Fixture', artist: 'Artist', album: 'Album', duration: 20, format: 'OPUS',
  });
  assert.ok(request);
  const queued = new URL(request.url);
  assert.equal(queued.protocol, 'subsonic:');
  assert.deepEqual([...queued.searchParams.keys()], ['generation']);
  const generation = Number(queued.searchParams.get('generation'));
  const { pathname, searchParams } = new URL(resolveSubsonicPlaybackUrl(source.id, generation, trackId));
  assert.equal(pathname, '/navidrome/rest/stream.view');
  assert.equal(searchParams.get('id'), trackId);
  assert.equal(searchParams.get('format'), 'raw');
  assert.equal(searchParams.get('maxBitRate'), '0');
  assert.match(searchParams.get('s')!, /^[\da-f]{12}$/);
  assert.equal(searchParams.get('t'), createHash('md5').update(source.password + searchParams.get('s')).digest('hex'));
  assert.equal(searchParams.has('p'), false);
  const reopened = new URL(resolveSubsonicPlaybackUrl(source.id, generation, trackId));
  assert.notEqual(reopened.searchParams.get('s'), searchParams.get('s'));
  for (const replacement of [{ ...source, username: 'other' }, { ...source, type: 'jellyfin' as const }]) {
    setResolvedRemoteConfig(replacement);
    assert.throws(() => resolveSubsonicPlaybackUrl(source.id, generation, trackId), /Subsonic source changed/);
  }
  clearResolvedRemoteConfig(source.id);
  assert.throws(() => resolveSubsonicPlaybackUrl(source.id, generation, trackId), /Subsonic source changed/);
});

test('a capped Subsonic stream still allows server transcoding', () => {
  const { searchParams } = new URL(buildSubsonicStreamUrl(source, 'song', { maxBitRateKbps: 192 }));
  assert.equal(searchParams.has('format'), false);
  assert.equal(searchParams.get('maxBitRate'), '192');
});

test('retained Original identity follows the account, song and audio revision across fresh signatures', t => {
  const config = { ...source, baseUrl: 'https://proxy:proxy-pass@music.invalid/navidrome' };
  const track: Track = {
    id: '12', path: 'subsonic://7/track/song', sourceType: 'subsonic', sourceId: config.id,
    sourceTrackId: 'song', sourcePath: 'album/song.opus', duration: 20, format: 'OPUS',
    title: 'Song', artist: 'Artist', album: 'Album',
  };
  setResolvedRemoteConfig(config);
  t.after(() => { clearResolvedRemoteConfig(config.id); clearResolvedRemoteConfig(9); });
  const first = streamRequestForTrack(track)!;
  const key = first.retainedAudioKey!;
  const previousKey = JSON.stringify([1, 'subsonic', 7, 'https://proxy@music.invalid/navidrome/rest/stream.view',
    'listener', 'song', 'original', 'album/song.opus', 20, 'OPUS', null, null, null, null, null]);
  assert.equal(key, previousKey, 'existing Subsonic entries still have the same disk key');
  for (const secret of [config.password, 'proxy-pass']) {
    assert.ok(!key.includes(secret));
    assert.ok(!first.url.includes(secret));
  }
  setResolvedRemoteConfig({ ...config, password: 'rotated', baseUrl: config.baseUrl + '/' });
  const next = streamRequestForTrack({ ...track, title: 'New display title' })!;
  assert.notEqual(next.url, first.url);
  assert.equal(next.retainedAudioKey, key);
  for (const account of [{ ...config, id: 9 }, { ...config, username: 'listener2' },
    { ...config, baseUrl: 'https://music.invalid/other' }]) {
    setResolvedRemoteConfig(account);
    assert.notEqual(streamRequestForTrack({ ...track, sourceId: account.id })?.retainedAudioKey, key);
  }
});

for (const provider of ['subsonic', 'jellyfin'] as const) {
  test(`${provider} isolates same-ID accounts and replaces retained audio only for audio revisions`, t => {
    const config = { ...source, type: provider };
    const track: Track = {
      id: '12', path: `${provider}://7/track/same`, sourceType: provider, sourceId: config.id,
      sourceTrackId: 'same', sourcePath: 'song.wav', duration: 3, format: 'wav', codec: 'pcm',
      sampleRate: 44100, bitDepth: 16, channels: 1, bitrate: 706,
      title: 'First title', album: 'Album', artist: 'Artist',
    };
    setResolvedRemoteConfig(config);
    t.after(() => clearResolvedRemoteConfig(config.id));
    const key = streamRequestForTrack(track)!.retainedAudioKey;
    assert.ok(key);
    const revisions: Partial<Track>[] = [
      { sourceTrackId: 'other' }, { sourcePath: 'moved.wav' }, { duration: 4 }, { format: 'FLAC' },
      { codec: 'flac' }, { sampleRate: 48000 }, { bitDepth: 24 }, { channels: 2 }, { bitrate: 768 },
      { sourcePath: undefined }, { codec: undefined }, { sampleRate: undefined },
    ];
    for (const revision of revisions) {
      assert.notEqual(streamRequestForTrack({ ...track, ...revision })?.retainedAudioKey, key);
    }
    assert.equal(streamRequestForTrack({ ...track, id: '19', title: 'Retitled', artist: 'Corrected',
      album: 'Renamed', genre: 'New', artworkSourceId: 'new-cover' })?.retainedAudioKey, key);
    setResolvedRemoteConfig({ ...config, username: 'second' });
    assert.notEqual(streamRequestForTrack(track)?.retainedAudioKey, key);
    setResolvedRemoteConfig({ ...config, baseUrl: 'https://music.invalid/another' });
    assert.notEqual(streamRequestForTrack(track)?.retainedAudioKey, key);
  });
}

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
  const request = streamRequestForTrack(track);
  const key = request?.retainedAudioKey;
  assert.ok(key);
  const identity = request?.url;
  assert.ok(identity?.startsWith(track.path + '?generation='));
  setResolvedRemoteConfig({ ...config, accessToken: 'fixture-token' });
  assert.equal(streamRequestForTrack(track)?.url, identity, 'token rotation preserves the queued identity');
  assert.equal(streamRequestForTrack(track)?.retainedAudioKey, key);
  clearResolvedRemoteConfig(config.id);
  setResolvedRemoteConfig({ ...config, password: 'new-password', baseUrl: 'https://music.invalid/jellyfin' });
  assert.notEqual(streamRequestForTrack(track)?.url, identity, 'a new generation invalidates the old queue handle');
  assert.equal(streamRequestForTrack(track)?.retainedAudioKey, key, 'cold replay works without a token');
  assert.notEqual(streamRequestForTrack({ ...track, sourcePath: 'replacement.flac' })?.retainedAudioKey, key);
  const { pathname, searchParams } = new URL(buildJellyfinOriginalStreamUrl(config, trackId));
  assert.equal(pathname, '/jellyfin/Audio/disc%201%2FA%26B/stream');
  assert.equal(searchParams.get('static'), 'true');
  assert.equal(searchParams.has('api_key'), false);
  const headers = buildJellyfinStreamRequestHeaders(config, 'fixture-token');
  assert.equal(headers['X-Emby-Token'], 'fixture-token');
  assert.match(headers['X-Emby-Authorization'], /Token="fixture-token"/);
  setResolvedRemoteConfig({ ...config, username: 'another-account' });
  assert.notEqual(streamRequestForTrack(track)?.url, identity);
  assert.notEqual(streamRequestForTrack(track)?.retainedAudioKey, key);
});
