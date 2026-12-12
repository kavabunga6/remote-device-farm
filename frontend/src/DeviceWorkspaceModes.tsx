import type { RefObject } from 'react';
import { SessionMenu } from './SessionMenu';
import { Icon } from './icons';
import { t } from './i18n';
import { WorkspaceDefaultButton } from './FloatingWorkspaceControls';
import type { useSessionWorkspaceMode } from './useSessionWorkspaceMode';

export function DeviceWorkspaceModes({ mode, deskTrigger, openDesk, standaloneViews = true }: {
  mode: ReturnType<typeof useSessionWorkspaceMode>;
  deskTrigger: RefObject<HTMLButtonElement | null>; openDesk: () => void; standaloneViews?: boolean;
}) {
  const { activeWorkspaceMode, deskActive, defaultView, changeWorkspaceMode, canSaveDefaultLayout, saveDefaultWorkspaceMode } = mode;
  const favorite = <WorkspaceDefaultButton className="workspace-default-view" selected={defaultView} disabled={!canSaveDefaultLayout} onSelect={saveDefaultWorkspaceMode} showLabel={standaloneViews} />;
  return <div className="workspace-mode-bar" role="group" aria-label={t('ui.7920d43e70db')}>
    <div className="workspace-mode-buttons">
      <button type="button" className="workspace-positioned-view" data-workspace-choice="split" aria-pressed={activeWorkspaceMode === 'split'}
        aria-label={t('ui.de5c415b1d45')} title={t('ui.de5c415b1d45')} onClick={() => changeWorkspaceMode('split')}><Icon name="grid" size={16} /><span>{t('ui.de5c415b1d45')}</span></button>
      <button ref={deskTrigger} type="button" className="workspace-positioned-view workspace-enter-desk" data-workspace-choice="desk"
        aria-pressed={deskActive} aria-label={t('session.workspace.desk')} title={t('session.workspace.desk')} onClick={openDesk}>
        <Icon name="expand" size={16} /><span>{t('session.workspace.desk')}</span>
      </button>
      {!standaloneViews ? favorite : <SessionMenu className="workspace-quick-views" label={t('session.viewOptions')}
        text={activeWorkspaceMode === 'screen' ? t('ui.c062341615dc') : activeWorkspaceMode === 'tools' ? t('ui.4e90074f740b') : undefined}>
        <button type="button" className="workspace-standalone-view" data-workspace-choice="screen" aria-pressed={activeWorkspaceMode === 'screen'}
          aria-label={t('ui.c062341615dc')} title={t('ui.c062341615dc')} onClick={() => changeWorkspaceMode('screen')}>
          <Icon name="phone" size={16} /><span>{t('ui.c062341615dc')}</span>
        </button>
        <button type="button" className="workspace-standalone-view" data-workspace-choice="tools" aria-pressed={activeWorkspaceMode === 'tools'}
          aria-label={t('ui.4e90074f740b')} title={t('ui.4e90074f740b')} onClick={() => changeWorkspaceMode('tools')}>
          <Icon name="terminal" size={16} /><span>{t('ui.4e90074f740b')}</span>
        </button>
        {favorite}
      </SessionMenu>}
    </div>
  </div>;
}
