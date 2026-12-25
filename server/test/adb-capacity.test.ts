import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { allocateAdbPortAccess } from '../src/adb-access.js';
import { loadAdbLimits, negotiatedTunnelLimit } from '../src/adb-limits.js';
import { AgentHub } from '../src/agent.js';
import { loadConfig } from '../src/config.js';

const base = { DATABASE_URL: 'postgres://localhost/rdf', AGENT_TOKEN: 'a'.repeat(32),
  BOOTSTRAP_AGENT_ID: 'agent-1', LOCAL_ADMIN_USERNAME: 'qa', LOCAL_ADMIN_PASSWORD: 'x'.repeat(12) };

test('ADB bounds are opt-in, preserve the last valid port and negotiate the smaller tunnel budget', () => {
  const defaults = loadConfig(base);
  assert.equal(defaults.adbPorts, undefined);
  assert.deepEqual(defaults.adbLimits, { perHost: 32, total: 64, connectionsPerIp: 8 });
  for (const [option, max, field] of [
    ['ADB_TUNNELS_PER_HOST', 256, 'perHost'],
    ['ADB_TUNNELS_TOTAL', 512, 'total'],
    ['ADB_CONNECTIONS_PER_IP', 128, 'connectionsPerIp'],
  ] as const) {
    for (let i = 1; i <= max; i++) assert.equal(loadAdbLimits({ [option]: String(i) })[field], i);
    for (const bad of [0, -1, 0.1, max + 1, NaN]) assert.throws(() => loadAdbLimits({ [option]: String(bad) }), new RegExp(option));
  }
  for (const count of [1, 31, 32, 33, 128, 256, 512]) {
    const env = { ...base, ADB_PUBLIC_HOST: 'localhost', ADB_PORT_START: String(65536 - count), ADB_PORT_COUNT: String(count) };
    assert.equal(loadConfig(env).adbPorts?.count, count);
    assert.throws(() => loadConfig({ ...env, ADB_PORT_START: String(65537 - count) }), /ADB_PORT_COUNT/);
  }
  for (const count of [0, -1, 0.2, 513, Infinity]) {
    assert.throws(() => loadConfig({ ...base, ADB_PUBLIC_HOST: 'localhost', ADB_PORT_START: '2000', ADB_PORT_COUNT: String(count) }), /ADB_PORT_COUNT/);
  }
  const limits = loadAdbLimits({ ADB_TUNNELS_PER_HOST: '128' });
  for (const reported of [undefined, '128', -1, 257, null]) assert.equal(negotiatedTunnelLimit(limits, reported), 32);
  for (let i = 1; i <= 256; i++) assert.equal(negotiatedTunnelLimit(limits, i), Math.min(i, 128));
});

class TestSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  closed = false;
  send() {}
  close() { this.closed = true; this.emit('close'); }
  terminate() { this.close(); }
  destroy() { this.close(); }
}

test('mixed TCP and WebSocket opens, closes and session teardown share the same bounded budget', async () => {
  const limits = { perHost: 33, total: 48, connectionsPerIp: 8 };
  const hub = new AgentHub({} as Pool, limits);
  const links = (hub as unknown as { agents: Map<string, unknown> }).agents;
  const active = new Map<TestSocket, { sessionId: string; hostId: string }>();
  for (const hostId of ['a','b']) links.set(hostId, { ws: new TestSocket(), hostId, lastHeartbeat: Date.now(), tunnelLimit: limits.perHost });
  const open = (hostId: string, sessionId: string, device: boolean) => {
    const before = [...active.values()];
    const expected = before.length < limits.total && before.filter(t => t.hostId === hostId).length < limits.perHost &&
      before.filter(t => t.sessionId === sessionId).length < 8;
    const socket = new TestSocket();
    if (device) {
      assert.equal(hub.addDeviceTunnel(sessionId, hostId, socket as unknown as Socket, Buffer.alloc(0)), expected);
    } else {
      hub.addTunnel(sessionId, hostId, socket as unknown as WebSocket);
      assert.equal(!socket.closed, expected);
    }
    if (expected) active.set(socket, { sessionId, hostId });
    assert.equal(hub.hasActiveTunnel(sessionId), [...active.values()].some(t => t.sessionId === sessionId));
  };
  let seed = 9077;
  const next = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  try {
    for (let i = 0; i < 10; i++) open('a', 'a0', i < 8);
    for (let i = 1; i <= 32; i++) open('a', 'a' + i, i % 2 === 0);
    for (let i = 1; i <= 24; i++) open('b', 'b' + i, i % 2 === 0);
    assert.equal(active.size, limits.total);
    for (let i = 0; i < 600; i++) {
      const hostId = next() % 3 ? 'b' : 'a';
      const sessionId = hostId + (next() % 35);
      const op = next() % 7;
      if (op === 0 && active.size) {
        const socket = [...active.keys()][next() % active.size]!;
        socket.close();
        active.delete(socket);
      } else if (op === 1) {
        hub.closeSessionChannels(sessionId);
        for (const [socket, t] of active) if (t.sessionId === sessionId) {
          assert.equal(socket.closed, true);
          active.delete(socket);
        }
        assert.equal(hub.hasActiveTunnel(sessionId), false);
      } else open(hostId, sessionId, op % 2 === 0);
      assert.ok(active.size <= limits.total);
      for (const socket of active.keys()) assert.equal(socket.closed, false);
    }
  } finally { await hub.dispose(); }
  for (const socket of active.keys()) assert.equal(socket.closed, true);
});

test('one port per session across retries, exhaustion, reassignment, release and pool relocation', async () => {
  const db = new PGlite();
  try {
    for (const migration of ['001_init', '006_adb_port_access', '008_user_adb_keys']) {
      await db.exec(await readFile(new URL('../migrations/' + migration + '.sql', import.meta.url), 'utf8'));
    }
    const owner = '11111111-1111-4111-8111-111111111111';
    const key = { public_key: 'fixture', fingerprint: 'a'.repeat(64) };
    const sessionId = (i: number) => '22222222-2222-4222-8222-' + String(i).padStart(12, '0');
    await db.query("INSERT INTO users(id,provider,subject,username,display_name) VALUES($1,'local','qa','qa','QA')", [owner]);
    await db.query("INSERT INTO hosts(id,name,slots) VALUES('h','Test node',33)");
    for (let i = 0; i < 35; i++) {
      await db.query("INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state) VALUES($1,$2,'h','android-30','running')", [sessionId(i), owner]);
    }
    const config = loadConfig({ ...base, ADB_PUBLIC_HOST: 'localhost', ADB_PORT_START: '10000', ADB_PORT_COUNT: '33' });
    const request = (i: number) => db.transaction(tx => allocateAdbPortAccess(tx, config, sessionId(i), owner, key, null));
    const first = await Promise.all(Array.from({ length: 33 }, (_, i) => request(i)));
    assert.deepEqual(first.map(x => x.port).sort((a,b) => a - b), Array.from({ length: 33 }, (_, i) => i + 10000));
    await assert.rejects(request(33), { code: 'adb_ports_full' });
    await db.query('DELETE FROM sessions WHERE id=$1', [sessionId(7)]);
    const winner = await Promise.allSettled([request(33), request(34)]);
    assert.equal(winner.filter(x => x.status === 'fulfilled').length, 1);
    assert.equal(winner.find(x => x.status === 'fulfilled')?.value.port, first[7]?.port);
    assert.equal((await request(0)).changed, false);
    config.adbPorts!.start = 20000;
    assert.equal((await request(0)).port, 20000);
    assert.deepEqual(await request(0), { port: 20000, changed: false, expiresAt: null });
    assert.equal((await db.query('SELECT count(*)::int AS num FROM adb_port_access')).rows[0]?.num, 33);
  } finally { await db.close(); }
});
