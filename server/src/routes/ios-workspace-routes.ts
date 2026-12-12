import { IOS_BINARY, IOS_CHUNK_BYTES, IOS_READ_AHEAD } from '../../../agent/src/ios-video-relay.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Express, Request, Response } from 'express';
import { ApiError, route, sessionCommandDeadline } from '../http-common.js';
import { revalidateRequestAuth, type ServerContext } from '../server-context.js';
import { registerAccessResource } from '../access-connections.js';
import { runLeaseCommand } from '../lease-command-lifetime.js';
import { uiMessage } from '../messages.js';

const files = ['sessions.view', 'sessions.control', 'sessions.files'];
const maxArchive = 256 * 1024 * 1024;
const invalid = () => new ApiError(400, 'invalid_input', uiMessage('error.invalid'));
const unavailable = () => new ApiError(409, 'capability_unavailable', uiMessage('api.device_capability_unavailable'));

export function registerIosWorkspaceRoutes(app: Express, context: ServerContext) {
  const { requireAuth, hub } = context;
  const uploads = new Set<string>();
  async function owned(req: Request, res: Response, capability: 'install' | 'video' | 'ui' | 'crash-reports', permissions: string[]) {
    const session = await context.ownedSession(req.params.id!, await revalidateRequestAuth(context, req, res, permissions), true);
    if (session.deviceKind !== 'ios-simulator' || session.state !== 'running' || !session.capabilities?.includes(capability)) throw unavailable();
    sessionCommandDeadline(session, 1);
    return session;
  }
  app.get('/api/sessions/:id/ios/apps', requireAuth, route(async (req, res) => {
    const session = await owned(req, res, 'install', files);
    const result = await hub.command(session.hostId, session.id, 'ios-app-list', {}, 5000);
    await owned(req, res, 'install', files);
    res.set('Cache-Control', 'no-store').json({ bundleIds: result.bundleIds });
  }));
  app.post('/api/sessions/:id/ios/apps/launch', requireAuth, route(async (req, res) => {
    const session = await owned(req, res, 'install', files);
    const id = req.body?.bundleId;
    if (typeof id !== 'string' || id.length > 255 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(id)) throw invalid();
    const { deadlineAt, timeoutMs } = sessionCommandDeadline(session, 30000);
    context.activity.touch(session.id);
    await runLeaseCommand(context, req, res, session, files, deadlineAt, signal =>
      hub.command(session.hostId, session.id, 'ios-app-launch', { bundleId: id }, timeoutMs, undefined, signal, deadlineAt));
    await owned(req, res, 'install', files);
    res.json({ bundleId: id });
  }));
  const inspectPermissions = ['sessions.view', 'sessions.control', 'sessions.console'];
  const crashPermissions = ['sessions.view', 'sessions.console', 'sessions.files'];
  const incidentPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const reading = new Set<string>();
  async function diagnostics(req: Request, res: Response, inspector: boolean) {
    const cap = inspector ? 'ui' : 'crash-reports';
    const permissions = inspector ? inspectPermissions : crashPermissions;
    const session = await owned(req, res, cap, permissions);
    const incident = req.params.incident;
    if (incident !== undefined && !incidentPattern.test(incident)) throw invalid();
    const key = session.id + '/' + cap;
    if (reading.has(key)) throw new ApiError(429, 'diagnostics_busy', uiMessage('api.provider_unavailable'));
    reading.add(key);
    try {
      const { timeoutMs, deadlineAt } = sessionCommandDeadline(session, 20000);
      const result = await hub.command(session.hostId, session.id, inspector ? 'ios-inspect' : 'ios-crashes',
        incident ? { incident } : {}, timeoutMs, undefined, undefined, deadlineAt);
      const current = await owned(req, res, cap, permissions);
      if (current.hostId !== session.hostId || current.containerId !== session.containerId || current.deviceId !== session.deviceId) throw unavailable();
      res.set('Cache-Control', 'no-store').json(result);
    } finally { reading.delete(key); }
  }
  app.get('/api/sessions/:id/ios/inspector', requireAuth, route((req, res) => diagnostics(req, res, true)));
  app.get('/api/sessions/:id/ios/crashes', requireAuth, route((req, res) => diagnostics(req, res, false)));
  app.get('/api/sessions/:id/ios/crashes/:incident', requireAuth, route((req, res) => diagnostics(req, res, false)));
  async function upload(req: Request, res: Response, symbols: boolean) {
    const capability = symbols ? 'crash-reports' : 'install';
    const permissions = symbols ? [...crashPermissions, 'sessions.control'] : files;
    const session = await owned(req, res, capability, permissions);
    const incident = req.params.incident;
    if (symbols && (!incident || !incidentPattern.test(incident))) throw invalid();
    if (!req.is('application/zip')) throw invalid();
    const tooLarge = () => new ApiError(413, 'file_too_large', uiMessage('error.tooLarge'));
    if (Number(req.headers['content-length'] || 0) > maxArchive) throw tooLarge();
    if (uploads.size >= 4 || uploads.has(session.id)) throw new ApiError(429, 'upload_busy', uiMessage('api.provider_unavailable'));
    const { deadlineAt } = sessionCommandDeadline(session, 180000);
    const id = randomUUID();
    uploads.add(session.id);
    context.activity.touch(session.id);
    try {
      const result = await runLeaseCommand(context, req, res, session, permissions, deadlineAt, async signal => {
        const send = (action: string, params: Record<string, unknown>, ms: number) =>
          hub.command(session.hostId, session.id, action, { id, ...params }, ms, undefined, signal, deadlineAt);
        await send('ios-app-begin', symbols ? { incident } : {}, 5000);
        let size = 0, filled = 0;
        const buffer = Buffer.allocUnsafe(512 * 1024);
        const flush = async () => {
          if (!filled) return;
          await send('ios-app-chunk', { offset: size, data: buffer.subarray(0, filled).toString('base64') }, 15000);
          size += filled; filled = 0;
        };
        const interrupt = () => { if (!req.complete) req.destroy(); };
        signal.addEventListener('abort', interrupt, { once: true });
        try {
          for await (const part of req) {
            signal.throwIfAborted();
            const bytes = Buffer.from(part);
            if (size + filled + bytes.length > maxArchive) throw tooLarge();
            let offset = 0;
            while (offset < bytes.length) {
              const length = Math.min(buffer.length - filled, bytes.length - offset);
              bytes.copy(buffer, filled, offset, offset + length);
              filled += length; offset += length;
              if (filled === buffer.length) await flush();
            }
          }
          await flush();
          if (!size) throw invalid();
          return await send('ios-app-install', { size }, 120000);
        } catch (error) {
          await hub.command(session.hostId, session.id, 'ios-app-abort', { id }, 5000).catch(() => {});
          throw error;
        } finally { signal.removeEventListener('abort', interrupt); }
      });
      await owned(req, res, capability, permissions);
      res.set('Cache-Control', 'no-store').status(symbols ? 200 : 201).json(symbols ? result : { bundleId: result.bundleId });
    } finally { uploads.delete(session.id); }
  }
  app.post('/api/sessions/:id/ios/apps', requireAuth, route((req, res) => upload(req, res, false)));
  app.post('/api/sessions/:id/ios/crashes/:incident/symbolicate', requireAuth, route((req, res) => upload(req, res, true)));
  app.get('/api/sessions/:id/ios/media', requireAuth, route(async (req, res) => {
    const permissions = ['sessions.view'];
    const session = await owned(req, res, 'video', permissions);
    if (res.destroyed) return;
    const lifetime = new AbortController();
    const close = () => lifetime.abort();
    res.once('close', close);
    const unregister = registerAccessResource(context.current(res).user.id, () => { close(); res.destroy(); });
    let reader: string | undefined;
    try {
      const nativeFrames = req.query.format === 'h264';
      // Keep the bounded open acknowledgement even on a viewer disconnect.
      // Without the reader ID the agent holds the abandoned slot until timeout.
      const start = await hub.command(session.hostId, session.id, 'ios-media-open', nativeFrames
        ? { format: 'h264', transport: IOS_BINARY } : {}, 10000);
      if (typeof start.reader !== 'string' || !/^[0-9a-f-]{36}$/.test(start.reader)) throw unavailable();
      reader = start.reader;
      if (lifetime.signal.aborted) return;
      if (nativeFrames && start.format !== 'h264') { res.sendStatus(406); return; }
      const binary = nativeFrames && start.transport === IOS_BINARY;
      const readParams = binary ? { reader, transport: IOS_BINARY } : { reader };
      const readChunk = () => {
        const reply = hub.command(session.hostId, session.id, 'ios-media-read', readParams, 20000, undefined, lifetime.signal);
        // A later read can fail while an earlier one is still being written.
        void reply.catch(() => {});
        return reply;
      };
      // Keep a few reads at the agent so a new frame can travel immediately.
      // Readers on older agents accept a single outstanding request.
      const readAhead = binary && start.readAhead === IOS_READ_AHEAD ? IOS_READ_AHEAD
        : nativeFrames && start.readAhead === 3 ? 3 : 1;
      const chunks = Array.from({ length: readAhead }, readChunk);
      let recheck = 0;
      while (!lifetime.signal.aborted) {
        const { data } = await chunks.shift()!;
        const bytes = binary ? data : typeof data === 'string' && data.length <= 1_400_000 ? Buffer.from(data, 'base64') : null;
        if (!Buffer.isBuffer(bytes) || !bytes.length || (binary && bytes.length > IOS_CHUNK_BYTES)) throw unavailable();
        if (Date.now() >= recheck) {
          const fresh = await owned(req, res, 'video', permissions);
          if (fresh.hostId !== session.hostId || fresh.deviceId !== session.deviceId) throw unavailable();
          recheck = sessionCommandDeadline(fresh, 1000).deadlineAt;
        }
        lifetime.signal.throwIfAborted();
        if (!res.headersSent) res.set({ 'Content-Type': nativeFrames ? 'application/vnd.rdf.h264' : 'video/mp4', 'Cache-Control': 'private, no-store', 'X-Accel-Buffering': 'no', 'Accept-Ranges': 'none' });
        if (!res.write(bytes)) await once(res, 'drain', { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15000)]) });
        if (!lifetime.signal.aborted) chunks.push(readChunk());
      }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) throw error;
      res.destroy();
    } finally {
      unregister(); res.off('close', close); close();
      if (reader) await hub.command(session.hostId, session.id, 'ios-media-close', { reader }, 3000).catch(() => {});
    }
  }));
}
