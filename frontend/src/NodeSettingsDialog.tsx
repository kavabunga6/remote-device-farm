import { TranslatedText } from './TranslatedText';
import { useAccess } from './permissions';
import { getLocale, localizeText, t } from './i18n';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { api, type AgentCredential, type Host, type NodeOccupant, type Profile } from './api';
import { NodeDialogHeader } from './NodeDialogHeader';
import { NodeDiagnosticsDialog } from './NodeDiagnosticsDialog';
import { useAdminDialog } from './useAdminDialog';
import { useNodeResources } from './NodeHealth';
import { NodeSlotSettings, type NodeDraft } from './NodeSlotSettings';
import { NodeStatusPanel } from './NodeStatusPanel';
import { emulatorCpu, nodeSlotLimit } from './node-capacity';
import './NodeSettingsDialog.css';

function settingsOf({ displayName, slotMode, manualSlots, slotCpu, slotMemoryMb }: Host): NodeDraft {
  return { displayName, slotMode, manualSlots, slotCpu, slotMemoryMb };
}

const errorText = (error: unknown) => error instanceof Error ? error.message : t('ui.8f9c4884b8f9');
export function NodeSettingsDialog({ host, profiles, onClose, onRefresh }: { host: Host; profiles: Profile[]; onClose: () => void; onRefresh: () => void }) {
  const can = useAccess();
  const [saved, setSaved] = useState(() => settingsOf(host));
  const [edits, setEdits] = useState<Partial<NodeDraft>>({});
  useEffect(() => {
    setSaved(settingsOf(host));
  }, [host.displayName, host.slotMode, host.manualSlots, host.slotCpu, host.slotMemoryMb]);
  const draft = { ...saved, ...edits };
  const [disabled, setDisabled] = useState(host.disabled);
  const cpu = emulatorCpu(host, draft.slotMode);
  const maxSlotCpu = Math.min(16, cpu?.budget ?? 16);
  // Only submit valid values from the inactive mode, without losing edits
  // when the user temporarily switches modes.
  const validManual = Number.isInteger(draft.manualSlots) && draft.manualSlots >= 0 && draft.manualSlots <= nodeSlotLimit(host, false);
  const form = {
    ...draft,
    slotCpu: maxSlotCpu === 0 ? saved.slotCpu : draft.slotCpu,
    manualSlots: draft.slotMode === 'dynamic' && !validManual ? saved.manualSlots : draft.manualSlots,
  };
  const normalized = { ...form, displayName: form.displayName?.trim() || null };
  const dirty = (Object.keys(normalized) as (keyof NodeDraft)[]).some(key => normalized[key] !== saved[key]);
  const [credential, setCredential] = useState<AgentCredential | null>(null);
  const [revokeAsk, setRevokeAsk] = useState(false);
  useEffect(() => { if (!can('nodes.credentials')) return; let alive = true; api.agents().then(list => { if (alive) setCredential(list.find(item => item.hostId === host.id) ?? null); }).catch(() => {}); return () => { alive = false; }; }, [host.id]);
  const revokeToken = async () => {
    setOperation('revoke'); setError(''); setNotice('');
    try { await api.revokeAgent(host.id); setCredential(null); setRevokeAsk(false); setNotice(t('ui.b6f32b19e1d4')); onRefresh(); }
    catch (cause) { setError(errorText(cause)); }
    finally { setOperation(null); }
  };
  const [occupants, setOccupants] = useState<NodeOccupant[]>([]);
  const [occupancyError, setOccupancyError] = useState('');
  const [occupancyLoading, setOccupancyLoading] = useState(true);
  const [operation, setOperation] = useState<'settings' | 'availability' | 'revoke' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const busy = operation !== null;
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const closeActive = () => diagnosticsOpen ? setDiagnosticsOpen(false) : onClose();
  // Only one focus trap and Escape listener are active across both dialogs.
  const dialogRef = useAdminDialog(true, busy, closeActive);
  useLayoutEffect(() => {
    if (diagnosticsOpen || !opener.current) return;
    opener.current.focus({ preventScroll: true });
    opener.current = null;
  }, [diagnosticsOpen]);
  useEffect(() => setDisabled(host.disabled), [host.disabled]);
  useEffect(() => {
    // The slot count can stay unchanged as an owner or a session state changes.
    // Follow the inventory heartbeat, keeping the previous rows during the read.
    const controller = new AbortController();
    const { signal } = controller;
    void api.hostOccupants(host.id, signal).then(items => {
      if (signal.aborted) return;
      setOccupants(items);
      setOccupancyError('');
    }).catch(cause => {
      if (signal.aborted) return;
      setOccupants([]);
      setOccupancyError(errorText(cause));
    }).finally(() => { if (!signal.aborted) setOccupancyLoading(false); });
    return () => controller.abort();
  }, [host.id, host.activeSessions, host.lastSeenAt]);
  const change = (patch: Partial<NodeDraft>) => {
    setEdits(patch);
    setError('');
    setNotice('');
  };
  const set = <K extends keyof NodeDraft>(key: K, value: NodeDraft[K]) => change({ ...edits, [key]: value });
  const save = async (event: FormEvent) => {
    event.preventDefault(); if (busy || (!dirty && !host.policyPending)) return;
    setOperation('settings'); setError(''); setNotice('');
    try {
      const result = await api.updateHostSettings(host.id, normalized);
      setSaved(settingsOf(result.host));
      setEdits({});
      if (result.policyError) setError(result.policyError);
      else setNotice(t('ui.463fb930fe0b'));
      onRefresh();
    } catch (cause) { setError(errorText(cause)); }
    finally { setOperation(null); }
  };
  const toggleAvailability = async () => {
    if (busy) return;
    setOperation('availability'); setError(''); setNotice('');
    try {
      const result = await api.updateHostSettings(host.id, { disabled: !disabled });
      setDisabled(result.host.disabled);
      if (result.policyError) setError(result.policyError);
      else setNotice(result.host.disabled ? t('ui.8ccb85717747') : t('ui.43548cdee404'));
      onRefresh();
    } catch (cause) { setError(errorText(cause)); }
    finally { setOperation(null); }
  };

  const current = { ...host, disabled, maxSessions: disabled ? 0 : host.maxSessions,
    activeSessions: Math.max(host.activeSessions, occupants.length) };
  const resources = useNodeResources(current);
  return <div ref={dialogRef} tabIndex={-1} className="modal-backdrop" onMouseDown={event => {
    if (event.target !== event.currentTarget) return;
    // The browser would focus the backdrop after the dialog restores its trigger.
    event.preventDefault();
    if (!busy) closeActive();
  }}>
    <div hidden={diagnosticsOpen} className="modal node-window node-dialog" role="dialog" aria-modal="true" aria-labelledby="node-dialog-title">
      <NodeDialogHeader host={current} now={resources.now} busy={busy} onClose={onClose} onDiagnostics={button => {
        opener.current = button;
        setDiagnosticsOpen(true);
      }} />
      <div className="node-dialog-body">
        <form id="node-settings-form" className="node-dialog-form" onSubmit={event => void save(event)}>
          <div className="node-field">
            <label htmlFor="node-display-name">{t('ui.9174a54d0bfb')}</label>
            <input id="node-display-name" value={form.displayName ?? ''} onChange={event => set('displayName', event.target.value)}
              placeholder={host.agentName} maxLength={120} disabled={busy} />
          </div>
          <NodeSlotSettings host={current} profiles={profiles} form={form} now={resources.now}
            cpu={cpu} maxSlotCpu={maxSlotCpu} busy={busy} dirty={dirty} set={set} />
        </form>
        <aside className="node-dialog-side" aria-label={t('ui.cc55d1a1c3d8')}>
          <NodeStatusPanel host={current} resources={resources} occupants={occupants} occupancyLoading={occupancyLoading}
            occupancyError={occupancyError} busy={busy} toggling={operation === 'availability'}
            toggleAvailability={() => void toggleAvailability()} onClose={onClose} />
          {credential && credential.source !== 'environment' && credential.canRevoke !== false && <section className="node-token">
            <details><summary>{t('ui.ea7ba3379efe')}</summary><div className="node-token-body">
              <p><TranslatedText message="copy.NodeManagement.6703e34b" values={{ p0: new Date(credential.createdAt).toLocaleDateString(getLocale()) }} /></p>
              {can('nodes.credentials') && (revokeAsk ? <div className="token-confirm"><span>{t('ui.14db8088262d')}</span><button type="button" className="text-button danger-text" onClick={() => void revokeToken()} disabled={busy}>{t('ui.bc744ce9e1a8')}</button><button type="button" className="text-button" onClick={() => setRevokeAsk(false)} disabled={busy}>{t('ui.8fbe9b75cbdf')}</button></div> : <button type="button" className="text-button danger-text" onClick={() => setRevokeAsk(true)} disabled={busy}>{t('ui.c723810d8222')}</button>)}
            </div></details>
          </section>}
          {credential?.source === 'environment' && <p className="node-token-note">{t('ui.c3b5617b0bb6')}</p>}
        </aside>
      </div>
      <footer className="node-dialog-footer">
        <div className="node-dialog-footer-row">
          <div className="node-dialog-feedback">
            {error ? <div className="inline-error" role="alert">{localizeText(error)}</div>
              : notice ? <div className="node-notice" role="status">{localizeText(notice)}</div>
              : <p>{dirty ? t('images.unsaved') : t('ui.e917b5455771')}</p>}
            {dirty && <button type="button" className="text-button" disabled={busy} onClick={() => change({})}>
              {t('proxy.reset')}
            </button>}
          </div>
          <div className="modal-actions node-dialog-actions">
            <button type="button" className="button outline" onClick={onClose} disabled={busy}>{t('ui.a7a4033657e8')}</button>
            <button form="node-settings-form" className="button primary" type="submit" disabled={busy || (!dirty && !host.policyPending)}>
              {operation === 'settings' ? t('ui.9c27c381dd8b') : t('ui.d3257f0c9ba3')}
            </button>
          </div>
        </div>
      </footer>
    </div>
    {diagnosticsOpen && <NodeDiagnosticsDialog host={current} resources={resources} onClose={closeActive} />}
  </div>;
}
