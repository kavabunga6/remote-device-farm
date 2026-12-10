import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import './resource-artifacts.test.mjs';

const entry = fileURLToPath(new URL('./src/queue-api.ts', import.meta.url));
const bundle = await build({ entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
const m = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

test('legacy queue forwards its optional idempotency key and preserves confirmed machine error codes', async () => {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ error: { code: 'no_free_slots', message: 'No free slots' } }),
      { status: 409, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    await assert.rejects(m.queueApi.join({ profileId: 'qa', launchOptions: { diskGb: 12, sdCardMb: 1024 } }, 'queue-position-1'),
      error => error.name === 'ApiError' && error.status === 409 && error.code === 'no_free_slots');
    assert.equal(calls[0].options.headers['Idempotency-Key'], 'queue-position-1');
    assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(calls[0].options.body), { profileId: 'qa', launchOptions: { diskGb: 12, sdCardMb: 1024 } });
  } finally { globalThis.fetch = previous; }
});

const NOW = Date.parse('2026-10-03T12:00:00Z');
const item = (id, minutesAgo, title = 'T', body = '') => ({ id, kind: 'session.ready', title, body, sessionId: null, createdAt: new Date(NOW - minutesAgo * 60000).toISOString() });

test('expiresIn rounds up to minutes and is empty when over', () => {
  assert.equal(m.expiresIn(new Date(NOW + 61000).toISOString(), NOW), '2 мин');
  assert.equal(m.expiresIn(new Date(NOW - 1000).toISOString(), NOW), '');
});

test('only unseen, recent notifications become toasts, oldest first', () => {
  const seen = new Set(['b']);
  const fresh = m.freshNotifications([item('a', 1), item('b', 2), item('c', 30), item('d', 3)], seen, NOW);
  assert.deepEqual(fresh.map(n => n.id), ['d', 'a']);
});

test('toast text shows the latest notification and a count of the rest', () => {
  assert.equal(m.toastText([]), '');
  assert.equal(m.toastText([item('a', 1, 'Готово', 'Pixel')]), 'Готово. Pixel');
  assert.equal(m.toastText([item('a', 2, 'Первое'), item('b', 1, 'Второе')]), 'Второе (и ещё 1)');
});

test('same-batch readiness replaces only its own assignment toast, without mutating server events', () => {
  const assigned = { ...item('assigned', 2), kind: 'queue.assigned', sessionId: 'lease-1' };
  const ready = { ...item('ready', 1), sessionId: 'lease-1' };
  const other = { ...assigned, id: 'other', sessionId: 'lease-2' };
  const released = { ...item('released', 0), kind: 'session.released', sessionId: 'lease-1' };
  const failed = { ...item('failed', 0), kind: 'session.failed', sessionId: 'lease-3' };
  const original = [assigned, other, ready, released, failed];
  const snapshot = structuredClone(original);
  assert.deepEqual(m.coalesceNotificationToasts(original).map(n => n.id), ['other', 'ready', 'released', 'failed']);
  assert.deepEqual(original, snapshot, 'all authoritative event IDs remain available for read acknowledgement');
});

test('a genuine waiting assignment still appears before readiness in a later poll', () => {
  const assigned = { ...item('assigned', 2), kind: 'queue.assigned', sessionId: 'lease-1' };
  const ready = { ...item('ready', 1), sessionId: 'lease-1' };
  assert.deepEqual(m.coalesceNotificationToasts([assigned]), [{ ...assigned, title: m.EVENT_LABELS['queue.assigned'] }]);
  assert.deepEqual(m.coalesceNotificationToasts([ready]), [ready]);
  assert.deepEqual(m.coalesceNotificationToasts([{ ...assigned, sessionId: null }, ready]).map(n => n.id), ['assigned', 'ready']);
});

test('legacy persisted assignment titles display canonically without changing history or release notices', () => {
  const legacy = { ...item('legacy', 1, 'Слот освободился', 'Chrome'), kind: 'queue.assigned', sessionId: 'lease-1' };
  const released = { ...item('released', 0, 'Сессия освобождена'), kind: 'session.released', sessionId: 'lease-2' };
  const normalized = m.coalesceNotificationToasts([legacy, released]);
  assert.deepEqual(normalized[0], { ...legacy, title: m.EVENT_LABELS['queue.assigned'] });
  assert.equal(legacy.title, 'Слот освободился', 'persisted/history objects remain untouched');
  assert.equal(normalized[1], released, 'an actual release keeps its own title, body and identity');
});
