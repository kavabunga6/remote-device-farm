import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeWebDriverCreate } from '../src/webdriver-client-metadata.js';
import { parseWebDriverCapabilities } from '../src/webdriver-capabilities.js';
import { ApiError } from '../src/http-common.js';
import { command } from '../../agent/src/browser-webdriver-policy.mjs';
import { memberId, resourceFixture } from './support/resource-fixture.js';

const hint = 'https://metadata.example.invalid/api/sessions/another-lease/webdriver';
const create = (extra: Record<string, unknown> = {}) => ({ capabilities: { alwaysMatch: { browserName: 'chrome', ...extra }, firstMatch: [{}] } });
const rejected = (run: () => unknown) => assert.throws(run, (error: unknown) => error instanceof ApiError && error.status === 400 && error.code === 'invalid_webdriver_capabilities');

test('known transport metadata is bounded, non-mutating and idempotent in either W3C alternative location', () => {
  for (const url of [hint, 'http://localhost:4444/wd/hub', 'https://[::1]:8443/', 'HTTPS://farm.example.invalid/wd/hub']) {
    for (const firstMatch of [false, true]) {
      const body = firstMatch ? { capabilities: { alwaysMatch: { browserName: 'chrome' }, firstMatch: [{ 'se:remoteUrl': url }] } } : create({ 'se:remoteUrl': url });
      const before = structuredClone(body);
      Object.freeze(body.capabilities.alwaysMatch); Object.freeze(body.capabilities.firstMatch[0]);
      Object.freeze(body.capabilities.firstMatch); Object.freeze(body.capabilities); Object.freeze(body);
      const result = normalizeWebDriverCreate(body);
      assert.deepEqual(body, before);
      assert.ok(!JSON.stringify(result).includes('se:remoteUrl'));
      assert.strictEqual(normalizeWebDriverCreate(result), result);
      assert.equal(parseWebDriverCapabilities(body)[0].selector.browserName, 'chrome');
    }
  }
  const untouched = create({ acceptInsecureCerts: false }); assert.strictEqual(normalizeWebDriverCreate(untouched), untouched);
});

test('invalid metadata and original duplicate/shape failures cannot be erased by normalization', () => {
  for (const value of [undefined, null, false, 1, [], {}, '', 'file:///tmp/driver', 'javascript:alert(1)', '//farm.invalid',
    'https://user:password@farm.invalid/', 'https://@farm.invalid/', 'https://farm.invalid/?token=secret',
    'https://farm.invalid/?', 'https://farm.invalid/#', 'https://farm.invalid/#fragment', 'https://farm.invalid:70000/',
    'https://farm.invalid:0/', 'https://farm.invalid/\r\nheader', ' https://farm.invalid/', 'https://farm.invalid/\u0000',
    'https://farm.invalid/\u0085', 'https://farm.invalid/%0a', 'https:\\farm.invalid/', 'https://farm.invalid/' + 'a'.repeat(2048)]) {
    rejected(() => normalizeWebDriverCreate(create({ 'se:remoteUrl': value })));
  }
  for (const body of [null, [], {}, { capabilities: null }, { capabilities: [] }, { capabilities: {}, extra: true },
    { capabilities: { alwaysMatch: [] } }, { capabilities: { firstMatch: [] } }, { capabilities: { firstMatch: [null] } },
    { capabilities: { firstMatch: Array(33).fill({}) } }, { capabilities: { legacy: {} } },
    { capabilities: { alwaysMatch: { 'se:remoteUrl': hint }, firstMatch: [{ 'se:remoteUrl': hint }] } },
    { capabilities: { alwaysMatch: { 'se:remoteUrl': hint, browserName: 'chrome' }, firstMatch: [{ browserName: 'chrome' }] } }]) {
    rejected(() => normalizeWebDriverCreate(body));
  }
});

test('normalization preserves unknown capabilities and every existing agent launch restriction', () => {
  for (const extra of [{ 'moon:options': {} }, { 'unknown:metadata': hint }, { proxy: {} },
    { 'goog:chromeOptions': { binary: '/not-allowed' } }, { 'goog:chromeOptions': { args: ['--no-sandbox'] } },
    { 'goog:chromeOptions': { extensions: ['not-allowed'] } }]) {
    const result = normalizeWebDriverCreate(create({ 'se:remoteUrl': hint, ...extra }));
    assert.throws(() => command({ method: 'POST', path: '/session', client: 'automation', body: result }, { browserName: 'chromium' }),
      (error: any) => error.code === 'browser_webdriver_rejected');
  }
});

test('standard aliases and explicit rentals strip metadata without retargeting another lease', async () => {
  const f = await resourceFixture(); f.automate();
  try {
    for (const prefix of ['', '/wd/hub']) {
      const created = await f.request('POST', prefix + '/session', create({ 'se:remoteUrl': hint }));
      assert.equal(created.status, 200); const driver = (await created.json() as any).value.sessionId;
      const binding = (await f.pool.query('SELECT session_id,owner_user_id FROM webdriver_bindings WHERE driver_id=$1', [driver])).rows[0];
      const sent = f.calls.findLast(c => c.action === 'webdriver' && c.params.path === '/session')!;
      assert.equal(sent.session, binding.session_id); assert.equal(binding.owner_user_id, memberId);
      assert.ok(!JSON.stringify(sent.params).includes('se:remoteUrl')); assert.ok(!JSON.stringify(sent.params).includes(hint));
      const quit = await f.request('DELETE', prefix + '/session/' + driver); assert.equal(quit.status, 200); await quit.arrayBuffer();
    }
    const allocations: string[] = [];
    for (const browserName of ['chrome', 'firefox']) {
      const requested = await f.request('POST', '/api/resource-requests', { selector: { kind: 'browser', browserName } });
      assert.equal(requested.status, 201); const id = (await requested.json() as any).request.id; allocations.push(id);
      await f.wait(async () => (await f.pool.query("SELECT id FROM sessions WHERE id=$1 AND state='running'", [id])).rowCount === 1);
    }
    const [selected, other] = allocations;
    const metadata = f.url + '/api/sessions/' + other + '/webdriver';
    const explicit = await f.request('POST', '/api/sessions/' + selected + '/webdriver/session', {
      capabilities: { alwaysMatch: { browserName: 'chrome' }, firstMatch: [{ 'se:remoteUrl': metadata }] } });
    assert.equal(explicit.status, 200); const driver = (await explicit.json() as any).value.sessionId;
    const sent = f.calls.findLast(c => c.action === 'webdriver' && c.params.path === '/session')!;
    assert.equal(sent.session, selected); assert.ok(!JSON.stringify(sent.params).includes(metadata));
    assert.ok(!f.calls.some(c => c.action === 'webdriver' && c.session === other));
    const before = f.calls.length;
    for (const route of ['/session', '/wd/hub/session', '/api/sessions/' + selected + '/webdriver/session']) {
      for (const body of [create({ 'se:remoteUrl': 'https://metadata.invalid/?secret=not-forwarded' }),
        { capabilities: { alwaysMatch: { browserName: 'chrome', 'se:remoteUrl': hint }, firstMatch: [{ 'se:remoteUrl': hint }] } }]) {
        const response = await f.request('POST', route, body);
        assert.equal(response.status, 400); assert.doesNotMatch(await response.text(), /not-forwarded|metadata.invalid/);
      }
    }
    assert.equal(f.calls.length, before);
    const quit = await f.request('DELETE', '/api/sessions/' + selected + '/webdriver/session/' + driver); assert.equal(quit.status, 200); await quit.arrayBuffer();
    assert.equal((await f.pool.query('SELECT id FROM sessions')).rowCount, 2, 'explicit driver quit does not release either rental');
    for (const id of allocations) { const released = await f.request('DELETE', '/api/sessions/' + id); assert.ok(released.ok); await released.arrayBuffer(); }
    await f.wait(async () => (await f.pool.query('SELECT id FROM sessions')).rowCount === 0);
  } finally { await f.close(); }
});
