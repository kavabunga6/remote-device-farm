import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, i18n, load } from './browser-test-support.mjs';

const selector = { kind: 'browser', browserName: 'chromium', browserVersion: '130', browserProfile: 'managed' };
const request = { id: 'queue', state: 'waiting', resourceKind: 'browser', selector, createdAt: 'now', expiresAt: 'later', sessionId: null, sessionState: null };
async function resourceModule(handler = async () => ({ request })) {
  const calls = [], events = new EventTarget();
  const mod = await load('resource-api', {
    './generated/device-contract': { DEVICE_CAPABILITIES: ['video', 'webdriver'] }, './i18n': i18n, './api': { ApiError },
    './request-deadline': { withRequestDeadline: (fn, options) => fn(options.signal || new AbortController().signal) },
  }, { window: events, fetch: async (path, options) => { calls.push({ path, options }); const result = await handler(path, options); return { ok: (result.status || 200) < 400, status: result.status || 200, json: async () => result.body || result }; } });
  return { mod, calls, events };
}

test('strict selectors accept exactly the four existing kinds and reject provider extensions', async () => {
  const { mod } = await resourceModule();
  for (const kind of ['emulator', 'usb-android', 'browser', 'ios-simulator']) assert.equal(mod.parseSelector({ kind }).kind, kind);
  for (const value of [{ kind: 'moon' }, { ...selector, provider: 'external' }, { ...selector, profileId: 'android' },
    { ...selector, platform: 'android' }, { ...selector, deviceId: 'slot' }, { ...selector, browserVersion: 130 },
    { ...selector, capabilities: ['unknown'] }, { ...selector, browserProfile: '' }]) assert.throws(() => mod.parseSelector(value));
  assert.deepEqual(mod.parseSelector({ ...selector, hostId: 'host', deviceId: 'slot' }), { ...selector, hostId: 'host', deviceId: 'slot' });
});

test('nullable backend session metadata is accepted and provider diagnostics are stripped', async () => {
  const { mod } = await resourceModule();
  assert.equal(mod.parseRequest({ ...request, error: { secret: 'private' } }).error, undefined);
  assert.equal(mod.parseRequest(request).sessionId, null);
  assert.throws(() => mod.parseRequest({ ...request, resourceKind: 'emulator' }));
  assert.throws(() => mod.parseRequest({ ...request, sessionId: 123 }));
});

test('idempotency is stable across ordering and retries but changes with requirements', async () => {
  const { mod } = await resourceModule(), identity = mod.requestIdentity();
  const key = identity(selector);
  assert.equal(identity({ browserProfile: 'managed', browserVersion: '130', browserName: 'chromium', kind: 'browser' }), key);
  assert.notEqual(identity({ ...selector, browserVersion: '131' }), key);
  assert.notEqual(identity(selector), key);
});

test('request creation sends strict exact requirements and authenticated stable retry header', async () => {
  const h = await resourceModule(), key = h.mod.requestIdentity()(selector), signal = new AbortController().signal;
  await h.mod.resourceApi.create({ selector, label: 'QA', leaseTtlSeconds: 600 }, key, signal);
  await h.mod.resourceApi.create({ selector, label: 'QA', leaseTtlSeconds: 600 }, key, signal);
  for (const call of h.calls) {
    assert.equal(call.options.headers['Idempotency-Key'], key); assert.equal(call.options.credentials, 'include');
    assert.deepEqual(JSON.parse(call.options.body), { selector, label: 'QA', leaseTtlSeconds: 600 });
    assert.equal(call.options.signal, signal);
  }
});

test('busy inventory stays selectable, with optional instance selector preserved', async () => {
  const resource = { id: 'slot', kind: 'browser', name: 'Native', state: 'busy', hostId: 'host', selector };
  const h = await resourceModule(async () => ({ resources: [resource] }));
  assert.deepEqual(await h.mod.resourceApi.catalogue(new AbortController().signal), [resource]);
});

test('catalogue resolves every page before exposing requirements, including an empty first page', async () => {
  const resource = { id: 'slot', kind: 'browser', name: 'Chromium', state: 'busy', hostId: 'host', selector };
  const h = await resourceModule(async path => path === '/api/resources'
    ? { resources: [], nextCursor: 'page/2?', truncated: true }
    : { resources: [resource], nextCursor: null, truncated: false });
  assert.deepEqual(await h.mod.resourceApi.catalogue(new AbortController().signal), [resource]);
  assert.deepEqual(h.calls.map(call => call.path), ['/api/resources', '/api/resources?cursor=page%2F2%3F']);
});

test('incomplete or looping catalogues fail without returning a misleading partial selection', async () => {
  for (const body of [{ resources: [], truncated: true }, { resources: [], nextCursor: '' }, { resources: [], nextCursor: 42 }, { resources: [], truncated: 'true' }]) {
    const h = await resourceModule(async () => body);
    await assert.rejects(h.mod.resourceApi.catalogue(new AbortController().signal), /resources.failed/);
  }
  const h = await resourceModule(async () => ({ resources: [], nextCursor: 'same', truncated: true }));
  await assert.rejects(h.mod.resourceApi.catalogue(new AbortController().signal), /resources.failed/);
  assert.equal(h.calls.length, 2);
});

test('artifact type and date labels localize known values and never echo unsupported codes', async () => {
  let locale = 'de-DE';
  const labels = await load('artifact-label', { './i18n': { ...i18n, getLocale: () => locale } });
  for (const [kind, key] of Object.entries({ video: 'artifacts.kind.video', screenshot: 'ui.77a2f659d70e', log: 'artifacts.kind.log',
    report: 'artifacts.kind.report', trace: 'artifacts.kind.trace', har: 'artifacts.kind.har' })) assert.equal(labels.artifactKindLabel(kind), key);
  for (const kind of ['private_unknown_kind', '__proto__', 'constructor', '<script>']) assert.equal(labels.artifactKindLabel(kind), 'ui.6d8e839d9f67');
  const iso = '2026-12-01T12:00:00Z';
  for (locale of ['de-DE', 'ar', 'en-US']) {
    const date = labels.artifactDate(iso);
    assert.equal(date.label, new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)));
    assert.equal(date.iso, iso); assert.notEqual(date.label, iso);
  }
  assert.deepEqual(labels.artifactDate('private invalid timestamp'), { label: 'ui.6d8e839d9f67' });
});

for (const state of ['assigning', 'assigned']) test(`DELETE 409 ${state} is recoverable rather than an orphan`, async () => {
  const h = await resourceModule(async () => ({ status: 409, body: { request: { ...request, state, sessionId: state === 'assigned' ? 'actual-session' : null } } }));
  const result = await h.mod.resourceApi.cancel('queue', new AbortController().signal);
  assert.equal(result.state, state);
});

test('unrecoverable request failures expose a safe error and signal unauthorized', async () => {
  const h = await resourceModule(async () => ({ status: 401, body: { error: 'private host password' } }));
  let unauthorized = 0; h.events.addEventListener('rdf:unauthorized', () => unauthorized++);
  await assert.rejects(h.mod.resourceApi.get('queue', new AbortController().signal), error => error instanceof ApiError && error.message === 'resources.failed');
  assert.equal(unauthorized, 1);
});

test('artifact API uses authenticated blob download and validates session-bound metadata', async () => {
  const calls = [], blob = new Blob(['<html>report</html>']), item = { id: 'artifact/id', sessionId: 'session', kind: 'report', filename: 'report.html', contentType: 'text/html', size: 19,
    sha256: 'a'.repeat(64), state: 'ready', createdAt: '2026-12-01T12:00:00Z', expiresAt: '2026-12-02T12:00:00Z', failureCode: null, metadata: {} };
  let reply = { artifacts: [item] };
  const { artifactsApi } = await load('artifacts-api', { './api': { apiRequest: async (...args) => { calls.push(args); return args[1].responseType === 'blob' ? blob : reply; } }, './i18n': i18n });
  const signal = new AbortController().signal;
  assert.deepEqual(await artifactsApi.list('session', signal), [item]);
  assert.deepEqual(calls.at(-1), ['/sessions/session/artifacts', { method: 'GET', signal }]);
  assert.equal(await artifactsApi.download(item.id, signal), blob);
  assert.deepEqual(calls.at(-1), ['/artifacts/artifact%2Fid/download', { signal, responseType: 'blob' }]);
  await artifactsApi.delete(item.id, signal); assert.deepEqual(calls.at(-1), ['/artifacts/artifact%2Fid', { signal, method: 'DELETE' }]);
  reply = { artifactId: 'recording' };
  assert.equal(await artifactsApi.video('session', 'start', signal), 'recording');
  assert.deepEqual(calls.at(-1), ['/sessions/session/artifacts/video/start', { method: 'POST', signal }]);
  assert.equal(await artifactsApi.video('session', 'stop', signal), 'recording');
  assert.deepEqual(calls.at(-1), ['/sessions/session/artifacts/video/stop', { method: 'POST', signal }]);
  reply = { artifactId: null };
  assert.equal(await artifactsApi.video('session', 'stop', signal), null);
  await assert.rejects(artifactsApi.video('session', 'start', signal), /artifacts.error/);
  for (reply of [{}, { artifactId: 42 }, { artifactId: '' }, { artifactId: ' ' }, { artifact: item }]) {
    await assert.rejects(artifactsApi.video('session', 'start', signal), /artifacts.error/);
    await assert.rejects(artifactsApi.video('session', 'stop', signal), /artifacts.error/);
  }
  reply = { artifacts: [{ ...item, sessionId: 'someone-else' }] };
  await assert.rejects(artifactsApi.list('session', signal), /artifacts.error/);
  reply = { artifacts: [{ ...item, size: -1 }] }; await assert.rejects(artifactsApi.list('session', signal));
  reply = { artifacts: [{ ...item, state: 'fake' }] }; await assert.rejects(artifactsApi.list('session', signal));
  for (const changes of [{ filename: undefined, name: 'old.html' }, { size: null }, { failureCode: undefined, error: 'legacy failure' },
    { failureCode: 'private https://internal/path' }, { failureCode: 'x'.repeat(65) }, { metadata: null }, { metadata: [] }, { sha256: undefined }]) {
    reply = { artifacts: [{ ...item, ...changes }] };
    await assert.rejects(artifactsApi.list('session', signal), /artifacts.error/);
  }
  reply = { artifacts: [{ ...item, kind: 'video', state: 'pending', size: 0, sha256: null }] };
  assert.deepEqual(await artifactsApi.list('session', signal), reply.artifacts);
  reply = { artifacts: [{ ...item, state: 'failed', failureCode: 'video_source_timeout', metadata: { notes: 'private notes' } }] };
  assert.deepEqual(await artifactsApi.list('session', signal), reply.artifacts);
});
