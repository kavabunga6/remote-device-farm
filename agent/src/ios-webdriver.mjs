import { validateWebDriverCommand, fail, keys, object, safeCapabilities } from './webdriver-command-policy.mjs';

// The provider supplies the port from its operator-owned slot. Never follow Appium redirects.
export async function iosWorkerRequest({ port, method, path, body, signal }) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^\/[A-Za-z0-9_./-]+$/.test(path) ||
      path.includes('//') || path.includes('..') || path.split('/').includes('.')) throw fail();
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, signal, redirect: 'error',
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const reader = response.body?.getReader();
  if (!reader) throw fail();
  try {
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw fail();
    const buffers = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 6 * 1024 * 1024) throw fail();
      buffers.push(value);
    }
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers)));
    if (!object(data) || !Object.hasOwn(data, 'value')) throw fail();
    return { status: response.status, body: data };
  } finally { await reader.cancel().catch(() => {}); }
}

function safariCapabilities(body) {
  if (!object(body) || Object.keys(body).some(k => k !== 'capabilities') || !object(body.capabilities)) throw fail();
  const { alwaysMatch = {}, firstMatch = [{}], ...unexpected } = body.capabilities;
  if (Object.keys(unexpected).length || !object(alwaysMatch) || !Array.isArray(firstMatch) || !firstMatch.length || firstMatch.length > 16) throw fail();
  const accepted = { browserName: 'safari', platformName: 'ios', 'appium:automationName': 'xcuitest', pageLoadStrategy: 'normal' };
  for (const alternative of firstMatch) {
    if (!object(alternative) || Object.keys(alternative).some(k => Object.hasOwn(alwaysMatch, k))) throw fail();
    const merged = { ...alwaysMatch, ...alternative };
    if (typeof merged.browserName !== 'string' || merged.browserName.toLowerCase() !== 'safari') throw fail();
    for (const [k,v] of Object.entries(merged)) {
      if (!Object.hasOwn(accepted, k) || typeof v !== 'string' || v.toLowerCase() !== accepted[k]) throw fail();
    }
  }
  return { capabilities: { alwaysMatch: { browserName: 'Safari' }, firstMatch: [{}] } };
}

export async function iosWebDriver(entry, params, context) {
  const remaining = context.deadlineAt - Date.now();
  if (!Number.isSafeInteger(remaining) || remaining < 1) throw fail();
  const signal = AbortSignal.any([context.requestSignal, AbortSignal.timeout(Math.min(remaining, 300000))]);
  // Validate protocol envelope and W3C bodies using the same policy as the browser node.
  // The public WebDriver gateway serves Selenium. Interactive iOS sessions have their own protocol.
  if (params.client === 'manual') throw fail();
  const cmd = validateWebDriverCommand(params, safariCapabilities, (method, route, body) =>
    route === '/orientation' && (method === 'GET' || (method === 'POST' && keys(body, ['orientation']) &&
      ['PORTRAIT', 'LANDSCAPE'].includes(body.orientation))));
  if (cmd.status) return { status: 200, body: { value: { ready: !entry.driverClient && !entry.sessionAttempted && !entry.driverFailed,
    farmController: entry.driverClient ?? null, ...(entry.driverClient === cmd.client && entry.backendSession && !entry.driverEnded && !entry.driverFailed
      ? { farmSessionId: entry.backendSession } : {}), message: 'Safari' } } };
  if (entry.driverFailed || entry.driverEnded || (cmd.create ? entry.driverClient : !entry.driverClient || cmd.client !== entry.driverClient)) throw fail();
  if (!cmd.create && cmd.backendId !== entry.backendSession) throw fail();
  if (cmd.create) entry.driverClient = cmd.client;
  let dispatched = false;
  const exchange = async (method, path, body) => {
    const result = await context.request({ method, path, body, signal });
    signal.throwIfAborted();
    if (result.status === 200) return result;
    const error = result.body?.value?.error;
    const known = ['no such element','stale element reference','invalid session id','invalid selector','timeout','session not created','no such window','javascript error'];
    return { status: result.status, body: { value: { error: known.includes(error) ? error : 'unknown error', message: 'WebDriver command failed', stacktrace: '' } } };
  };
  try {
    const field = cmd.method === 'POST' && /^(.*\/element\/[^/]+)\/value$/.exec(cmd.path)?.[1];
    if (field) {
      for (const [suffix, expected] of [['/name','input'], ['/property/type','file']]) {
        const probe = await exchange('GET', field + suffix);
        if (probe.status !== 200) return probe;
        if (typeof probe.body.value !== 'string' || !probe.body.value || probe.body.value.length > 128) throw fail();
        if (probe.body.value.toLowerCase() !== expected) break;
        if (expected === 'file') return { status: 400, body: { value: { error: 'invalid argument', message: 'File uploads are unavailable', stacktrace: '' } } };
      }
    }
    dispatched = true;
    const result = await exchange(cmd.method, cmd.path, cmd.body);
    if (result.status !== 200) {
      if (cmd.create) entry.driverFailed = true;
      return result;
    }
    if (cmd.create) {
      const capabilities = safeCapabilities(result.body.value.capabilities);
      if (capabilities.platformName?.toLowerCase() !== 'ios' || capabilities.browserName?.toLowerCase() !== 'safari') throw fail();
      return { status: 200, body: { value: { sessionId: entry.backendSession, capabilities } } };
    }
    if (cmd.end) entry.driverEnded = true;
    return { status: 200, body: { value: result.body.value } };
  } catch (error) {
    if (cmd.create || (dispatched && cmd.method !== 'GET')) entry.driverFailed = true;
    throw error;
  }
}
