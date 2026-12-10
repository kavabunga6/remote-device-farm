import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { revokeAccessConnections } from '../src/access-connections.js';
import { apiFixture, credentials, memberCredentials } from './support/api-fixture.js';

const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test('browser streams are owner/admin read-only H264 and enforce revocation and deadlines', async t => {
  const f = await apiFixture();
  const id = randomUUID();
  const owner = '11111111-1111-4111-8111-111111111111';
  const third = randomUUID();
  const commands: string[] = [];
  const sockets: WebSocket[] = [];
  const relay = (type = 'video-frame') => (f.hub as any).streams.relay(id, 'contract-node', { type, codec: 'h264', keyframe: true, data: 'synthetic-frame' });
  async function login(data: typeof credentials) {
    const res = await fetch(f.url + '/api/login', { method: 'POST', headers: { origin: f.url, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal(res.status, 200); await res.arrayBuffer();
    return res.headers.get('set-cookie')!.split(';')[0]!;
  }
  function socket(cookie: string, transport = '') {
    const ws = new WebSocket(f.url.replace('http:', 'ws:') + `/api/sessions/${id}/stream` + transport, { headers: { origin: f.url, cookie } });
    sockets.push(ws);
    const messages: any[] = [];
    ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
    ws.on('error', () => {});
    return { ws, messages };
  }
  async function connect(cookie: string, transport = '') {
    const result = socket(cookie, transport);
    await once(result.ws, 'open');
    for (let attempt = 0; attempt < 100 && !result.messages.some(message => message.type === 'ready'); attempt++) await settle();
    assert.ok(result.messages.some(message => message.type === 'ready'), JSON.stringify(result.messages));
    return result;
  }
  async function deny(cookie: string) {
    const { ws } = socket(cookie);
    const [, res] = await once(ws, 'unexpected-response');
    assert.ok([403, 404].includes(res.statusCode));
    res.resume();
    ws.terminate();
  }
  async function close(ws: WebSocket) {
    if (ws.readyState === WebSocket.CLOSED) return;
    const closed = once(ws, 'close'); ws.close(); await closed;
  }
  try {
    const member = await login(memberCredentials);
    const admin = await login(credentials);
    const adminId = (await f.pool.query('SELECT id FROM users WHERE username=$1', [credentials.username])).rows[0].id;
    const permissions = (await f.pool.query("SELECT permissions FROM access_roles WHERE builtin='user'")).rows[0].permissions;
    await f.pool.query("INSERT INTO users(id,provider,subject,username,display_name,role) VALUES($1,'local','third-browser-user','third-browser-user','Third','user')", [third]);
    await f.pool.query("INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,device_kind,device_id,capabilities) VALUES($1,$2,'contract-node','contract-profile','running','browser','browser-1',ARRAY['webdriver','video'])", [id, owner]);
    const restore = async () => {
      f.context.policy.idleMinutes = 60; f.context.policy.maxHours = 24;
      await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
      await f.pool.query("UPDATE sessions SET owner_user_id=$2,host_id='contract-node',device_kind='browser',device_id='browser-1',capabilities=ARRAY['webdriver','video'],state='running',lease_ttl_seconds=300,lease_expires_at=now()+interval '5 minutes',created_at=now(),last_activity_at=now() WHERE id=$1", [id, owner]);
    };
    f.hub.command = async (_host, _session, action) => {
      commands.push(action);
      assert.ok(['stream-start', 'stream-stop', 'video-keyframe'].includes(action), 'unexpected browser command: ' + action);
      return {};
    };
    f.hub.openInput = async () => { assert.fail('browser stream must not open Android input'); };
    f.hub.input = async () => { assert.fail('browser stream must not dispatch Android input'); };
    await restore();

    await t.test('owner/control and admin get media without input epochs, RTC or automation ownership acquisition', async () => {
      for (const cookie of [member, admin]) {
        const { ws, messages } = await connect(cookie, '?transport=webrtc');
        assert.deepEqual(messages[0], { type: 'ready', sessionId: id });
        ws.send(JSON.stringify({ type: 'rtc-capabilities' }));
        ws.send(JSON.stringify({ type: 'rtc-offer', description: { type: 'offer', sdp: 'synthetic-offer' } }));
        ws.send(JSON.stringify({ type: 'request-keyframe' }));
        await settle();
        relay('video-config'); relay(); await settle();
        assert.ok(messages.some(message => message.type === 'video-config'));
        assert.ok(messages.some(message => message.type === 'video-frame'));
        assert.ok(!messages.some(message => message.type.startsWith('rtc') || message.type.startsWith('audio')));
        const closed = once(ws, 'close');
        ws.send(JSON.stringify({ type: 'input', kind: 'key', keyCode: 3 }));
        assert.equal((await closed)[0], 1008);
      }
      assert.ok(commands.includes('video-keyframe'));
      assert.ok(commands.includes('stream-start'));
      assert.ok(!commands.some(action => /webdriver|input|rtc/.test(action)));
    });

    await t.test('sessions.view alone can watch automation without a false owner-to-view revalidation mismatch', async () => {
      await f.pool.query("UPDATE access_roles SET permissions=ARRAY['sessions.view'] WHERE builtin='user'");
      const { ws, messages } = await connect(member);
      relay(); await settle();
      assert.ok(messages.some(message => message.type === 'video-frame'));
      assert.equal(ws.readyState, WebSocket.OPEN);
      await close(ws); await restore();
    });

    await t.test('browser grants, including existing control grants, and viewAll-only access are rejected', async () => {
      await f.pool.query('UPDATE sessions SET owner_user_id=$2 WHERE id=$1', [id, adminId]);
      const share = randomUUID();
      await f.pool.query("INSERT INTO session_shares(id,session_id,created_by,token_hash,mode,expires_at) VALUES($1,$2,$3,'synthetic-stream-share','control',now()+interval '1 hour')", [share, id, adminId]);
      const grant = randomUUID();
      await f.pool.query("INSERT INTO session_share_grants(id,share_id,session_id,user_id,mode,expires_at) VALUES($1,$2,$3,$4,'control',now()+interval '1 hour')", [grant, share, id, owner]);
      await deny(member);
      await f.pool.query("UPDATE session_share_grants SET mode='view' WHERE id=$1", [grant]);
      await deny(member);
      await f.pool.query("UPDATE access_roles SET permissions=ARRAY['sessions.view','sessions.viewAll'] WHERE builtin='user'");
      await deny(member);
      await restore();
    });

    await t.test('upgrade rejects missing video, nonrunning state and lease, lifetime or idle expiry', async () => {
      for (const update of ["capabilities=ARRAY['webdriver']", "state='starting'", "state='stopping'", "lease_expires_at=now()-interval '1 second'", "created_at=now()-interval '100 hours'", "last_activity_at=now()-interval '100 hours'"]) {
        await f.pool.query(`UPDATE sessions SET ${update} WHERE id=$1`, [id]);
        await deny(member); await restore();
      }
    });

    await t.test('periodic checks retain valid viewers but close changes in owner, resource, capability, state, permissions and every deadline', async sub => {
      sub.mock.timers.enable({ apis: ['setInterval'] });
      try {
        for (const update of [null, "owner_user_id='" + third + "'", "device_id='changed'", "capabilities=ARRAY['webdriver']", "state='stopping'", "lease_expires_at=now()-interval '1 second'", "created_at=now()-interval '100 hours'", "last_activity_at=now()-interval '100 hours'", 'permission']) {
          // Admin remains an admin of the changed owner, so identity comparison must
          // catch owner changes even when the authorization category is unchanged.
          const { ws, messages } = await connect(update?.startsWith('owner') ? admin : member);
          if (update === 'permission') await f.pool.query("UPDATE access_roles SET permissions='{}' WHERE builtin='user'");
          else if (update) await f.pool.query(`UPDATE sessions SET ${update} WHERE id=$1`, [id]);
          const closed = update ? once(ws, 'close') : undefined;
          sub.mock.timers.tick(30_000);
          if (closed) {
            assert.equal((await closed)[0], 4003, update!);
            const count = messages.length;
            relay(); await settle(); assert.equal(messages.length, count);
          } else {
            await settle(); relay(); await settle();
            assert.equal(ws.readyState, WebSocket.OPEN);
            assert.ok(messages.some(message => message.type === 'video-frame'));
            await close(ws);
          }
          await restore();
        }
      } finally { sub.mock.timers.reset(); }
    });

    await t.test('known lease, idle and lifetime deadlines close before the 30-second check, even after renewal', async () => {
      for (const kind of ['lease', 'idle', 'lifetime']) {
        await restore();
        if (kind === 'lease') await f.pool.query("UPDATE sessions SET lease_expires_at=now()+interval '2 seconds' WHERE id=$1", [id]);
        if (kind === 'idle') f.context.policy.idleMinutes = 2 / 60;
        if (kind === 'lifetime') f.context.policy.maxHours = 2 / 3600;
        const { ws, messages } = await connect(member);
        const closed = once(ws, 'close');
        relay(); await settle();
        assert.ok(messages.some(message => message.type === 'video-frame'));
        if (kind === 'lease') await f.pool.query("UPDATE sessions SET lease_expires_at=now()+interval '5 minutes' WHERE id=$1", [id]);
        assert.equal((await closed)[0], 4003);
        const count = messages.length;
        relay(); await settle(); assert.equal(messages.length, count);
      }
      await restore();
    });

    await t.test('revalidation also schedules an earlier newly discovered future deadline', async sub => {
      sub.mock.timers.enable({ apis: ['setInterval'] });
      const { ws, messages } = await connect(member);
      try {
        await f.pool.query("UPDATE sessions SET lease_expires_at=now()+interval '2 seconds' WHERE id=$1", [id]);
        const closed = once(ws, 'close');
        sub.mock.timers.tick(30_000);
        await settle();
        assert.equal(ws.readyState, WebSocket.OPEN);
        assert.equal((await closed)[0], 4003);
        const count = messages.length;
        relay(); await settle(); assert.equal(messages.length, count);
      } finally { sub.mock.timers.reset(); await close(ws); await restore(); }
    });

    await t.test('immediate access hooks cut off already registered media without awaiting a close acknowledgement', async () => {
      const { ws, messages } = await connect(member);
      relay(); await settle();
      assert.ok(messages.some(message => message.type === 'video-frame'));
      const count = messages.length;
      const closed = once(ws, 'close');
      revokeAccessConnections([owner]);
      relay();
      await closed; await settle();
      assert.equal(messages.length, count);
    });
  } finally {
    for (const ws of sockets) if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    await f.close();
  }
});
