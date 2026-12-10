import { useEffect, useRef, useState } from 'react';

// Ignore completed work from a previous lease, a closed panel or a superseded request.
export function useIosDiagnosticTask() {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  useEffect(() => () => { request.current?.abort(); }, []);
  async function run<T>(work: (signal: AbortSignal) => Promise<T>, apply: (data: T) => void) {
    request.current?.abort();
    const ctrl = new AbortController();
    request.current = ctrl; setBusy(true); setFailed(false);
    try {
      const result = await work(ctrl.signal);
      if (!ctrl.signal.aborted) apply(result);
    } catch { if (!ctrl.signal.aborted) setFailed(true); }
    finally { if (!ctrl.signal.aborted) setBusy(false); }
  }
  return { busy, failed, run };
}
