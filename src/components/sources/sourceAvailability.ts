import type { TrackAvailabilityReason } from '@/types/library';

const reasons: Record<TrackAvailabilityReason, string> = {
  source_offline: 'Server offline',
  missing_upstream: 'Missing from server',
  source_disabled: 'Server disabled',
  source_removed: 'Server removed',
};

export function availabilityLabel(reason?: TrackAvailabilityReason | null): string | null {
  return reason ? reasons[reason] : null;
}

export function sourceTrackCount(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? 'track' : 'tracks'}`;
}

export const keepDescription = 'Keep favorites, local playlist entries and listening history. Tracks from this server will show as unavailable.';
export const deleteDescription = 'Delete these tracks and their favorites, playlist entries and listening history from this device.';
export const removeMirrorsDescription = 'Both choices remove this connection and its imported server playlists.';
