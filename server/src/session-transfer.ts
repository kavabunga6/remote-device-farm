import { open } from 'node:fs/promises';
import type { Request, Response } from 'express';
import { revalidateRequestAuth, type ServerContext } from './server-context.js';
import type { AgentHub } from './agent.js';
import { ApiError, type Session } from './http-common.js';
import { uiMessage } from './messages.js';
import { diagnostic } from './diagnostics.js';

export const TRANSFER_CHUNK_BYTES = 4 * 1024 * 1024;
type Upload = {
  file: string; name: string; size: number; sha256: string; install: boolean;
  signal?: AbortSignal;
  progress?: () => void;
  revalidate: () => Promise<void>;
};

export function transferGuard(context: ServerContext, req: Request, res: Response, session: Session) {
  return async () => {
    const auth = await revalidateRequestAuth(context, req, res);
    const current = await context.ownedSession(session.id, auth, true);
    if (current.hostId !== session.hostId || current.state !== 'running') {
      throw new ApiError(409, 'session_not_ready', uiMessage('ui.63075d9eaf25', {}, 'en'));
    }
  };
}

function upgradeRequired() {
  return new ApiError(409, 'upload_agent_upgrade_required', uiMessage('api.upload_agent_upgrade_required', {}, 'en'));
}

// Library installs and session uploads wait for a write acknowledgement per chunk.
export async function sendSessionFile(hub: AgentHub, session: Session, upload: Upload): Promise<Record<string, unknown>> {
  const { hostId, id } = session;
  const { size, name, file, install, sha256, signal } = upload;
  const apk = /\.apk$/i.test(name);
  if (!Number.isSafeInteger(size) || size <= 0) throw new ApiError(400, 'invalid_upload', uiMessage('ui.edffcd138f70', {}, 'en'));
  const handle = await open(file, 'r');
  let transferId: string | undefined;
  try {
    signal?.throwIfAborted();
    if (size > TRANSFER_CHUNK_BYTES || (install && !apk)) {
      await upload.revalidate();
      signal?.throwIfAborted();
      // Wait for the ID even on cancellation so we can abort this transfer only.
      const begun = await hub.command(hostId, id, 'app-begin', { name, size, sha256, install }, 30_000);
      if (typeof begun.transferId !== 'string' || !begun.transferId) throw upgradeRequired();
      transferId = begun.transferId;
      // Previous agents always install, even if the request says not to.
      if (begun.install !== install && !(install && begun.install === undefined)) throw upgradeRequired();
    }
    const buffer = Buffer.alloc(Math.min(size, TRANSFER_CHUNK_BYTES));
    for (let index = 0, offset = 0; offset < size; index++) {
      signal?.throwIfAborted();
      const length = Math.min(buffer.length, size - offset);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
        if (!bytesRead) throw new Error(diagnostic('app-routes.b64783de50'));
        filled += bytesRead;
      }
      const contentBase64 = buffer.subarray(0, length).toString('base64');
      if (!transferId) {
        await upload.revalidate();
        signal?.throwIfAborted();
        return await hub.command(hostId, id, 'file', { name, contentBase64, install }, 180_000, undefined, signal);
      }
      const ack = await hub.command(hostId, id, 'app-chunk', { transferId, index, contentBase64 }, 60_000, undefined, signal);
      offset += length;
      if (ack.received !== undefined && ack.received !== offset) throw new Error(diagnostic('app-routes.b64783de50'));
      upload.progress?.();
    }
    await upload.revalidate();
    signal?.throwIfAborted();
    const timeout = Math.min(2_147_483_647, 420_000 + Math.ceil(size / 1_048_576) * 1000);
    return await hub.command(hostId, id, 'app-finish', { transferId }, timeout, undefined, signal);
  } catch (error) {
    if (transferId) await hub.command(hostId, id, 'app-abort', { transferId }, 10_000).catch(() => undefined);
    if (!install && error instanceof Error && error.message === uiMessage('apps.invalidSet', {}, 'en')) throw upgradeRequired();
    throw error;
  } finally { await handle.close(); }
}
