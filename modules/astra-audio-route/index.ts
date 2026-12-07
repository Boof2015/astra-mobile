import { requireOptionalNativeModule, type NativeModule } from 'expo-modules-core';
import type { AudioOutputRoute } from '../../src/types/audio';
import type { AudioDiagnosticsSnapshot } from '../../src/audio/audioDiagnostics';

type AstraAudioRouteEvents = {
  onAudioRouteChanged: (route: AudioOutputRoute | null) => void;
  onJellyfinPlaybackRequest: (event: {
    id: string; sourceId: number; generation: number; trackId: string; rejectedToken: string | null; allowSignIn: boolean;
  }) => void;
};

declare class AstraAudioRouteModuleType extends NativeModule<AstraAudioRouteEvents> {
  finishJellyfinPlaybackRequest(id: string, url: string | null, token: string | null, authorization: string | null, error: string | null): void;
  getCurrentRoute(): AudioOutputRoute | null;
  getAudioDiagnostics(): AudioDiagnosticsSnapshot;
  start(): void;
  stop(): void;
}

const native = requireOptionalNativeModule<AstraAudioRouteModuleType>('AstraAudioRoute');

export const isAstraAudioRouteAvailable = native !== null;

export const AstraAudioRoute = native ?? {
  finishJellyfinPlaybackRequest: () => {},
  addListener: () => ({ remove: () => {} }),
  removeAllListeners: () => {},
  getCurrentRoute: () => null,
  getAudioDiagnostics: (): AudioDiagnosticsSnapshot | null => null,
  start: () => {},
  stop: () => {},
};
