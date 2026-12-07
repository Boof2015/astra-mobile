import { AstraAudioRoute } from '../../modules/astra-audio-route';
import { resolveJellyfinPlaybackRequest } from '@/stores/remoteSourcesStore';
import { resolveSubsonicPlaybackUrl } from '@/services/remoteUrls';

let listening = false;

export function startRemotePlaybackAuth(): void {
  if (listening) return;
  listening = true;
  AstraAudioRoute.addListener('onRemotePlaybackRequest', async ({ id, provider, sourceId, generation, trackId, rejectedToken, allowSignIn }) => {
    try {
      const { url, headers } = provider === 'subsonic'
        ? { url: resolveSubsonicPlaybackUrl(sourceId, generation, trackId), headers: null }
        : await resolveJellyfinPlaybackRequest(sourceId, generation, trackId, rejectedToken, allowSignIn);
      AstraAudioRoute.finishRemotePlaybackRequest(id, url, headers?.['X-Emby-Token'] ?? null, headers?.['X-Emby-Authorization'] ?? null, null);
    } catch (error) {
      const detail = error instanceof Error ? error.message : '';
      const label = provider === 'subsonic' ? 'Subsonic' : 'Jellyfin';
      let message = `Could not connect to ${label}. Check the server in Sources and try again.`;
      if (detail.startsWith(`${label} source changed.`)) message = detail;
      else if (provider === 'jellyfin' && /authentication failed \((401|403)\)|required\./i.test(detail)) {
        message = 'Jellyfin sign-in failed. Check this server’s credentials in Sources.';
      }
      AstraAudioRoute.finishRemotePlaybackRequest(id, null, null, null, message);
    }
  });
}
