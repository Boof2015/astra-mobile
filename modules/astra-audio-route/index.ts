import { requireOptionalNativeModule, type NativeModule } from 'expo-modules-core';
import type { AudioOutputRoute } from '../../src/types/audio';
import type { AudioDiagnosticsSnapshot } from '../../src/audio/audioDiagnostics';
import type { RemoteSourceType } from '../../src/types/remote';

type AstraAudioRouteEvents = {
  onAudioRouteChanged: (route: AudioOutputRoute | null) => void;
  onRemotePlaybackRequest: (event: {
    id: string; provider: RemoteSourceType; sourceId: number; generation: number; trackId: string; rejectedToken: string | null; allowSignIn: boolean;
  }) => void;
};

declare class AstraAudioRouteModuleType extends NativeModule<AstraAudioRouteEvents> {
  finishRemotePlaybackRequest(id: string, url: string | null, token: string | null, authorization: string | null, error: string | null): void;
  getCurrentRoute(): AudioOutputRoute | null;
  getAudioDiagnostics(): AudioDiagnosticsSnapshot;
  start(): void;
  stop(): void;
}

const native = requireOptionalNativeModule<AstraAudioRouteModuleType>('AstraAudioRoute');

export const isAstraAudioRouteAvailable = native !== null;

export const AstraAudioRoute = native ?? {
  finishRemotePlaybackRequest: () => {},
  addListener: () => ({ remove: () => {} }),
  removeAllListeners: () => {},
  getCurrentRoute: () => null,
  getAudioDiagnostics: (): AudioDiagnosticsSnapshot | null => null,
  start: () => {},
  stop: () => {},
};
