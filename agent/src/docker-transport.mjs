import http from 'node:http';
import { Readable } from 'node:stream';
import { archiveFile } from './docker-archive.mjs';
import { diagnostic } from './diagnostics.mjs';

const MIN_API_MINOR = 44;
const MAX_ERROR_RESPONSE_BYTES = 1024 * 1024;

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
    await this.request('GET', '/version', undefined, { signal });
    const response = await new Promise((resolve, reject) => {
      const request = http.get({ socketPath: this.socketPath, path: `${this.apiPrefix}/containers/${encodeURIComponent(containerId)}/archive?path=/tmp/rdf-image.tar` }, resolve);
      const abort = () => request.destroy(signal?.reason instanceof Error ? signal.reason : new Error('build_cancelled'));
      signal?.addEventListener('abort', abort, { once: true });
      request.setTimeout(30_000, () => request.destroy(new Error(diagnostic('docker.41e03f9255'))));
      request.once('error', reject);
      request.once('close', () => signal?.removeEventListener('abort', abort));
      if (signal?.aborted) abort();
    });
    try {
      if (response.statusCode !== 200) throw new Error('build_archive_unavailable');
      const input = Readable.from(archiveFile(response, 'rdf-image.tar'));
      await this.request('POST', '/images/load?quiet=1', undefined, { rawBody: input, contentType: 'application/x-tar', timeoutMs: 30 * 60_000, signal, maxBytes: 4 * 1024 * 1024, onJsonEvent: () => {} });
    } finally { response.destroy(); }
  }
}
