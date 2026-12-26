import type WebSocket from 'ws';
import type { AgentRequests } from './agent-requests.js';
import { agentInstallError } from './apk-install-errors.js';
import { diagnostic } from './diagnostics.js';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import { StreamInputError } from './stream-input.js';

function commandError(action: string, { code, error }: Record<string, unknown>): Error {
  if (typeof code === 'string' && code.startsWith('input_')) {
    return new StreamInputError(code, String(error || diagnostic('agent.link.input_rejected')));
  }
  if (action === 'android-snapshots' && typeof code === 'string' &&
      /^snapshot_(invalid|exists|limit|missing|space|busy|unavailable|unconfirmed)$/.test(code)) {
    if (code === 'snapshot_space') return new ApiError(507, code, uiMessage('api.upload_storage_full'));
    if (code === 'snapshot_exists') return new ApiError(409, code, uiMessage('boot.duplicate'));
    return new ApiError(code === 'snapshot_unconfirmed' ? 502 : 409, code, uiMessage('avd.snapshotFailed'));
  }
  if (code === 'performance_busy') return new ApiError(409, code, uiMessage('performance.busy'));
  if (code === 'upload_storage_full' && ['file', 'app-begin', 'app-chunk', 'app-finish'].includes(action)) {
    return new ApiError(507, code, uiMessage('api.upload_storage_full', {}, 'en'));
  }
  if (code === 'device_capability_unavailable' || code === 'capability_unavailable') {
    return new ApiError(409, 'device_capability_unavailable', uiMessage('api.device_capability_unavailable', {}, 'en'));
  }
  return agentInstallError(action, code, error) ?? new Error(String(error || diagnostic('agent.link.rejected_command')));
}

export async function acceptAgentResult(requests: AgentRequests, ws: WebSocket, message: Record<string, unknown>): Promise<void> {
  const id = String(message.id || '');
  const pending = requests.get(id);
  if (!pending || pending.ws !== ws) return;
  await requests.complete(id, entry => {
    if (message.ok === true) {
      entry.resolve(message.data && typeof message.data === 'object' ? message.data as Record<string, unknown> : {});
    } else {
      entry.reject(commandError(entry.action, message));
    }
  });
}
