import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { resourceFixture, memberId } from './support/resource-fixture.js';
import { createContractValidator } from './support/openapi-contract.mjs';
import { uiMessage } from '../src/messages.js';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const validate = createContractValidator();
test('resource catalog and lifecycle use strict contracts, owner isolation and competing selector positions', async () => {
  const f = await resourceFixture();
  const call = async (method: string, path: string, body?: unknown, auth = f.cookie, headers = {}) => {
    const response = await f.request(method, path, body, auth, headers);
    const data = await response.json() as any;
    assert.deepEqual(validate({ method, url: path, status: response.status, body: data,
      ...(response.ok && body ? { requestBody: body } : {}) }), [], JSON.stringify(data));
    return { status: response.status, data };
  };
  try {
    const catalog = await call('GET', '/api/resources');
    assert.equal(catalog.status, 200);
    assert.ok(catalog.data.resources.some((r: any) => r.kind === 'browser' && r.state === 'free'));
    assert.ok(catalog.data.resources.some((r: any) => r.kind === 'usb-android' && r.state === 'quarantined'));
    assert.doesNotMatch(JSON.stringify(catalog.data), /owner|cleanup|address|provider_status|contract-admin/);
    for (const selector of [{ kind: 'browser', mystery: true }, { kind: 'browser', profileId: 'contract-profile' },
      { kind: 'browser', platform: 'android' }, { kind: 'browser', deviceId: 'chrome' }, { kind: 'emulator', browserName: 'chrome' },
      { kind: 'browser', capabilities: ['webdriver', 'webdriver'] }, { kind: 'browser', capabilities: ['imaginary'] }])
      assert.equal((await call('POST', '/api/resource-requests', { selector })).status, 400);
    assert.equal((await call('POST', '/api/resource-requests', { selector: { kind: 'browser' }, connectionUrl: 'http://elsewhere' })).status, 400);
    const selectors = [{ kind: 'emulator', profileId: 'contract-profile' }, { kind: 'browser', browserName: 'firefox' }, { kind: 'browser', browserName: 'chrome' }];
    const ids = [];
    for (const selector of selectors) {
      const result = await call('POST', '/api/resource-requests', { selector });
      assert.equal(result.status, 201); assert.equal(result.data.request.position, 1); ids.push(result.data.request.id);
    }
    const list = await call('GET', '/api/resource-requests');
    assert.ok(list.data.requests.every((r: any) => r.position === 1));
    const other = await call('POST', '/api/resource-requests', { selector: { kind: 'browser', browserName: 'chrome' } }, f.admin);
    assert.equal(other.data.request.position, 2);
    assert.equal((await call('GET', '/api/resource-requests/' + ids[0], undefined, f.admin)).status, 404);
    assert.equal((await call('DELETE', '/api/resource-requests/' + ids[0], undefined, f.admin)).status, 404);
    assert.equal((await call('DELETE', '/api/resource-requests/' + ids[0])).data.request.state, 'cancelled');
    await f.dispatch();
    await f.wait(async () => !(await f.pool.query("SELECT id FROM sessions WHERE state='starting'")).rowCount);
    assert.equal((await call('GET', '/api/resource-requests/' + ids[2])).data.request.sessionId, ids[2]);
    assert.equal((await call('DELETE', '/api/resource-requests/' + ids[2])).status, 409);
    assert.equal((await call('GET', '/api/resource-requests', undefined, f.admin)).data.requests.length, 1);
    const waitingId = other.data.request.id;
    await f.pool.query("UPDATE queue_entries SET expires_at=now()-interval '1 second' WHERE id=$1", [waitingId]);
    await f.dispatch();
    assert.equal((await call('GET', '/api/resource-requests/' + waitingId, undefined, f.admin)).data.request.state, 'expired');
  } finally { await f.close(); }
});

test('shared admission preserves legacy fingerprints, idempotency, queue limit and current permission checks', async () => {
  const f = await resourceFixture();
  try {
    const input = { profileId: 'contract-profile', label: 'legacy' };
    const response = await f.request('POST', '/api/queue', input, f.cookie, { 'Idempotency-Key': 'existing-wire-format' });
    assert.equal(response.status, 201); const entry = await response.json() as any;
    const expected = createHash('sha256').update(JSON.stringify({ profileId: 'contract-profile', hostId: null, label: 'legacy', gpuMode: 'default', adbKeyId: 'default', leaseTtlSeconds: null })).digest('hex');
    assert.equal((await f.pool.query('SELECT request_fingerprint FROM queue_entries WHERE id=$1', [entry.id])).rows[0].request_fingerprint, expected);
    const retry = await f.request('POST', '/api/queue', input, f.cookie, { 'Idempotency-Key': 'existing-wire-format' });
    assert.equal(retry.status, 200); assert.equal((await retry.json() as any).id, entry.id);
    for (let i = 0; i < 2; i++) {
      const result = await f.request('POST', '/api/resource-requests', { selector: { kind: 'browser' } });
      assert.equal(result.status, 201); await result.arrayBuffer();
    }
    const full = await f.request('POST', '/api/resource-requests', { selector: { kind: 'browser' } });
    assert.equal(full.status, 409); assert.equal((await full.json() as any).error.code, 'queue_full');
    await f.pool.query("UPDATE queue_entries SET state='cancelled' WHERE user_id=$1", [memberId]);
    await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.create') WHERE builtin='user'");
    for (const [path, body] of [['/api/queue', input], ['/api/resource-requests', { selector: { kind: 'browser' } }]] as const) {
      const denied = await f.request('POST', path, body); assert.equal(denied.status, 403); await denied.arrayBuffer();
    }
  } finally { await f.close(); }
});

test('resource user-facing errors stay on shared message keys, including invalid pagination', async () => {
  for (const path of ['resource-selector.ts', 'resource-catalog.ts', 'resource-requests.ts', 'resource-allocation.ts', 'routes/resource-routes.ts']) {
    const text = readFileSync(new URL('../src/' + path, import.meta.url), 'utf8');
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    assert.doesNotMatch(text, /rawApiError/);
    const visit = (node: ts.Node) => {
      if (ts.isNewExpression(node) && node.expression.getText(source) === 'ApiError') {
        const message = node.arguments?.[2];
        assert.ok(message && ts.isCallExpression(message) && message.expression.getText(source) === 'uiMessage', path + ': raw error prose');
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const f = await resourceFixture();
  try {
    for (const cursor of ['not-json', Buffer.from('{}').toString('base64url')]) {
      const response = await f.request('GET', '/api/resources?cursor=' + cursor);
      const data = await response.json() as any;
      assert.equal(response.status, 400);
      assert.equal(data.error.code, 'invalid_resource_cursor');
      assert.equal(data.error.message, uiMessage('error.invalid'));
    }
    const invalid = await f.request('POST', '/api/resource-requests', { selector: { kind: 'browser', unknown: true } });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json() as any).error.message, uiMessage('error.invalid'));
    const exhausted = Buffer.from(JSON.stringify({ scan: 'unused-at-the-guard', page: 10_000 })).toString('base64url');
    const limited = await f.request('GET', '/api/resources?cursor=' + exhausted);
    assert.equal(limited.status, 503);
    assert.equal((await limited.json() as any).error.code, 'resource_catalog_limit');
  } finally { await f.close(); }
});

test('HTTP resource pagination obeys OpenAPI, preserves stable resource IDs and reaches every profile', async () => {
  const f = await resourceFixture();
  try {
    await f.pool.query(`INSERT INTO profiles(id,name,android_version,image,cpu,memory_mb,disk_gb)
      SELECT 'paged-'||lpad(n::text,4,'0'),'Paged','11','example.invalid/emulator:11',1,1024,8 FROM generate_series(1,1100)n`);
    const ids = new Set<string>();
    const profiles = new Set<string>();
    let cursor: string | undefined, pages = 0;
    do {
      const path = '/api/resources' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : '');
      const response = await f.request('GET', path);
      const body = await response.json() as any;
      assert.equal(response.status, 200);
      assert.deepEqual(validate({ method: 'GET', url: path, status: response.status, body }), []);
      assert.ok(body.resources.length <= 1000);
      assert.equal(body.truncated, body.nextCursor !== null);
      for (const resource of body.resources) {
        assert.ok(!ids.has(resource.id)); ids.add(resource.id);
        assert.equal(resource.id, createHash('sha256').update(JSON.stringify([resource.hostId, resource.kind, resource.deviceId ?? resource.profileId])).digest('hex'));
        if (resource.profileId?.startsWith('paged-')) profiles.add(resource.profileId);
      }
      cursor = body.nextCursor ?? undefined;
      assert.ok(++pages < 20, 'HTTP pagination must exhaust without repeated cursors');
    } while (cursor);
    assert.ok(pages > 1);
    assert.equal(profiles.size, 1100);
  } finally { await f.close(); }
});
