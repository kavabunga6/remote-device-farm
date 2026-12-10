import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { apiFixture, credentials, memberCredentials } from './support/api-fixture.js';

const waitFor = async (check: () => Promise<boolean>) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Expected state transition did not complete');
};

test('revoked WebDriver and manual input stop the exact worker and keep its reservation until cleanup acknowledgement', { timeout: 20_000 }, async t => {
  const f = await apiFixture();
  const request = (method: string, route: string, cookie: string, body?: unknown, token?: string) =>
    fetch(f.url + route, { method, headers: { origin: f.url, 'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : { cookie }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const login = async (value: typeof credentials) => {
    const response = await request('POST', '/api/login', '', value);
    assert.equal(response.status, 200); await response.arrayBuffer();
    return response.headers.get('set-cookie')!.split(';')[0]!;
  };
  try {
    const member = await login(memberCredentials), admin = await login(credentials);
    const role = (await f.pool.query("SELECT id,name,permissions FROM access_roles WHERE builtin='user'")).rows[0];
    const changePermissions = async (permissions: string[]) => {
      const response = await request('PATCH', '/api/admin/roles/' + role.id, admin, { name: role.name, permissions });
      assert.equal(response.status, 200, await response.text());
    };
    f.context.policy.idleMinutes = 60; f.context.policy.maxHours = 24;
    for (const action of ['webdriver', 'browser-input']) for (const revocation of ['token', 'permission']) {
      await t.test(`${action}: ${revocation}`, async () => {
        const device = 'browser-' + randomUUID();
        await f.pool.query('UPDATE hosts SET devices=$1,provider_status=$2,provider_capabilities=$3 WHERE id=$4', [
          JSON.stringify([{ kind: 'browser', platform: 'web', id: device, state: 'free', capabilities: ['webdriver', 'video'] }]),
          JSON.stringify([{ kind: 'browser', platform: 'web', status: 'ready' }]),
          JSON.stringify({ browser: ['webdriver', 'video'] }), 'contract-node',
        ]);
        let sessionId = '', rpcSignal: AbortSignal | undefined, workerStopped = false, effects = 0;
        let enter!: () => void, kill!: () => void, finish!: () => void, releaseKill!: () => void;
        const entered = new Promise<void>(resolve => { enter = resolve; });
        const killing = new Promise<void>(resolve => { kill = resolve; });
        const acknowledged = new Promise<Record<string, unknown>>(resolve => { releaseKill = () => resolve({ stopped: true }); });
        f.hub.command = async (host, id, operation, _params, _timeout, _input, signal) => {
          assert.equal(host, 'contract-node');
          if (operation === 'start') return { ready: true, capabilities: ['webdriver', 'video'] };
          assert.equal(id, sessionId);
          if (operation === 'kill') { workerStopped = true; kill(); return acknowledged; }
          assert.equal(operation, action); rpcSignal = signal; enter();
          // Deliberately ignore the RPC signal: cancelling the HTTP promise is not worker cleanup.
          return new Promise(resolve => { finish = () => {
            if (!workerStopped) effects++;
            resolve(action === 'webdriver' ? { status: 200, body: { value: 'private-late-result' } } : { ok: true });
          }; });
        };
        const allocate = () => request('POST', '/api/sessions', member, {
          hostId: 'contract-node', deviceKind: 'browser', deviceId: device, leaseTtlSeconds: 300,
        });
        const created = await allocate();
        assert.equal(created.status, 202);
        sessionId = ((await created.json()) as any).session.id;
        await waitFor(async () => (await f.pool.query('SELECT state FROM sessions WHERE id=$1', [sessionId])).rows[0]?.state === 'running');
        let token: { id: string; token: string } | undefined;
        if (revocation === 'token') {
          const createdToken = await request('POST', '/api/tokens', member, { name: 'Pending browser command' });
          assert.equal(createdToken.status, 201);
          const value = await createdToken.json() as { token: string; item: { id: string } };
          token = { id: value.item.id, token: value.token };
        }
        const command = request('POST', `/api/sessions/${sessionId}/` + (action === 'webdriver'
          ? 'webdriver/session/driver-1/execute/async' : 'browser/input'), member,
        action === 'webdriver' ? { script: 'return 1', args: [] } : { driverId: 'driver-1', kind: 'key', key: 'Enter' }, token?.token);
        try {
          await entered;
          if (revocation === 'token') {
            const deleted = await request('DELETE', '/api/tokens/' + token!.id, member);
            assert.equal(deleted.status, 200); await deleted.arrayBuffer();
          } else await changePermissions(role.permissions.filter((permission: string) => permission !== 'sessions.console'));
          const response = await command;
          assert.equal(response.status, revocation === 'token' ? 401 : 403);
          assert.doesNotMatch(await response.text(), /private-late-result/);
          await killing;
          assert.equal(rpcSignal?.aborted, true);
          assert.equal((await f.pool.query('SELECT state FROM sessions WHERE id=$1', [sessionId])).rows[0]?.state, 'stopping');
          const duplicate = await allocate();
          assert.equal(duplicate.status, 409, 'an unacknowledged kill must not make the device rentable');
          await duplicate.arrayBuffer();
          finish(); await new Promise(resolve => setTimeout(resolve, 20));
          assert.equal(effects, 0, 'only the worker stop, not the ignored RPC abort, prevents the late side effect');
          assert.equal((await f.pool.query('SELECT id FROM sessions WHERE id=$1', [sessionId])).rowCount, 1);
          releaseKill();
          await waitFor(async () => !(await f.pool.query('SELECT id FROM sessions WHERE id=$1', [sessionId])).rowCount);
        } finally {
          finish?.(); releaseKill(); await command.catch(() => {});
          if (revocation === 'permission') await changePermissions(role.permissions);
        }
      });
    }
  } finally { await f.close(); }
});
