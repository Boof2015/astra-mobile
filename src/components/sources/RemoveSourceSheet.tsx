import { ActionSheet } from '@/components/sheets/ActionSheet';
import type { RemoteSourceRow } from '@/types/remote';
import { deleteDescription, keepDescription, removeMirrorsDescription, sourceTrackCount } from './sourceAvailability';
import { useSourceRemoval } from './useSourceRemoval';

export function RemoveSourceSheet({ source, close }: { source: RemoteSourceRow; close: () => void }) {
  const state = useSourceRemoval(source.id, close);
  const count = state.count == null ? 'Counting tracks…' : sourceTrackCount(state.count);
  return <ActionSheet visible title={`Remove ${source.name}? · ${count}`} onClose={() => { if (!state.busy) close(); }}
    items={[
      { key: 'keep', label: 'Keep as unavailable', subtitle: keepDescription, selected: !state.purge, disabled: state.busy, onPress: () => state.selectPurge(false) },
      { key: 'delete', label: 'Delete from Astra', subtitle: deleteDescription, selected: state.purge, disabled: state.busy, onPress: () => state.selectPurge(true) },
      ...(state.error ? [{ key: 'error', label: state.error, subtitle: 'Refresh track count', onPress: () => void state.readCount() }] : []),
      { key: 'confirm', label: state.busy ? 'Removing…' : state.purge ? `Delete ${count}` : 'Remove server', subtitle: removeMirrorsDescription,
        destructive: state.purge, disabled: state.count == null || state.busy, onPress: () => void state.remove() },
    ]} />;
}
