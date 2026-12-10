export const MAX_RESPONSE_BYTES = 6 * 1024 * 1024;
export const DRIVER_ID = /^[A-Za-z0-9_-]{1,256}$/;

export class ClientError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// Some providers incorrectly send W3C failures as HTTP 200. Do not confuse
// an ordinary executeScript result such as {error: 'application error'} with one.
const errors = new Set(['unknown error', 'invalid session id', 'session not created', 'invalid argument',
  'no such element', 'no such frame', 'no such window', 'stale element reference', 'timeout', 'script timeout',
  'javascript error', 'element click intercepted', 'element not interactable', 'invalid selector',
  'unknown command', 'unsupported operation', 'unexpected alert open', 'no such alert', 'invalid element state',
  'move target out of bounds', 'no such cookie', 'unable to set cookie', 'unable to capture screen',
  'detached shadow root', 'no such shadow root', 'insecure certificate', 'invalid cookie domain']);

export function commandValue(data, { scriptResult = false } = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.hasOwn(data, 'value')) {
    throw new ClientError('Invalid W3C response');
  }
  const value = data.value;
  if (!scriptResult && value && typeof value === 'object' && errors.has(value.error) &&
      typeof value.message === 'string' && typeof value.stacktrace === 'string') {
    throw new ClientError('WebDriver command failed');
  }
  return value;
}

export function createClient(settings, running, { timeoutMs = 30_000, fetchImpl = fetch } = {}) {
  async function request(method, route, body, { deadline = Infinity, signal = running.signal, webdriver = false } = {}) {
    const remaining = Math.min(timeoutMs, deadline - Date.now());
    if (remaining <= 0) throw new ClientError('Farm request deadline exceeded');
    if (!route.startsWith('/api/') || /[?#%]/.test(route) || route.split('/').some(p => p === '..' || p === '.')) {
      throw new ClientError('Invalid farm request path');
    }
    const controller = new AbortController();
    let reader;
    const abort = () => {
      controller.abort();
      void reader?.cancel().catch(() => {});
    };
    const timer = setTimeout(abort, Math.max(1, Math.ceil(remaining)));
    signal?.addEventListener('abort', abort, { once: true });
    let response;
    try {
      signal?.throwIfAborted();
      const payload = body === undefined ? undefined : JSON.stringify(body);
      if (payload !== undefined && Buffer.byteLength(payload) > 2 * 1024 * 1024) throw new ClientError('Farm request body too large');
      response = await fetchImpl(settings.base + route, { method, redirect: 'error', signal: controller.signal,
        headers: { authorization: `Bearer ${settings.token}`, ...(webdriver ? { 'X-RDF-WebDriver-Client': 'automation' } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(payload === undefined ? {} : { body: payload }) });
      if (!response.ok) throw new ClientError(`Farm request failed (HTTP ${response.status})`, response.status);
      if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new ClientError('Farm response too large');
      const chunks = [];
      let size = 0;
      reader = response.body.getReader();
      while (true) {
        controller.signal.throwIfAborted();
        const { done, value: chunk } = await reader.read();
        if (done) break;
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw new ClientError('Farm response too large');
        chunks.push(chunk);
      }
      controller.signal.throwIfAborted();
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw new ClientError('Invalid farm JSON response'); }
    } catch (error) {
      // Never propagate a URL, token, provider body or transport exception to logs.
      if (error instanceof ClientError) throw error;
      throw new ClientError('Farm request interrupted, timed out or unavailable');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reader?.releaseLock();
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
    }
  }
  const command = async (sessionId, method, suffix, body, options) => commandValue(
    await request(method, `/api/sessions/${sessionId}/webdriver${suffix}`, body, { ...options, webdriver: true }),
    { scriptResult: /\/execute\/(sync|async)$/.test(suffix) });
  return { request, command };
}
