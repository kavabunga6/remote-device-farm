import type { Express, RequestHandler } from 'express';
import multer from 'multer';
import type { ServerContext } from '../server-context.js';
import type { SessionArtifacts, VideoStartAttempt } from '../session-artifacts.js';
import { revalidateRequestAuth } from '../server-context.js';
import { ApiError, isUuid, route } from '../http-common.js';
import { sessionCommandDeadline } from '../http-common.js';
import { assertPermission, hasPermission } from '../permissions.js';
import { artifactDeclaration, artifactJson } from '../artifact-model.js';
import { uiMessage } from '../messages.js';

export function registerArtifactRoutes(app: Express, context: ServerContext, service: SessionArtifacts) {
  const { requireAuth, current, pool } = context;
  const store = service.store;
  const authorize = (files = true): RequestHandler => (req, res, next) => {
    try {
      if (Object.keys(req.query).length) throw new ApiError(400, 'artifact_query_denied', uiMessage('error.invalid'));
      assertPermission(current(res).user, 'sessions.view');
      if (files) assertPermission(current(res).user, 'sessions.files');
      next();
    } catch (error) { next(error); }
  };
  async function owner(sessionId: string, res: Parameters<typeof current>[0]) {
    if (!isUuid(sessionId)) throw new ApiError(404, 'not_found', uiMessage('error.notFound'));
    const result = await pool.query(`SELECT owner_user_id FROM rental_history WHERE session_id=$1
      UNION ALL SELECT owner_user_id FROM sessions WHERE id=$1`, [sessionId]);
    const user = current(res).user;
    if (!result.rows.length || result.rows.some(row => row.owner_user_id !== user.id && !hasPermission(user, 'sessions.manageAll')))
      throw new ApiError(404, 'not_found', uiMessage('error.notFound'));
    return result.rows[0].owner_user_id as string;
  }
  async function artifact(id: string, res: Parameters<typeof current>[0]) {
    if (!isUuid(id)) throw new ApiError(404, 'not_found', uiMessage('error.notFound'));
    const user = current(res).user;
    const result = await pool.query(`SELECT * FROM session_artifacts WHERE id=$1 AND NOT deleting AND expires_at>now()
      AND (owner_user_id=$2 OR $3)`, [id, user.id, hasPermission(user, 'sessions.manageAll')]);
    const row = result.rows[0];
    if (!row) throw new ApiError(404, 'not_found', uiMessage('error.notFound'));
    await owner(row.session_id, res);
    return row;
  }
  app.get('/api/sessions/:id/artifacts', requireAuth, authorize(false), route(async (req, res) => {
    const ownerId = await owner(req.params.id!, res);
    const result = await pool.query(`SELECT * FROM session_artifacts WHERE session_id=$1 AND NOT deleting
      AND expires_at>now() ORDER BY created_at DESC LIMIT 200`, [req.params.id]);
    res.locals.auth = await revalidateRequestAuth(context, req, res, ['sessions.view']);
    const freshOwner = await owner(req.params.id!, res);
    if (freshOwner !== ownerId || result.rows.some(row => row.owner_user_id !== freshOwner))
      throw new ApiError(404, 'not_found', uiMessage('error.notFound'));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ artifacts: result.rows.map(artifactJson) });
  }));
  app.get('/api/artifacts/:id/download', requireAuth, authorize(), route(async (req, res) => {
    const row = await artifact(req.params.id!, res);
    if (row.state !== 'ready') throw new ApiError(409, 'artifact_not_ready', uiMessage('api.provider_unavailable'));
    const file = await store.files.read(row.id);
    try {
      res.locals.auth = await revalidateRequestAuth(context, req, res, ['sessions.view', 'sessions.files']);
      await artifact(row.id, res);
      const stat = await file.stat();
      if (stat.size !== Number(row.size_bytes)) throw new Error('artifact_size_mismatch');
      res.setHeader('Content-Type', row.content_type);
      res.setHeader('Content-Length', stat.size);
      res.setHeader('Content-Disposition', `attachment; filename="${artifactDeclaration(row.kind, row.content_type, row.filename).filename}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      await new Promise<void>((resolve, reject) => {
        const stream = file.createReadStream({ autoClose: false });
        const close = () => { stream.destroy(); resolve(); };
        res.once('close', close);
        stream.once('error', error => { res.off('close', close); res.destroy(); reject(error); });
        stream.once('end', () => { res.off('close', close); resolve(); });
        stream.pipe(res);
      });
    } finally { await file.close(); }
  }));
  app.delete('/api/artifacts/:id', requireAuth, authorize(), route(async (req, res) => {
    const row = await artifact(req.params.id!, res);
    if (row.state === 'pending') throw new ApiError(409, 'artifact_pending', uiMessage('error.invalid'));
    await store.remove(row.id); res.status(204).end();
  }));
  // Disk storage streams through the store; memoryStorage is deliberately not used.
  const upload = multer({ limits: { fileSize: store.config.maxBytes, files: 1, fields: 3, fieldSize: 256, parts: 4 }, storage: {
    _handleFile(req, file, callback) {
      let declaration: ReturnType<typeof artifactDeclaration>;
      try { declaration = artifactDeclaration(req.body.kind, file.mimetype, file.originalname); }
      catch (error) { callback(error as Error); return; }
      let truncated = false;
      file.stream.on('error', () => {});
      file.stream.once('limit', () => { truncated = true; });
      const res = req.res!;
      void owner(req.params.id!, res).then(ownerId => store.put(req.params.id!, ownerId, declaration,
        (async function* () { for await (const chunk of file.stream) yield chunk;
          if (truncated) throw new ApiError(413, 'artifact_too_large', uiMessage('error.tooLarge')); })()))
        .then(id => callback(null, { filename: id }), error => callback(error));
    },
    _removeFile(_req, file, callback) { void store.remove(file.filename).then(() => callback(null), callback); },
  } }).single('file');
  app.post('/api/sessions/:id/artifacts', requireAuth, authorize(), route(async (req, res) => {
    await owner(req.params.id!, res);
    try { await new Promise<void>((resolve, reject) => upload(req, res, error => error ? reject(error) : resolve())); }
    catch (error) {
      if (error instanceof multer.MulterError) throw new ApiError(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400,
        error.code, uiMessage(error.code === 'LIMIT_FILE_SIZE' ? 'error.tooLarge' : 'error.invalid'));
      throw error;
    }
    if (!req.file) throw new ApiError(400, 'artifact_file_required', uiMessage('error.invalid'));
    try { res.locals.auth = await revalidateRequestAuth(context, req, res, ['sessions.view', 'sessions.files']); }
    catch (error) { await store.remove(req.file.filename); throw error; }
    const row = await artifact(req.file.filename, res);
    res.status(201).json({ artifact: artifactJson(row) });
  }));
  const video = (action: 'start' | 'stop') => route(async (req, res) => {
    assertPermission(current(res).user, 'sessions.control');
    const session = await context.ownedSession(req.params.id!, current(res), true);
    if (!['browser', 'ios-simulator'].includes(session.deviceKind) || session.state !== 'running' || !session.capabilities?.includes('video'))
      throw new ApiError(409, 'artifact_video_unavailable', uiMessage('api.device_capability_unavailable'));
    sessionCommandDeadline(session, 10_000);
    const verifyIos = session.deviceKind === 'ios-simulator' ? async () => {
      const auth = await revalidateRequestAuth(context, req, res, ['sessions.view', 'sessions.files', 'sessions.control']);
      const active = await context.ownedSession(session.id, auth, true);
      if (active.state !== 'running' || active.hostId !== session.hostId || active.deviceId !== session.deviceId ||
          active.deviceKind !== session.deviceKind || !active.capabilities?.includes('video')) throw new Error('Lease ended');
      sessionCommandDeadline(active, 1);
    } : undefined;
    const attempt: VideoStartAttempt = { started: false };
    const cancel = () => { if (!res.writableFinished) attempt.cancel?.(); };
    res.once('close', cancel);
    let id: string | null = null;
    try {
      id = action === 'start' ? await service.startVideo(session.id, session.hostId, session.ownerId, attempt, verifyIos) : await service.stopVideo(session.id);
      res.locals.auth = await revalidateRequestAuth(context, req, res, ['sessions.view', 'sessions.files', 'sessions.control']);
      const active = await context.ownedSession(session.id, current(res), true);
      if (active.ownerId !== session.ownerId || active.hostId !== session.hostId || active.deviceKind !== session.deviceKind ||
          active.deviceId !== session.deviceId || active.containerId !== session.containerId || active.profileId !== session.profileId ||
          active.state !== 'running' || !active.capabilities?.includes('video'))
        throw new ApiError(409, 'session_inactive', uiMessage('ui.9fa6e8e66b25'));
      sessionCommandDeadline(active, 10_000);
      if (req.aborted || res.destroyed) throw new ApiError(409, 'artifact_request_cancelled', uiMessage('error.invalid'));
      attempt.activate?.();
      res.status(action === 'start' ? 202 : 200).json({ artifactId: id });
    } catch (error) {
      if (attempt.started && id) await service.stopVideo(session.id, id, true).catch(() => {});
      throw error;
    } finally { res.off('close', cancel); }
  });
  app.post('/api/sessions/:id/artifacts/video/start', requireAuth, authorize(), video('start'));
  app.post('/api/sessions/:id/artifacts/video/stop', requireAuth, authorize(), video('stop'));
}
