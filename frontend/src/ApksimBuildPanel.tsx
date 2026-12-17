import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { t, type MessageKey } from './i18n';
import { imagesApi, type ApksimBuildStatus } from './images-api';

const phaseCopy = {
  idle: 'apksim.idle', busy: 'images.error.build_busy', building: 'ui.a559dbfa4ef0', ready: 'apksim.ready',
  failed: 'apksim.failed', unconfigured: 'ui.51073b594baa', offline: 'catalog.offline',
  unsupported: 'apksim.unsupported', unavailable: 'apksim.unavailable',
} as const satisfies Record<ApksimBuildStatus['phase'], MessageKey>;
const stages = ['preparing', 'starting', 'building', 'importing'];
const errors = new Set(['build_busy', 'build_disk_reserve', 'build_memory_reserve', 'build_host_pressure', 'build_metrics_unavailable', 'build_worker_unavailable', 'build_cache_ownership', 'build_cleanup_failed']);

export function ApksimBuildPanel({ canBuild }: { canBuild: boolean }) {
  const [status, setStatus] = useState<ApksimBuildStatus | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const submission = useRef<AbortController | null>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      if (!pending.current) {
        const control = new AbortController();
        request.current = control;
        try {
          const value = await imagesApi.apksimStatus(control.signal);
          if (!disposed && !control.signal.aborted) { setStatus(value); setError(''); }
        } catch {
          if (!disposed && !control.signal.aborted) setError(t('apksim.unavailable'));
        }
      }
      if (!disposed) timer = setTimeout(() => void refresh(), 3000);
    }
    void refresh();
    return () => { disposed = true; clearTimeout(timer); request.current?.abort(); submission.current?.abort(); };
  }, []);

  const canSubmit = canBuild && !error && !sending && confirmed && status &&
    (status.phase === 'idle' || status.phase === 'failed' && !['apksim_unverified_image', 'apksim_inspection_failed'].includes(status.errorCode ?? ''));

  async function build() {
    if (!canSubmit || pending.current) return;
    pending.current = true;
    setSending(true);
    request.current?.abort();
    const control = new AbortController();
    submission.current = control;
    try {
      const result = await imagesApi.buildApksim(control.signal);
      if (!control.signal.aborted) { setStatus(result); setError(''); }
    } catch (cause) {
      if (!control.signal.aborted) setError(cause instanceof Error ? cause.message : t('apksim.unavailable'));
    } finally {
      pending.current = false;
      if (!control.signal.aborted) setSending(false);
    }
  }

  return <section className="emulator-apksim-card" aria-labelledby="apksim-image-heading">
    <div><h3 id="apksim-image-heading">{t('apksim.product')} <span>{t('apksim.api')}</span></h3>
      <p>{t('apksim.description')}</p>
      {status?.builder && <p><strong>{t('ui.87fcd6a540f5')}:</strong> {status.builder.name}</p>}</div>
    <div className="emulator-apksim-status" role="status" aria-live="polite">
      <strong>{error || (status ? t(phaseCopy[status.phase]) : t('catalog.loading'))}</strong>
      {!error && status?.phase === 'building' && status.stage && stages.includes(status.stage) &&
        <span>{t(('build.stage.' + status.stage) as MessageKey)}</span>}
      {!error && status?.errorCode && errors.has(status.errorCode) &&
        <span>{t(('images.error.' + status.errorCode) as MessageKey)}</span>}
      {!error && status?.phase === 'ready' && <><code dir="ltr">{status.image}</code><code dir="ltr">{status.imageId}</code></>}
    </div>
    {canBuild && status && ['idle', 'busy', 'building', 'failed'].includes(status.phase) && <div className="emulator-apksim-actions">
      <div><label className="emulator-catalog-choice">
        <input type="checkbox" checked={confirmed} disabled={sending || status.phase === 'building'} onChange={event => setConfirmed(event.currentTarget.checked)} />
        {t('apksim.termsRequired')}
      </label>
      <a href="https://developer.android.com/studio/terms" target="_blank" rel="noopener noreferrer">{t('apksim.termsLink')}</a></div>
      <button type="button" className="button primary" disabled={!canSubmit} aria-busy={sending} onClick={() => void build()}>
        <Icon name="download" size={16}/>{t('apksim.buildLocal')}
      </button>
    </div>}
  </section>;
}
