import { AstraAudioRoute } from '../../modules/astra-audio-route';
import { resolveJellyfinPlaybackRequest } from '@/stores/remoteSourcesStore';

let listening = false;

export function startJellyfinPlaybackAuth(): void {
  if (listening) return;
  listening = true;
  AstraAudioRoute.addListener('onJellyfinPlaybackRequest', async ({ id, sourceId, generation, trackId, rejectedToken, allowSignIn }) => {
    try {
      const { url, headers } = await resolveJellyfinPlaybackRequest(sourceId, generation, trackId, rejectedToken, allowSignIn);
      AstraAudioRoute.finishJellyfinPlaybackRequest(id, url, headers?.['X-Emby-Token'] ?? null, headers?.['X-Emby-Authorization'] ?? null, null);
    } catch (error) {
      const detail = error instanceof Error ? error.message : '';
      const message = detail.startsWith('Jellyfin source changed.') ? detail
        : /authentication failed \((401|403)\)|required\./i.test(detail)
          ? 'Jellyfin sign-in failed. Check this server’s credentials in Sources.'
          : 'Could not connect to Jellyfin. Check the server in Sources and try again.';
      AstraAudioRoute.finishJellyfinPlaybackRequest(id, null, null, null, message);
    }
  });
}
