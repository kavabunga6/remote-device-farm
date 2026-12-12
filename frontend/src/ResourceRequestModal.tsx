import { useEffect, useState } from 'react';
import { api } from './api';
import { t } from './i18n';
import { Icon } from './icons';
import { useAccess } from './permissions';
import { DEVICE_STATE_LABEL, runtimeStatusLabel } from './devices';
import { resourceKindLabel } from './resource-label';
import type { ResourceKind, ResourceSelector } from './resource-api';
import { useResourceRequest } from './useResourceRequest';
import { browserLabel } from './browser-label';
import { concreteBrowserFilters, CONCRETE_BROWSER_FIELDS, resourceFieldValue } from './browser-resource-selection';
import { useAdminDialog } from './useAdminDialog';
import './ResourceRequestModal.css';

export function ResourceRequestModal({ onClose, onOpen, browserOnly = false, iosOnly = false }: { onClose: () => void; onOpen: (id: string) => void; browserOnly?: boolean; iosOnly?: boolean }) {
  const allowed = useAccess();
  const flow = useResourceRequest(onOpen, { enabled: allowed('sessions.create') });
  const [kind, setKind] = useState<ResourceKind | ''>('');
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [targetChoice, setTarget] = useState('');
  const [lightweight, setLightweight] = useState(false);
  const [released, setReleased] = useState(false);
  const [releaseError, setReleaseError] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const resources = flow.resources.filter(resource => iosOnly ? resource.kind === 'ios-simulator' : !browserOnly || resource.kind === 'browser');
  const kinds = [...new Set(resources.map(resource => resource.kind))];
  const currentKind = kind || kinds[0];
  const offered = resources.filter(resource => resource.kind === currentKind);
  const singleSimulator = iosOnly && offered.length === 1;
  const target = singleSimulator ? offered[0].id : targetChoice;
  const effectiveFilters = currentKind === 'browser' ? concreteBrowserFilters(offered, filters) : filters;
  const selectionKey = JSON.stringify(effectiveFilters);
  useEffect(() => {
    if (currentKind === 'browser' && !flow.loading && !flow.request && JSON.stringify(filters) !== selectionKey) setFilters(effectiveFilters);
  }, [currentKind, flow.loading, flow.request, selectionKey]);
  const matching = offered.filter(resource => Object.entries(effectiveFilters).every(([key, value]) => !value || resourceFieldValue(resource, key) === value));
  const selected = matching.find(resource => resource.id === target);
  const hasSelection = currentKind !== 'browser' || Boolean(effectiveFilters.browserName);
  const diskBlocked = target ? selected?.diskSpaceBlocked : matching.length > 0 && matching.every(resource => resource.diskSpaceBlocked === true);
  const supportsLightweight = target ? selected?.supportsLightweight === true :
    matching.some(resource => resource.supportsLightweight === true && !resource.diskSpaceBlocked);
  const wantsLightweight = currentKind === 'ios-simulator' && lightweight;
  const canSubmit = (!wantsLightweight || supportsLightweight) && allowed('sessions.create') && hasSelection && matching.length > 0 && (!target || selected) && !diskBlocked;
  const requirements = (nextKind: ResourceKind, nextFilters: Record<string, string>, nextTarget = '', useLightweight = lightweight): ResourceSelector => {
    const selector = (resources.find(resource => resource.id === nextTarget)?.selector ?? { kind: nextKind, ...Object.fromEntries(Object.entries(nextFilters).filter(([, value]) => value)) }) as ResourceSelector;
    return selector.kind === 'ios-simulator' && useLightweight ? { ...selector, iosLightweight: true } : selector;
  };
  const change = (nextKind: ResourceKind, nextFilters: Record<string, string>, nextTarget = '') => {
    const next = nextKind === 'browser' ? concreteBrowserFilters(resources, nextFilters) : nextFilters;
    if (nextKind !== currentKind) setLightweight(false);
    setKind(nextKind); setFilters(next); setTarget(nextTarget);
    flow.selectionChanged(requirements(nextKind, next, nextTarget, nextKind === currentKind && lightweight));
  };
  const fields = singleSimulator ? [] : currentKind === 'emulator' ? ['profileId', 'hostId'] : currentKind === 'browser' ? ['browserName', 'browserVersion', 'browserProfile', 'hostId'] : ['model', 'osVersion', 'deviceType', 'hostId'];
  const fieldLabels: Record<string, string> = { profileId: t('ui.359497aff53e'), browserName: t('browser.engine'), browserVersion: t('browser.version'), browserProfile: t('ui.359497aff53e'), model: t('ui.f3bdf7cce355'), osVersion: t('browser.version'), deviceType: t('ui.47ea712ddb7d'), hostId: t('ui.e77a383ee52d') };
  const pending = flow.request && ['waiting', 'assigning'].includes(flow.request.state);
  const close = () => { if (!flow.busy && !releasing) onClose(); };
  const dialogRef = useAdminDialog(true, flow.busy || releasing, close);
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <div ref={dialogRef} tabIndex={-1} className="modal device-request-modal resource-request-modal" role="dialog" aria-modal="true" aria-labelledby="resource-heading" aria-describedby={browserOnly ? undefined : 'resource-description'}>
      <div className="modal-top"><div><h2 id="resource-heading">{t(iosOnly ? 'devices.kind.iosSimulator' : browserOnly ? 'dashboard.launchBrowser' : 'resources.title')}</h2>{!browserOnly && <p id="resource-description" className="modal-description">{t(currentKind === 'browser' ? 'resources.browserNotice' : 'resources.queueNotice')}</p>}</div><button type="button" className="icon-button" aria-label={t('ui.a7a4033657e8')} disabled={flow.busy || releasing} onClick={close}><Icon name="close" size={19}/></button></div>
      <form className="device-request-form" onSubmit={event => { event.preventDefault(); if (canSubmit) void flow.submit(requirements(currentKind, effectiveFilters, target)); }}>
        <div className="device-request-body">
        {flow.loading ? <p role="status">{t('ui.f416ed081b69')}</p> : !resources.length && !flow.error ? <p role="status">{t('resources.empty')}</p> : null}
        {!flow.request && !!offered.length && <fieldset className="resource-request-fields" disabled={flow.busy}>
          <legend className="sr-only">{t('ui.0bf0fcb2ff78')}</legend>
          {!browserOnly && !iosOnly && <label className="device-request-field device-request-field-wide"><span>{t('ui.d4a6795c199f')}</span><select value={currentKind} onChange={event => change(event.target.value as ResourceKind, {})}>{kinds.map(value => <option key={value} value={value}>{resourceKindLabel(value)}</option>)}</select></label>}
          {fields.map((field, index) => {
            const preceding = Object.fromEntries(fields.slice(0, index).map(key => [key, effectiveFilters[key]]));
            const values = [...new Set(offered.filter(resource => Object.entries(preceding).every(([key, value]) => !value || resourceFieldValue(resource, key) === value)).map(resource => resourceFieldValue(resource, field)).filter((value): value is string => !!value))];
            const concrete = currentKind === 'browser' && CONCRETE_BROWSER_FIELDS.some(key => key === field);
            const value = effectiveFilters[field] || '';
            if (value && !values.includes(value)) values.unshift(value);
            return values.length > 0 && <label key={field} className="device-request-field"><span>{fieldLabels[field]}</span><select value={value} onChange={event => change(currentKind, { ...preceding, [field]: event.target.value })}>{!concrete && <option value="">{t(currentKind === 'browser' && field === 'hostId' ? 'resources.anyHost' : 'browser.all')}</option>}{values.map(value => <option key={value} value={value}>{field === 'browserName' ? browserLabel({ browserName: value }) : field === 'profileId' ? offered.find(resource => resource.profileId === value)?.name || value : value}</option>)}</select></label>;
          })}
          <label className="device-request-field device-request-field-wide"><span>{t(currentKind === 'ios-simulator' ? 'ios.runtime.title' : 'resources.target')}</span><select value={target} onChange={event => change(currentKind, effectiveFilters, event.target.value)}>{!singleSimulator && <option value="">{t(currentKind === 'browser' ? 'resources.autoTarget' : 'browser.all')}</option>}{matching.map(resource => <option key={resource.id} value={resource.id} disabled={resource.diskSpaceBlocked}>{[
            resource.name, resource.kind === 'ios-simulator' && resource.osVersion,
            runtimeStatusLabel(resource.runtimeStatus), resource.diskSpaceBlocked ? t('ios.storage.low') : DEVICE_STATE_LABEL[resource.state] || t('ui.6d8e839d9f67'),
          ].filter(Boolean).join(' · ')}</option>)}</select></label>
          {currentKind === 'ios-simulator' && <div className="device-request-field-wide simulator-profile">
            <label>
              <input type="checkbox" checked={lightweight} disabled={!supportsLightweight && !lightweight}
                aria-describedby="ios-profile-hint" onChange={event => {
                  setLightweight(event.target.checked);
                  flow.selectionChanged(requirements(currentKind, effectiveFilters, target, event.target.checked));
                }} />
              <span>{t('ios.lightweight.title')}</span>
            </label>
            <p id="ios-profile-hint">{t(supportsLightweight ? 'ios.lightweight.hint' : 'ios.lightweight.unavailable')}</p>
          </div>}
        </fieldset>}
        {!flow.request && diskBlocked && <p className="banner-error" role="status">{t('ios.storage.blocked')}</p>}
        {flow.request && <div role="status"><strong>{pending ? t('resources.waiting', { position: flow.request.position ?? '—' }) : flow.request.state === 'assigned' && !released ? t('resources.assigned') : t('resources.finished')}</strong><p>{t('resources.closeNotice')}</p></div>}
        {(flow.error || releaseError) && <p className="banner-error" role="alert">{flow.error || t('resources.failed')}</p>}
        </div>
        <div className="device-request-footer"><button type="button" className="button outline" disabled={flow.busy || releasing} onClick={close}>{t('ui.a7a4033657e8')}</button>
          {!flow.request && <button type="submit" className="button primary" disabled={flow.loading || flow.busy || !canSubmit}>{flow.busy ? t('ui.4f5ff3d9ae22') : t('ui.c9d2fdd1623c')}</button>}
          {!flow.request && !flow.loading && (!resources.length || diskBlocked) && <button type="button" className="button outline" disabled={flow.loading || flow.busy || !allowed('sessions.create')} onClick={flow.retryCatalogue}>{t('ui.5189135a6110')}</button>}
          {pending && <button type="button" className="button" disabled={flow.busy} onClick={() => void flow.cancel()}>{t('ui.7c47f7292ba4')}</button>}
          {flow.request?.state === 'assigned' && flow.request.sessionId && !released && <><button type="button" className="button primary" onClick={() => onOpen(flow.request!.sessionId!)}>{t('ui.76e6c474e686')}</button>
            {flow.cancelling && allowed('sessions.stop') && <button type="button" className="button danger" disabled={releasing} onClick={() => { setReleasing(true); setReleaseError(false); void api.releaseSession(flow.request!.sessionId!).then(() => setReleased(true)).catch(() => setReleaseError(true)).finally(() => setReleasing(false)); }}>{t('ui.73cf3a18cd74')}</button>}</>}
        </div>
      </form>
    </div>
  </div>;
}
