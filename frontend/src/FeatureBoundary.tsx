import { Component, type ReactNode } from 'react';
import { t } from './i18n';
import { LoadingDialog } from './LoadingDialog';

export class FeatureBoundary extends Component<{
  children: ReactNode; onClose?: () => void; title?: string;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const error = <div className="banner-error" role="alert">
      <span>{t('ui.8f9c4884b8f9')}</span>
      {/* React.lazy caches rejected imports; recovery requires a new document. */}
      <button type="button" onClick={() => window.location.reload()}>{t('ui.9449575c0465')}</button>
    </div>;
    return this.props.onClose
      ? <LoadingDialog onClose={this.props.onClose} title={this.props.title ?? t('ui.8f9c4884b8f9')}>{error}</LoadingDialog>
      : error;
  }
}
