import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { command, fail, identifier, object, safeCapabilities } from './browser-webdriver-policy.mjs';

const REQUEST_LIMIT = 2 * 1024 * 1024;
const RESPONSE_LIMIT = 6 * 1024 * 1024;
const errors = new Set(['invalid argument', 'invalid session id', 'no such element', 'no such frame', 'no such window',
  'no such shadow root', 'detached shadow root', 'stale element reference', 'element click intercepted',
  'element not interactable', 'invalid element state', 'invalid selector', 'javascript error', 'script timeout',
  'timeout', 'unexpected alert open', 'no such alert', 'unable to set cookie', 'invalid cookie domain',
  'no such cookie', 'move target out of bounds', 'session not created', 'unknown command', 'unknown error', 'unsupported operation']);

// Native fetch can discard Host overrides. HTTP preserves the fixed worker authority
// while connecting to the validated published loopback port and never follows redirects.
function workerFetch(url, { method, body, headers, signal }) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method, headers, signal }, response => resolve({
      status: response.statusCode, redirected: false,
      headers: new Headers(response.headers), body: Readable.toWeb(response),
    }));
    request.on('error', reject);
    request.end(body);
  });
}

// Only JSON data may cross the boundary, including with an injected transport/caller.
function json(value, limit) {
  const seen = new Set();
  function visit(item, depth) {
    if (depth > 64) throw fail();
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item !== 'object' || seen.has(item) ||
        (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item)))) throw fail();
    seen.add(item);
    if (Object.hasOwn(item, 'toJSON') || Object.getOwnPropertySymbols(item).length) throw fail();
    for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(item))) {
      if (!Object.hasOwn(descriptor, 'value')) throw fail();
      if (descriptor.enumerable) visit(descriptor.value, depth + 1);
    }
    seen.delete(item);
  }
  visit(value, 0);
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > limit) throw fail();
  return encoded;
}

/** Returns request(endpoint, {method,path,body?,client?}, {signal,sessionId,resourceId,browserName?,browserVersion?,deadlineAt?}).
 * The signal is the lease lifetime, not an individual HTTP caller's cancellation signal.
 * deadlineAt is an optional broker-issued Unix-ms command deadline, never lease identity.
 * Browser identity must come from the operator-configured worker, never client parameters.
 * Workers/network egress remain an operator-enforced trusted-lab boundary.
 */
export function createBrowserWebDriverGateway({ fetchImpl = workerFetch, timeoutMs = 150000 } = {}) {
  if (typeof fetchImpl !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 180000) throw fail();
  const leases = new Map();
  const busy = new Set();
  const validBrowser = (browserName, browserVersion) => ['chromium', 'chrome', 'firefox', 'edge'].includes(browserName) &&
    (browserVersion === undefined || (typeof browserVersion === 'string' && /^[\x21-\x7e]{1,100}$/.test(browserVersion) && !/[*?]/.test(browserVersion)));
  async function request(endpoint, params, { signal, sessionId, resourceId, browserName = 'chromium', browserVersion, deadlineAt } = {}) {
    const startedAt = Date.now();
    if (deadlineAt !== undefined && (!Number.isSafeInteger(deadlineAt) || deadlineAt <= startedAt)) throw fail();
    const expiresAt = Math.min(startedAt + timeoutMs, deadlineAt ?? Infinity);
    const checkTime = () => { if (signal.aborted || Date.now() >= expiresAt) throw fail(); };
    if (typeof endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(endpoint) || Number(endpoint.split(':').at(-1)) > 65535 ||
        !identifier(sessionId) || !identifier(resourceId) || !(signal instanceof AbortSignal) || signal.aborted || !validBrowser(browserName, browserVersion)) throw fail();
    // Snapshot before validation so getters, mutation and toJSON cannot change an approved command.
    let input;
    try { input = JSON.parse(json(params, REQUEST_LIMIT)); } catch { throw fail(); }
    const cmd = command(input, { browserName, browserVersion, timeoutMs: Math.max(0, expiresAt - Date.now() - 1) });
    const payload = cmd.body === undefined ? undefined : json(cmd.body, REQUEST_LIMIT);
    checkTime();
    let lease = leases.get(resourceId);
    if (lease && (lease.signal !== signal || lease.sessionId !== sessionId || lease.endpoint !== endpoint ||
        lease.browserName !== browserName || lease.browserVersion !== browserVersion)) throw fail();
    if (busy.has(resourceId)) throw fail();
    if (!lease) {
      if ([...leases.values()].some(item => item.endpoint === endpoint || item.sessionId === sessionId)) throw fail();
      checkTime();
      lease = { endpoint, signal, sessionId, browserName, browserVersion, client: null, attempted: false, backendId: null,
        manualClosed: false, retiredBackendId: null, ended: false, poisoned: false, debuggerPort: null, manualAbort: null };
      const release = () => {
        lease.manualAbort?.abort();
        if (leases.get(resourceId) === lease) leases.delete(resourceId);
        signal.removeEventListener('abort', release);
      };
      signal.addEventListener('abort', release, { once: true });
      leases.set(resourceId, lease);
    }
    if (!cmd.status) {
      checkTime();
      if (lease.poisoned || lease.ended) throw fail();
      if (cmd.create) {
        const recovery = lease.manualClosed && lease.client === 'manual' && cmd.client === 'manual' &&
          lease.backendId === null && identifier(lease.retiredBackendId);
        if (lease.attempted && !recovery) throw fail();
        // Reserve ownership synchronously, even when creation fails or its outcome is unknown.
        lease.manualClosed = false;
        lease.attempted = true;
        lease.client = cmd.client;
      } else if (lease.client !== cmd.client || !lease.backendId || lease.backendId !== cmd.backendId) throw fail();
    }
    busy.add(resourceId);
    const abort = new AbortController();
    let rejectAbort;
    const cancelled = new Promise((_, reject) => { rejectAbort = reject; });
    const cancel = () => { abort.abort(); rejectAbort(fail()); };
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, Math.max(0, expiresAt - Date.now()));
    const wait = promise => Promise.race([promise, cancelled]);
    async function exchange(method, path, body) {
      let response, reader;
      try {
        checkTime();
        if (abort.signal.aborted) throw fail();
        const pending = Promise.resolve(fetchImpl(endpoint + path, {
          method, body, redirect: 'error', signal: abort.signal,
          // geckodriver validates the worker's internal port, not Docker's published port.
          headers: { Host: 'localhost:4444', accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        }));
        // A late injected transport response must not retain its body or mutate a replacement lease.
        pending.then(late => { if (abort.signal.aborted) late.body?.cancel().catch(() => {}); }, () => {}).catch(() => {});
        response = await wait(pending);
        if (response.redirected || response.status < 200 || (response.status >= 300 && response.status < 400) || response.status > 599 ||
            !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') ||
            Number(response.headers.get('content-length')) > RESPONSE_LIMIT || !response.body) throw fail();
        reader = response.body.getReader();
        const chunks = [];
        let size = 0;
        for (;;) {
          const { done, value } = await wait(reader.read());
          if (done) break;
          size += value.byteLength;
          if (size > RESPONSE_LIMIT) throw fail();
          chunks.push(Buffer.from(value));
        }
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        checkTime();
        if (signal.aborted || abort.signal.aborted || leases.get(resourceId) !== lease || !object(data) || !Object.hasOwn(data, 'value')) throw fail();
        if (response.status >= 400) {
          const error = errors.has(data.value?.error) ? data.value.error : 'unknown error';
          return { status: response.status, body: { value: { error, message: 'WebDriver command failed', stacktrace: '' } } };
        }
        if (response.status !== 200) throw fail();
        return { status: 200, body: { value: data.value } };
      } finally {
        if (reader) {
          reader.cancel().catch(() => {});
          try { reader.releaseLock(); } catch { /* An injected stream may still hold a cancelled read. */ }
        } else response?.body?.cancel().catch(() => {});
      }
    }
    try {
      const keysPath = cmd.method === 'POST' && /^(.*\/element\/[^/]+)\/value$/.exec(cmd.path)?.[1];
      if (keysPath) {
        // Defense in depth only: page JS can race a type change between this probe and send keys.
        const tag = await exchange('GET', keysPath + '/name');
        if (tag.status !== 200) return tag;
        if (typeof tag.body.value !== 'string' || !tag.body.value || tag.body.value.length > 128) throw fail();
        if (tag.body.value.toLowerCase() === 'input') {
          const type = await exchange('GET', keysPath + '/property/type');
          if (type.status !== 200) return type;
          if (typeof type.body.value !== 'string' || !type.body.value || type.body.value.length > 128) throw fail();
          if (type.body.value.toLowerCase() === 'file') return { status: 400,
            body: { value: { error: 'invalid argument', message: 'WebDriver command failed', stacktrace: '' } } };
        }
      }
      const result = await exchange(cmd.method, cmd.path, payload);
      checkTime();
      if (result.status !== 200) return result;
      const data = result.body;
      if (cmd.status) {
        if (!object(data.value) || typeof data.value.ready !== 'boolean') throw fail();
        if (cmd.client === 'manual' && lease.client === 'manual' && lease.backendId && !lease.poisoned && !lease.ended) {
          const backendId = lease.backendId;
          const window = await exchange('GET', '/session/' + backendId + '/window');
          checkTime();
          if (leases.get(resourceId) !== lease || lease.backendId !== backendId) throw fail();
          // A completed, exact W3C terminal response is the only recovery proof.
          if (window.status === 404 && window.body.value?.error === 'invalid session id') {
            lease.manualAbort?.abort();
            lease.debuggerPort = null;
            lease.retiredBackendId = backendId;
            lease.backendId = null;
            lease.manualClosed = true;
          }
        }
        const recoverable = cmd.client === 'manual' && lease.client === 'manual' && lease.manualClosed && !lease.poisoned && !lease.ended;
        return { status: 200, body: { value: {
          ready: data.value.ready && (!lease.attempted || recoverable),
          message: 'Browser WebDriver', farmController: lease.client,
          ...(recoverable ? { farmBrowserClosed: true } : {}),
          ...(lease.client === cmd.client && lease.backendId && !lease.ended ? { farmSessionId: lease.backendId } : {}),
        } } };
      }
      if (cmd.create) {
        if (!object(data.value) || !identifier(data.value.sessionId) || data.value.sessionId === lease.retiredBackendId) throw fail();
        const capabilities = safeCapabilities(data.value.capabilities);
        if (browserVersion !== undefined && capabilities.browserVersion !== browserVersion) throw fail();
        const address = data.value.capabilities?.['goog:chromeOptions']?.debuggerAddress;
        const port = typeof address === 'string' && /^(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/.exec(address)?.[1];
        lease.debuggerPort = port && Number(port) <= 65535 && ![4444, 9000].includes(Number(port)) ? Number(port) : null;
        lease.manualAbort = new AbortController();
        lease.backendId = data.value.sessionId;
        return { status: 200, body: { value: { sessionId: lease.backendId, capabilities } } };
      }
      if (cmd.end) {
        if (data.value !== null) throw fail();
        lease.manualAbort?.abort();
        lease.ended = true;
        lease.backendId = null;
      }
      return { status: 200, body: { value: data.value } };
    } catch {
      if (!cmd.status) { lease.poisoned = true; lease.manualAbort?.abort(); }
      throw fail();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      abort.abort();
      busy.delete(resourceId);
    }
  }
  // This is a synchronous authorization check, not a lock. The runtime must serialize
  // the entire OS input operation with gateway commands for this resource.
  request.authorizeManual = ({ signal, sessionId, resourceId, driverId, browserName = 'chromium', browserVersion } = {}) => {
    const lease = leases.get(resourceId);
    if (!(signal instanceof AbortSignal) || signal.aborted || !identifier(resourceId) || !identifier(sessionId) ||
        !identifier(driverId) || !validBrowser(browserName, browserVersion) || !lease || lease.signal !== signal ||
        lease.sessionId !== sessionId || lease.browserName !== browserName || lease.browserVersion !== browserVersion ||
        lease.backendId !== driverId || lease.client !== 'manual' || lease.manualClosed || lease.ended || lease.poisoned || busy.has(resourceId)) throw fail();
    return true;
  };
  // Private agent-only binding; never serialized as WebDriver capabilities. CDP
  // events may arrive during a manual command, so this check does not acquire busy.
  request.devtoolsBinding = ({ signal, sessionId, resourceId, driverId, browserName = 'chromium', browserVersion } = {}) => {
    const lease = leases.get(resourceId);
    if (!(signal instanceof AbortSignal) || signal.aborted || !identifier(driverId) || !identifier(sessionId) || !identifier(resourceId) ||
        !['chromium', 'chrome'].includes(browserName) || !lease || lease.signal !== signal || lease.sessionId !== sessionId ||
        lease.browserName !== browserName || lease.browserVersion !== browserVersion || lease.client !== 'manual' ||
        lease.backendId !== driverId || lease.manualClosed || lease.ended || lease.poisoned || !lease.debuggerPort ||
        !lease.manualAbort || lease.manualAbort.signal.aborted) throw fail();
    return Object.freeze({ driverId, port: lease.debuggerPort, signal: lease.manualAbort.signal });
  };
  return request;
}
