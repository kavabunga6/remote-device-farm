import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apiFixture, credentials, memberCredentials } from './api-fixture.js';
import { sessionArtifacts } from '../../src/session-artifacts.js';

export async function artifactFixture() {
  const f = await apiFixture();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdf-artifacts-'));
  try {
  const service = sessionArtifacts(f.hub)!;
  service.store.config.dir = dir;
  Object.defineProperty(service.store.files, 'root', { value: dir });
  const id = randomUUID(), ownerId = '11111111-1111-4111-8111-111111111111';
  await f.pool.query(`INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,device_kind,device_id,capabilities)
    VALUES($1,$2,'contract-node','device-browser','running','browser',$3,ARRAY['webdriver','video'])`, [id, ownerId, id]);
  async function login(data: typeof credentials) {
    const res = await fetch(f.url + '/api/login', { method: 'POST', headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal(res.status, 200); await res.arrayBuffer();
    return res.headers.get('set-cookie')!.split(';')[0]!;
  }
  const member = await login(memberCredentials), admin = await login(credentials);
  const request = (method: string, url: string, cookie = member, body?: BodyInit) => fetch(f.url + url,
    { method, headers: { origin: f.url, ...(cookie ? { cookie } : {}) }, ...(body ? { body } : {}) });
  return { ...f, id, ownerId, dir, service, request, member, admin,
    close: async () => { try { await f.close(); } finally { await rm(dir, { recursive: true, force: true }); } } };
  } catch (error) { await f.close(); await rm(dir, { recursive: true, force: true }); throw error; }
}
