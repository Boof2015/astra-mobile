import { deleteDescription, keepDescription, removeMirrorsDescription, sourceTrackCount } from '@/components/sources/sourceAvailability';
import { useSourceRemoval } from '@/components/sources/useSourceRemoval';
import { useTvActive } from './TvFocus';
import { useTvBackHandler } from './TvBack';
import { TvSetupPage } from './TvSetupPage';

export function TvRemoveServer({ id, name, close, done }: { id: number; name: string; close: () => void; done: () => void }) {
  const state = useSourceRemoval(id, done);
  const active = useTvActive();
  const back = () => { if (!state.busy) close(); };
  useTvBackHandler(active, () => { back(); return true; });
  const count = state.count == null ? 'Counting tracks…' : sourceTrackCount(state.count);
  return <TvSetupPage eyebrow="MUSIC SERVER" title={`Remove ${name}?`} initial="keep"
    description={`${count}. ${state.purge ? deleteDescription : keepDescription} ${removeMirrorsDescription}`}
    choices={[
      { id: 'keep', label: 'Keep as unavailable', selected: !state.purge, run: () => state.selectPurge(false) },
      { id: 'delete', label: 'Delete from Astra', selected: state.purge, run: () => state.selectPurge(true) },
      ...(state.error ? [{ id: 'retry', label: 'Refresh track count', run: () => void state.readCount() }] : []),
    ]}
    next={{ label: state.busy ? 'Removing…' : state.purge ? `Delete ${count}` : 'Remove server', disabled: state.count == null || state.busy, run: () => void state.remove() }}
    message={state.error} busy={state.busy} back={back} />;
}
