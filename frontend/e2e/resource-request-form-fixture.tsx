import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AccessProvider } from '../src/permissions';
import { ResourceRequestModal } from '../src/ResourceRequestModal';

/** Exercise the generic resource form independently of the Browser-only parameter form. */
export function mountResourceRequestForm() {
  const host = document.createElement('div'); document.querySelector('.app-shell')!.append(host);
  const root = createRoot(host);
  const close = () => { root.unmount(); host.remove(); };
  root.render(<StrictMode><AccessProvider user={{ id: 'browser-owner', username: 'browser-owner', role: 'user',
    permissions: ['sessions.view', 'sessions.create', 'sessions.stop', 'sessions.control', 'sessions.files', 'sessions.console'] }}>
    <ResourceRequestModal onClose={close} onOpen={id => { close(); location.hash = '/session/' + id; }}/>
  </AccessProvider></StrictMode>);
}
