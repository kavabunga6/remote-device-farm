import { lazy, Suspense, useState, type ComponentProps } from 'react';
import type { SessionArtifactsPanel } from './SessionArtifactsPanel';
import { can } from './permissions';
import { t } from './i18n';
import { FeatureBoundary } from './FeatureBoundary';

const Panel = lazy(() => import('./SessionArtifactsPanel').then(module => ({ default: module.SessionArtifactsPanel })));

export function SessionArtifacts(props: ComponentProps<typeof SessionArtifactsPanel>) {
  const [opened, setOpened] = useState(false);
  if (!can(props.user, 'sessions.view') || props.access === 'view' || props.access === 'control'
    || props.ownerId !== props.user.id && !can(props.user, 'sessions.manageAll')) return null;
  return <details className="session-artifacts-disclosure" onToggle={event => { if (event.currentTarget.open) setOpened(true); }}>
    <summary>{t('artifacts.title')}</summary>
    {opened && <FeatureBoundary><Suspense fallback={<p role="status">{t('ui.f416ed081b69')}</p>}><Panel {...props} /></Suspense></FeatureBoundary>}
  </details>;
}
