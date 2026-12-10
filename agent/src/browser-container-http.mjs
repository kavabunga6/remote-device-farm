import { setTimeout as delay } from 'node:timers/promises';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';

const failure = code => Object.assign(new Error(code), { code });

// Native fetch can discard Host overrides needed by GeckoDriver behind a published port.
export function workerFetch(url, { method, body, headers, signal }) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method, headers, signal }, response => resolve({
      status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300, redirected: false,
      headers: new Headers(response.headers), body: Readable.toWeb(response),
    }));
    request.on('error', reject);
    request.end(body);
  });
}

export function loopbackEndpoint(value) {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value) ||
      Number(value.slice(value.lastIndexOf(':') + 1)) > 65535) throw failure('browser_invalid_endpoint');
  return value;
}

// Race every transport/read against the deadline, including injected transports ignoring abort.
async function exchange(fetchImpl, url, { signal, timeoutMs, body, headers = {}, returnStatus = false }) {
  signal?.throwIfAborted();
  const abort = new AbortController();
  let rejectAbort, response, reader;
  const cancelled = new Promise((_, reject) => { rejectAbort = reject; });
  const cancel = () => { abort.abort(); rejectAbort(signal?.reason ?? failure('browser_http_timeout')); };
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, timeoutMs);
  const wait = promise => Promise.race([promise, cancelled]);
  try {
    const pending = Promise.resolve(fetchImpl(url, { method: body === undefined ? 'GET' : 'POST',
      redirect: 'error', signal: abort.signal, body,
      headers: { accept: 'application/json', ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) } }));
    pending.then(late => { if (abort.signal.aborted) late.body?.cancel().catch(() => {}); }, () => {}).catch(() => {});
    response = await wait(pending);
    if ((!response.ok && !returnStatus) || response.redirected || !response.body ||
        (returnStatus && (!Number.isInteger(response.status) || response.status < 200 || response.status > 599 ||
          (response.status >= 300 && response.status < 400))) ||
        (body !== undefined && !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) ||
        Number(response.headers.get('content-length')) > 65536) throw failure('browser_http_unavailable');
    reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await wait(reader.read());
      if (done) break;
      if ((size += value.byteLength) > 65536) throw failure('browser_http_too_large');
      chunks.push(Buffer.from(value));
    }
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    signal?.throwIfAborted();
    if (abort.signal.aborted) throw failure('browser_http_timeout');
    return returnStatus ? { status: response.status, ok: response.ok, data } : data;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    abort.abort();
    if (reader) {
      reader.cancel().catch(() => {});
      try { reader.releaseLock(); } catch { /* A cancelled injected read can remain pending. */ }
    } else response?.body?.cancel().catch(() => {});
  }
}

export function browserContainerHttp(fetchImpl = workerFetch) {
  return {
    async waitReady(endpoint, { signal, mediaEndpoint } = {}) {
      loopbackEndpoint(endpoint);
      if (mediaEndpoint !== undefined) loopbackEndpoint(mediaEndpoint);
      for (;;) {
        signal?.throwIfAborted();
        try {
          // GeckoDriver validates the internal listener's Host even through a published port.
          const status = await exchange(fetchImpl, `${endpoint}/status`, { signal, timeoutMs: 2000, headers: { Host: 'localhost:4444' } });
          if (status?.value?.ready === true) {
            const health = mediaEndpoint === undefined ? undefined : await exchange(fetchImpl, `${mediaEndpoint}/health`, { signal, timeoutMs: 2000 });
            if (mediaEndpoint === undefined || health?.status === 'ready') return { devtools: Array.isArray(health?.features) && health.features.includes('devtools') };
          }
        } catch { signal?.throwIfAborted(); }
        try { await delay(250, undefined, { signal }); }
        catch (error) { signal?.throwIfAborted(); throw error; }
      }
    },
    async desktopInput(entry, params, { signal, deadlineAt } = {}) {
      const endpoint = loopbackEndpoint(entry.mediaEndpoint);
      const now = Date.now();
      if (deadlineAt !== undefined && (!Number.isSafeInteger(deadlineAt) || deadlineAt <= now)) throw failure('browser_input_deadline');
      const expiresAt = Math.min(now + 5000, deadlineAt ?? Infinity);
      const body = JSON.stringify(params);
      if (body === undefined || Buffer.byteLength(body) > 16384) throw failure('browser_input_too_large');
      const timeoutMs = expiresAt - Date.now();
      if (timeoutMs <= 0) throw failure('browser_input_deadline');
      signal?.throwIfAborted();
      let response;
      try {
        response = await exchange(fetchImpl, `${endpoint}/input`, { signal, body, timeoutMs, returnStatus: true,
          headers: { Host: 'localhost:9000', 'X-RDF-Deadline-At': String(expiresAt) } });
      } catch {
        // A lost reply may follow an applied input. Never run another command on this worker.
        throw failure('browser_input_outcome_unknown');
      }
      // Only these exact worker replies guarantee that input never started.
      const { status, ok, data } = response;
      if (status === 408 && data?.code === 'input_expired') throw failure('browser_input_deadline');
      if ((status === 400 && data?.code === 'input_rejected') ||
          (status === 409 && data?.code === 'input_busy')) throw failure('browser_input_rejected');
      if (!ok || data?.ok !== true) throw failure('browser_input_outcome_unknown');
      return { ok: true };
    },
  };
}
