import http from 'node:http';
import { Readable } from 'node:stream';
import { archiveFile } from './docker-archive.mjs';
import { diagnostic } from './diagnostics.mjs';

const MIN_API_MINOR = 44;
const MAX_ERROR_RESPONSE_BYTES = 1024 * 1024;
const IMAGE_IMPORT_TIMEOUT_MS = 30 * 60_000;

function importFailure(code) {
  return Object.assign(new Error(code), { code });
}

// HTTP and streaming mechanics shared by Docker operations.
export class DockerTransport {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.apiPrefix = null;
    this.apiVersionPromise = null;
  }

  get supportsImageManifests() {
    return Number(this.apiPrefix?.match(/^\/v1\.(\d+)$/)?.[1]) >= 49;
  }

  async request(method, path, body, options) {
    this.apiVersionPromise ??= this._request('GET', '/version').then((version) => {
      const match = /^1\.(\d+)$/.exec(String(version?.ApiVersion || ''));
      if (!match || Number(match[1]) < MIN_API_MINOR) {
        throw new Error(diagnostic('docker.e4797a8dd7'));
      }
      this.apiPrefix = `/v${version.ApiVersion}`;
    });
    await this.apiVersionPromise;
    return this._request(method, this.apiPrefix + path, body, options);
  }

  // Like request() but returns the response body as a Buffer (needed for the binary exec stream).
  async requestRaw(method, path, body, options) {
    return this.request(method, path, body, { ...options, raw: true });
  }

  async _request(method, path, body, { maxBytes = 8 * 1024 * 1024, timeoutMs = 60000,
    raw = false, rawBody, contentType, onJsonEvent, signal, headers: extraHeaders = {} } = {}) {
    signal?.throwIfAborted();
    const payload = rawBody ?? (body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
    return new Promise((resolve, reject) => {
      let timer, settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
        // An early reply to /images/load must not leave the upload open or
        // report success before the entire source archive has been checked.
        if (payload instanceof Readable && !payload.readableEnded) {
          req.destroy();
          error ??= importFailure('build_archive_incomplete');
        }
        if (error) { if (payload instanceof Readable) payload.destroy(); reject(error); } else resolve(value);
      };
      const req = http.request({ socketPath: this.socketPath, path, method,
        headers: { ...extraHeaders, ...(payload ? { 'Content-Type': contentType || 'application/json', ...(Buffer.isBuffer(payload) ? { 'Content-Length': payload.length } : {}) } : {}) },
      }, res => {
        const chunks = []; let size = 0, pending = Buffer.alloc(0);
        // Build/pull streams permit large cumulative output, but HTTP error bodies
        // are buffered for Docker's message and must remain small regardless.
        const responseLimit = res.statusCode >= 400 ? Math.min(maxBytes, MAX_ERROR_RESPONSE_BYTES) : maxBytes;
        const event = line => {
          if (!line.toString('utf8').trim()) return;
          if (line.length > 256 * 1024) throw new Error(diagnostic('docker.7b2d1aae8a'));
          let value;
          try { value = JSON.parse(line.toString('utf8')); } catch { throw new Error(diagnostic('docker.fcd3467b8d')); }
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(diagnostic('docker.538c23e181'));
          if (value.error || value.errorDetail?.message) throw new Error(String(value.errorDetail?.message || value.error).slice(0, 1024));
          onJsonEvent(value);
        };
        res.on('data', chunk => {
          size += chunk.length;
          if (size > responseLimit) return req.destroy(new Error(res.statusCode >= 400
            ? diagnostic('docker.1828cbdd54', { p0: res.statusCode })
            : diagnostic('docker.73e623976a')));
          if (!onJsonEvent || res.statusCode >= 400) { chunks.push(chunk); return; }
          try {
            pending = Buffer.concat([pending, chunk]);
            let newline;
            while ((newline = pending.indexOf(10)) >= 0) { event(pending.subarray(0, newline)); pending = pending.subarray(newline + 1); }
            if (pending.length > 256 * 1024) throw new Error(diagnostic('docker.7b2d1aae8a'));
          } catch (error) { req.destroy(error); }
        });
        res.on('error', error => finish(error));
        res.on('aborted', () => finish(new Error(diagnostic('docker.20656b0e63'))));
        res.on('end', () => {
          if (onJsonEvent && res.statusCode < 400) {
            try { if (pending.length) event(pending); finish(null, null); } catch (error) { finish(error); }
            return;
          }
          if (raw && res.statusCode < 400) { finish(null, Buffer.concat(chunks)); return; }
          const text = Buffer.concat(chunks).toString('utf8'); let result = text;
          try { result = text ? JSON.parse(text) : null; } catch { /* Docker may return text. */ }
          if (res.statusCode >= 400) finish(Object.assign(new Error(result?.message || diagnostic('docker.8d7292b059', { p0: res.statusCode })), { statusCode: res.statusCode }));
          else finish(null, result);
        });
      });
      const abort = () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error(diagnostic('docker.2fae1954b6')));
      signal?.addEventListener('abort', abort, { once: true });
      req.on('error', error => finish(error));
      timer = setTimeout(() => req.destroy(new Error(diagnostic('docker.41e03f9255'))), timeoutMs);
      if (signal?.aborted) { abort(); return; }
      if (payload instanceof Readable) { payload.once('error', error => req.destroy(error)); payload.pipe(req); }
      else { if (payload) req.write(payload); req.end(); }
    });
  }

  /** Import one exported file with backpressure; multi-gigabyte image archives never enter a Buffer. */
  async importImageArchive(containerId, { signal } = {}) {
    signal?.throwIfAborted();
    // Docker can stop consuming the upload while unpacking a layer. That
    // pauses archive reads too, so both directions share one wall deadline.
    const deadline = AbortSignal.timeout(IMAGE_IMPORT_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let response, input;
    try {
      await this.request('GET', '/version', undefined, { signal: combined });
      response = await new Promise((resolve, reject) => {
        const path = `${this.apiPrefix}/containers/${encodeURIComponent(containerId)}/archive?path=/tmp/rdf-image.tar`;
        http.get({ socketPath: this.socketPath, path, signal: combined }, resolve).once('error', reject);
      });
      if (response.statusCode !== 200) throw new Error('build_archive_unavailable');
      input = Readable.from(archiveFile(response, 'rdf-image.tar'), { objectMode: false });
      await this.request('POST', '/images/load?quiet=1', undefined, {
        rawBody: input, contentType: 'application/x-tar', timeoutMs: IMAGE_IMPORT_TIMEOUT_MS,
        signal: combined, maxBytes: 4 * 1024 * 1024, onJsonEvent: () => {},
      });
      combined.throwIfAborted();
    } catch (error) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw importFailure('build_import_timeout');
      if (['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code) ||
          error.message === diagnostic('docker.20656b0e63')) throw importFailure('build_import_interrupted');
      throw error;
    } finally {
      input?.destroy();
      response?.destroy();
    }
  }
}
