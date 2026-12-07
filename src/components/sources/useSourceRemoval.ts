import { useCallback, useEffect, useRef, useState } from 'react';
import { AstraLibraryData } from '../../../modules/astra-library-scanner';
import { useRemoteSourcesStore } from '@/stores/remoteSourcesStore';

export function useSourceRemoval(id: number, done: () => void) {
  const [count, setCount] = useState<number | null>(null);
  const [purge, selectPurge] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(false);
  const readCount = useCallback(() => AstraLibraryData.countRemoteSourceTracks(id).then(
    total => { if (mounted.current) setCount(total); },
    cause => { if (mounted.current) setError(String(cause)); },
  ), [id]);
  useEffect(() => {
    mounted.current = true;
    void readCount();
    return () => { mounted.current = false; };
  }, [readCount]);

  async function remove() {
    if (count == null || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await useRemoteSourcesStore.getState().deleteSource(id, purge, count);
      done();
    } catch (cause) {
      if (mounted.current) {
        setCount(null);
        setError(cause instanceof Error ? cause.message : String(cause));
        await readCount();
      }
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return { count, purge, selectPurge, error, busy, readCount, remove };
}
