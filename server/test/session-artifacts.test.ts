import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, lstat, readdir, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { credentials } from './support/api-fixture.js';
import { artifactFixture } from './support/artifact-fixture.js';
import { artifactDeclaration, artifactMetadata, loadArtifactConfig } from '../src/artifact-model.js';
import { ArtifactFiles } from '../src/artifact-files.js';
import { readContract, schemaValidator } from './support/openapi-contract.mjs';
import { serverOperations, operationKey } from './support/api-sources.mjs';
import { requestPermission } from '../src/request-permissions.js';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = (text: string | Buffer) => (async function* () { yield Buffer.from(text); })();

test('artifact routes use extractable literals and every endpoint is documented', () => {
  const operations = serverOperations().filter(operation => operation.file.endsWith('artifact-routes.ts'));
  assert.equal(operations.length, 6);
  const doc = readContract();
  for (const operation of operations) {
    const documented = Object.entries(doc.paths).find(([path, methods]: [string, any]) =>
      operationKey(operation.method, path) === operationKey(operation.method, operation.path) && methods[operation.method.toLowerCase()]);
    assert.ok(documented);
    assert.equal((documented[1] as any)[operation.method.toLowerCase()]['x-permission'], requestPermission(operation.method, operation.path));
    assert.deepEqual((documented[1] as any)[operation.method.toLowerCase()]['x-permissions'],
      operation.path.endsWith('/video/start') || operation.path.endsWith('/video/stop') ? ['sessions.view', 'sessions.files', 'sessions.control'] :
        operation.method === 'GET' && operation.path.endsWith('/artifacts') ? ['sessions.view'] : ['sessions.view', 'sessions.files']);
  }
});

test('artifact API explanations use existing message keys, not hardcoded prose', async () => {
  for (const file of ['artifact-model.ts', 'artifact-store.ts', 'session-artifacts.ts', 'routes/artifact-routes.ts']) {
    const source = await readFile(new URL('../src/' + file, import.meta.url), 'utf8');
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const check = (node: ts.Node) => {
      if (ts.isNewExpression(node) && node.expression.getText(tree) === 'ApiError') {
        const message = node.arguments?.[2];
        assert.ok(message && ts.isCallExpression(message) && message.expression.getText(tree) === 'uiMessage', file);
      }
      ts.forEachChild(node, check);
    };
    check(tree);
  }
});

test('artifact declarations reject active MIME types, sanitize filenames and filter metadata', () => {
  assert.throws(() => artifactDeclaration('report', 'text/html', 'x.html'));
  assert.throws(() => artifactDeclaration('__proto__', 'text/plain', 'x'));
  assert.equal(artifactDeclaration('log', 'text/plain', '../../a\r\n.js').filename.includes('/'), false);
  assert.deepEqual(artifactMetadata({ producer: 'webdriver', truncated: true, url: 'secret', token: 'secret' }), { producer: 'webdriver', truncated: true });
  assert.equal(loadArtifactConfig({}).retentionHours, 24);
  assert.throws(() => loadArtifactConfig({ ARTIFACTS_MAX_BYTES: '0' }));
});

test('artifact HTTP upload, history authorization, attachment download and deletion', async () => {
  const f = await artifactFixture();
  try {
    const body = new FormData(); body.set('kind', 'report'); body.set('file', new Blob(['{"ok":true}'], { type: 'application/json' }), '../../report.json');
    const uploaded = await f.request('POST', `/api/sessions/${f.id}/artifacts`, f.member, body);
    const data = await uploaded.json() as any;
    assert.equal(uploaded.status, 201, JSON.stringify(data));
    const artifact = data.artifact;
    const matches = schemaValidator(readContract())({ $ref: '#/components/schemas/SessionArtifact' });
    assert.equal(matches(artifact), true, JSON.stringify(matches.errors));
    assert.equal(matches({ ...artifact, name: artifact.filename }), false);
    assert.equal(matches({ ...artifact, error: 'untrusted' }), false);
    assert.equal(matches({ ...artifact, metadata: { url: 'untrusted' } }), false);
    assert.equal(matches({ ...artifact, metadata: { producer: 'untrusted' } }), false);
    assert.equal(artifact.state, 'ready'); assert.equal(artifact.size, 11);
    assert.equal(artifact.sha256, createHash('sha256').update('{"ok":true}').digest('hex'));
    if (process.platform !== 'win32') assert.equal((await lstat(path.join(f.dir, artifact.id))).mode & 0o777, 0o600);
    await f.pool.query('DELETE FROM sessions WHERE id=$1', [f.id]);
    const list = await f.request('GET', `/api/sessions/${f.id}/artifacts`);
    assert.equal(list.status, 200); assert.equal((await list.json() as any).artifacts[0].id, artifact.id);
    const download = `/api/artifacts/${artifact.id}/download`;
    const unauth = await f.request('GET', download, ''); assert.equal(unauth.status, 401); await unauth.arrayBuffer();
    const query = await f.request('GET', download + '?token=secret'); assert.equal(query.status, 400); await query.arrayBuffer();
    const response = await f.request('GET', download);
    assert.equal(response.status, 200); assert.match(response.headers.get('content-disposition')!, /^attachment;/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), 'private, no-store'); assert.equal(await response.text(), '{"ok":true}');
    const admin = await f.request('GET', download, f.admin); assert.equal(admin.status, 200); await admin.arrayBuffer();
    await f.pool.query('UPDATE session_artifacts SET owner_user_id=(SELECT id FROM users WHERE username=$2) WHERE id=$1', [artifact.id, credentials.username]);
    const denied = await f.request('GET', download); assert.equal(denied.status, 404); await denied.arrayBuffer();
    await f.pool.query('UPDATE session_artifacts SET owner_user_id=$2 WHERE id=$1', [artifact.id, f.ownerId]);
    const deleted = await f.request('DELETE', `/api/artifacts/${artifact.id}`); assert.equal(deleted.status, 204);
    assert.deepEqual(await readdir(f.dir), []);
  } finally { await f.close(); }
});

test('metadata listing needs only sessions.view, while files stay gated and share grants do not authorize listing', async () => {
  const f = await artifactFixture();
  try {
    const id = await f.service.store.put(f.id, f.ownerId, artifactDeclaration('report', 'application/json', 'report.json'), source('{}'));
    await f.pool.query("UPDATE access_roles SET permissions=ARRAY['sessions.view'] WHERE builtin='user'");
    const listed = await f.request('GET', `/api/sessions/${f.id}/artifacts`);
    assert.equal(listed.status, 200); assert.equal((await listed.json() as any).artifacts[0].filename, 'report.json');
    for (const [method, path] of [['GET', `/api/artifacts/${id}/download`], ['DELETE', `/api/artifacts/${id}`],
      ['POST', `/api/sessions/${f.id}/artifacts`], ['POST', `/api/sessions/${f.id}/artifacts/video/start`]]) {
      const denied = await f.request(method!, path!); assert.equal(denied.status, 403); await denied.arrayBuffer();
    }
    const other = randomUUID(), share = randomUUID();
    await f.pool.query(`INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,device_kind,device_id,capabilities)
      SELECT $1,id,'contract-node','device-browser','running','browser',$2,ARRAY['webdriver','video'] FROM users WHERE username=$3`, [other, other, credentials.username]);
    await f.pool.query(`INSERT INTO session_shares(id,session_id,created_by,token_hash,mode,expires_at)
      SELECT $1,id,owner_user_id,'synthetic-artifact-share','view',now()+interval '1 hour' FROM sessions WHERE id=$2`, [share, other]);
    await f.pool.query(`INSERT INTO session_share_grants(id,share_id,session_id,user_id,mode,expires_at)
      VALUES($1,$2,$3,$4,'view',now()+interval '1 hour')`, [randomUUID(), share, other, f.ownerId]);
    const shared = await f.request('GET', `/api/sessions/${other}/artifacts`); assert.equal(shared.status, 404); await shared.arrayBuffer();
    await f.pool.query('DELETE FROM sessions WHERE id=$1', [f.id]);
    const history = await f.request('GET', `/api/sessions/${f.id}/artifacts`); assert.equal(history.status, 200); await history.arrayBuffer();
    const admin = await f.request('GET', `/api/sessions/${f.id}/artifacts`, f.admin); assert.equal(admin.status, 200); await admin.arrayBuffer();
  } finally { await f.close(); }
});

test('artifact quotas, validation, exclusive files, failure cleanup and durable recovery', async () => {
  const f = await artifactFixture();
  const store = f.service.store;
  const declaration = artifactDeclaration('report', 'application/json', 'report.json');
  try {
    store.config.maxBytes = 32; store.config.userBytes = 64;
    await assert.rejects(store.put(f.id, f.ownerId, declaration, source('invalid JSON')));
    assert.deepEqual(await readdir(f.dir), []);
    await assert.rejects(store.put(f.id, f.ownerId, declaration, source('x'.repeat(33))));
    const oversized = new FormData(); oversized.set('kind', 'log');
    oversized.set('file', new Blob(['x'.repeat(33)], { type: 'text/plain' }), 'oversized.log');
    const rejected = await f.request('POST', `/api/sessions/${f.id}/artifacts`, f.member, oversized);
    assert.equal(rejected.status, 413, await rejected.text());
    const id = await store.reserve(f.id, f.ownerId, declaration, 32);
    const handle = await store.files.create(id); await handle.close();
    await assert.rejects(store.files.create(id));
    await store.reserve(f.id, f.ownerId, declaration, 32);
    await assert.rejects(store.reserve(f.id, f.ownerId, declaration, 1), { code: 'artifact_quota_exceeded' });
    const originalRemove = store.files.remove.bind(store.files);
    store.files.remove = async () => { throw new Error('synthetic disk failure'); };
    await assert.rejects(store.fail(id, 'artifact_write_failed'));
    assert.equal((await f.pool.query('SELECT reserved_bytes FROM session_artifacts WHERE id=$1', [id])).rows[0].reserved_bytes, 32);
    store.files.remove = originalRemove;
    await store.sweep();
    assert.equal((await f.pool.query('SELECT id FROM session_artifacts WHERE id=$1', [id])).rowCount, 0);
    await f.pool.query("UPDATE session_artifacts SET lease_until=now()-interval '1 minute' WHERE state='pending'");
    await store.sweep();
    store.config.userBytes = 128;
    const ready = await store.put(f.id, f.ownerId, declaration, source('{}'));
    await f.pool.query("UPDATE session_artifacts SET expires_at=now()-interval '1 second' WHERE id=$1", [ready]);
    await store.sweep(); assert.deepEqual(await readdir(f.dir), []);
    assert.equal((await f.pool.query('SELECT id FROM session_artifacts WHERE id=$1', [ready])).rowCount, 0);
    store.config.globalBytes = 31;
    await assert.rejects(store.reserve(f.id, f.ownerId, declaration, 32), { code: 'artifact_quota_exceeded' });
  } finally { await f.close(); }
});

test('published files remain recoverable from durable pending rows after a database outage', async () => {
  const f = await artifactFixture();
  const store = f.service.store;
  const query = f.pool.query.bind(f.pool);
  try {
    const id = await store.reserve(f.id, f.ownerId, artifactDeclaration('report', 'application/json', 'x.json'), 32);
    const file = await store.files.create(id); await file.writeFile('{}'); await file.close();
    f.pool.query = (async (sql: string, values?: unknown[]) => {
      if (sql.includes("SET state='ready'")) throw new Error('synthetic database outage');
      return query(sql, values);
    }) as typeof f.pool.query;
    await assert.rejects(store.finalize(id, 'application/json', 32), /database outage/);
    f.pool.query = query;
    assert.deepEqual(await readdir(f.dir), [id]);
    assert.equal((await query('SELECT state FROM session_artifacts WHERE id=$1', [id])).rows[0].state, 'pending');
    await query("UPDATE session_artifacts SET lease_until=now()-interval '1 second' WHERE id=$1", [id]);
    await store.sweep(); assert.deepEqual(await readdir(f.dir), []);
  } finally { f.pool.query = query; await f.close(); }
});

test('WebDriver command producer records only bounded metadata and finalizes independently on release', async () => {
  const f = await artifactFixture();
  try {
    f.hub.command = async () => ({ status: 200, body: { value: 'private-driver-result' } });
    const response = await fetch(f.url + `/api/sessions/${f.id}/webdriver/session/driver/execute/sync`, {
      method: 'POST', headers: { cookie: f.member, origin: f.url, 'content-type': 'application/json' },
      body: JSON.stringify({ script: 'private-script-token', args: ['private-cookie-and-text'] }),
    });
    assert.equal(response.status, 200); await response.arrayBuffer();
    for (let i = 0; i < 1100; i++) f.service.commandStarted(f.id, f.ownerId, 'GET')(200);
    await f.pool.query('DELETE FROM sessions WHERE id=$1', [f.id]);
    f.hub.closeSessionChannels(f.id);
    await f.service.stop();
    const result = await f.pool.query("SELECT * FROM session_artifacts WHERE session_id=$1 AND kind='log'", [f.id]);
    assert.equal(result.rows.length, 1);
    const row = result.rows[0]; assert.equal(row.state, 'ready'); assert.equal(row.metadata.truncated, true);
    const download = await f.request('GET', `/api/artifacts/${row.id}/download`);
    const text = await download.text(); assert.equal(download.status, 200);
    assert.doesNotMatch(text, /private|script|cookie|driver\/|execute|token|args/);
    const lines = text.trim().split('\n'); assert.equal(lines.length, 1000);
    for (const line of lines) assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ['durationMs', 'method', 'route', 'status']);
  } finally { await f.close(); }
});

test('artifact storage rejects symlinks and never reads outside its root', { skip: process.platform === 'win32' ? 'Windows symlinks require host privileges' : false }, async () => {
  const f = await artifactFixture();
  const outside = await mkdtemp(path.join(os.tmpdir(), 'rdf-outside-'));
  try {
    const id = randomUUID(); await writeFile(path.join(outside, 'secret'), 'secret');
    await symlink(path.join(outside, 'secret'), path.join(f.dir, id));
    await assert.rejects(f.service.store.files.read(id));
    await assert.rejects(f.service.store.files.create('../secret'));
    await f.service.store.files.remove(id);
    assert.equal((await readdir(outside))[0], 'secret');
    const rootLink = path.join(f.dir, 'linked-root');
    await symlink(outside, rootLink);
    await assert.rejects(new ArtifactFiles(rootLink).create(randomUUID()));
  } finally { await f.close(); await rm(outside, { recursive: true, force: true }); }
});
