import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactFixture } from './support/artifact-fixture.js';

test('farm, standard and wd/hub WebDriver commands log final HTTP status without command or response data', async () => {
  const f = await artifactFixture();
  try {
    const driver = 'synthetic-private-driver-token';
    await f.pool.query('INSERT INTO webdriver_bindings(driver_id,session_id,owner_user_id,managed_lease) VALUES($1,$2,$3,false)', [driver, f.id, f.ownerId]);
    const permissions = (await f.pool.query("SELECT permissions FROM access_roles WHERE builtin='user'")).rows[0].permissions;
    let revoke = false;
    f.hub.command = async () => {
      if (revoke) await f.pool.query("UPDATE access_roles SET permissions=array_remove(permissions,'sessions.console') WHERE builtin='user'");
      return { status: 200, body: { value: 'synthetic-private-response-and-cookie' } };
    };
    for (const prefix of [`/api/sessions/${f.id}/webdriver`, '', '/wd/hub']) {
      const response = await fetch(f.url + prefix + `/session/${driver}/execute/sync`, { method: 'POST',
        headers: { cookie: f.member, origin: f.url, 'content-type': 'application/json' },
        body: JSON.stringify({ script: 'synthetic-private-script', args: ['https://private.invalid/?token=synthetic-private-token'] }) });
      assert.equal(response.status, 200); await response.arrayBuffer();
    }
    revoke = true;
    const denied = await f.request('GET', `/api/sessions/${f.id}/webdriver/session/${driver}/title`);
    assert.equal(denied.status, 403); await denied.arrayBuffer();
    await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
    await f.pool.query('DELETE FROM sessions WHERE id=$1', [f.id]); f.hub.closeSessionChannels(f.id);
    await f.service.stop();
    const row = (await f.pool.query("SELECT id FROM session_artifacts WHERE session_id=$1 AND kind='log' AND state='ready'", [f.id])).rows[0];
    const download = await f.request('GET', `/api/artifacts/${row.id}/download`);
    assert.equal(download.status, 200);
    const text = await download.text();
    assert.doesNotMatch(text, /private|https|token|script|args|cookie|response|stack|execute|title/);
    const lines = text.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lines.map(line => line.status), [200, 200, 200, 403]);
    for (const line of lines) {
      assert.deepEqual(Object.keys(line).sort(), ['durationMs', 'method', 'route', 'status']);
      assert.equal(line.route, 'webdriver.command'); assert.ok(Number.isSafeInteger(line.durationMs) && line.durationMs >= 0);
    }
  } finally { await f.close(); }
});
