import type { Request, Response } from 'express';
import type { IncomingMessage, Server } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, statfs } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import path from 'node:path';
import multer from 'multer';
import { ApiError, safeUploadName } from './http-common.js';
import { DEFAULT_APP_STORE } from './app-store.js';
import { uiMessage } from './messages.js';
import { sendSessionFile, transferGuard, TRANSFER_CHUNK_BYTES } from './session-transfer.js';
import type { ServerContext } from './server-context.js';

const deadlines = new WeakMap<IncomingMessage, NodeJS.Timeout>();

// Preserve a fixed body deadline for other requests. Only accepted file data
// refreshes the deadline on this route, not headers or extra multipart fields.
export function configureBodyDeadline(server: Server, timeoutMs = 120_000) {
  server.requestTimeout = 0;
  server.prependListener('request', (req: IncomingMessage) => {
    const timer = setTimeout(() => { if (!req.complete) req.destroy(); }, timeoutMs).unref();
    deadlines.set(req, timer);
    const clear = () => { clearTimeout(timer); deadlines.delete(req); };
    req.once('close', clear);
    req.once('end', clear);
  });
}

const full = () => new ApiError(507, 'upload_storage_full', uiMessage('api.upload_storage_full', {}, 'en'));
const invalid = () => new ApiError(400, 'invalid_upload', uiMessage('ui.edffcd138f70', {}, 'en'));

async function available(dir: string) {
  const info = await statfs(dir, { bigint: true });
  return info.bavail * info.bsize;
}

// Files are private to the API process. On restart remove only its orphaned
// temporary files, never application library entries.
async function prepareDirectory(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of await readdir(dir)) {
    if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.part$/.test(name)) {
      await rm(path.join(dir, name), { force: true });
    }
  }
}

export function sessionUpload(context: ServerContext, freeBytes = available) {
  const { config, activity, hub, ownedSession } = context;
  const dir = path.join((config.apps ?? DEFAULT_APP_STORE).dir, '_session-uploads');
  const maxBytes = config.apps?.maxFileBytes ?? DEFAULT_APP_STORE.maxFileBytes;
  const tooLarge = () => new ApiError(413, 'app_too_large', uiMessage('ui.7ca24428a99c', { p0: Math.floor(maxBytes / 1048576) }, 'en'));
  let prepared: Promise<void> | undefined;
  const hosts = new Set<string>();
  const pending = new Map<string, bigint>();

  async function check(host: string, needed: number) {
    let free = await freeBytes(dir);
    for (const [other, remaining] of pending) if (other !== host) free -= remaining;
    if (BigInt(needed) > free) throw full();
    pending.set(host, BigInt(needed));
    return free;
  }

  return async (req: Request, res: Response) => {
    const session = await ownedSession(req.params.id!, context.current(res), true);
    if (session.state !== 'running') throw new ApiError(409, 'session_not_ready', uiMessage('ui.63075d9eaf25', {}, 'en'));
    const { hostId, id } = session;
    if (hosts.size >= 2 || hosts.has(hostId)) throw new ApiError(429, 'upload_busy', uiMessage('ui.d081883cd46f', {}, 'en'));
    const raw = req.get('x-rdf-file-size');
    const declared = raw === undefined ? undefined : Number(raw);
    if (raw !== undefined && (!/^\d+$/.test(raw) || !Number.isSafeInteger(declared) || !declared)) throw invalid();
    if (declared !== undefined && declared > maxBytes) throw tooLarge();
    const file = path.join(dir, randomUUID() + '.part');
    const abort = new AbortController();
    const cancel = () => abort.abort();
    const progress = () => activity.touch(id);
    const revalidate = transferGuard(context, req, res, session);
    let writing: Promise<void> | undefined;
    let size = 0;
    const hash = createHash('sha256');
    let checked = 0;
    async function measure(chunk: Buffer) {
      const next = size + chunk.length;
      if (!Number.isSafeInteger(next) || (declared !== undefined && next > declared)) throw invalid();
      if (next > maxBytes) throw tooLarge();
      if (next > checked) {
        const left = declared === undefined ? chunk.length : declared - size;
        const free = await check(hostId, left);
        checked = size + Math.min(Number(free), TRANSFER_CHUNK_BYTES);
      }
      deadlines.get(req)?.refresh();
      progress();
      hash.update(chunk);
      size = next;
      pending.set(hostId, BigInt((declared ?? size) - size));
    }
    const receive = multer({
      storage: {
        _handleFile(_req, part, done) {
          const meter = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              measure(chunk).then(() => callback(null, chunk), error => callback(error));
            },
          });
          const output = createWriteStream(file, { flags: 'wx', mode: 0o600 });
          writing = pipeline(part.stream, meter, output, { signal: abort.signal });
          writing.then(() => done(null, { path: file, size }), error => done(error));
        },
        // The entire request, including multipart parse errors, owns a single file.
        _removeFile(_req, _part, done) { done(null); },
      },
      limits: { fileSize: maxBytes + 1, files: 1, fields: 4, parts: 5, fieldNameSize: 100, fieldSize: 4096, fieldArrayIndexLimit: 0 },
    }).single('file');

    hosts.add(hostId);
    req.once('aborted', cancel);
    res.once('close', cancel);
    try {
      prepared ??= prepareDirectory(dir).catch(error => { prepared = undefined; throw error; });
      await prepared;
      if (declared !== undefined) await check(hostId, declared);
      if (res.destroyed || req.aborted) return;
      await new Promise<void>((resolve, reject) => {
        receive(req, res, error => error ? reject(error) : resolve());
      });
      if (!req.file || !size) throw new ApiError(400, 'file_required', uiMessage('ui.b9f25ab3c2fe', {}, 'en'));
      if (declared !== undefined && size !== declared) throw invalid();
      const rawName = req.file.originalname;
      const decoded = Buffer.from(rawName, 'latin1').toString('utf8');
      const name = safeUploadName(decoded.includes('�') ? rawName : decoded);
      const install = req.body?.install == null ? /\.(apk|apks)$/i.test(name) : req.body.install === 'true';
      const result = await sendSessionFile(hub, session, {
        name, file, size, install, sha256: hash.digest('hex'), signal: abort.signal, progress, revalidate,
      });
      if (!res.destroyed) res.json({ ok: true, result });
    } catch (error) {
      if (abort.signal.aborted || res.destroyed) return;
      if (['ENOSPC', 'EFBIG', 'EDQUOT'].includes(String((error as NodeJS.ErrnoException)?.code))) throw full();
      if (error instanceof multer.MulterError) throw error.code === 'LIMIT_FILE_SIZE' ? tooLarge() : invalid();
      throw error;
    } finally {
      req.off('aborted', cancel);
      res.off('close', cancel);
      abort.abort();
      await writing?.catch(() => undefined);
      pending.delete(hostId);
      hosts.delete(hostId);
      if (writing) await rm(file, { force: true });
    }
  };
}
