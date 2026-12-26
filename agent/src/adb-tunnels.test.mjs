import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createAdbTunnels } from './adb-tunnels.mjs';

class FakeTcp extends EventEmitter {
  connecting = true;
  destroyed = false;
  writableLength = 0;
  writes = [];
  open() { this.readyState = 'open'; this.connecting = false; this.emit('connect'); }
  write(chunk) { this.writes.push(chunk); }
  destroy() { this.destroyed = true; }
}

function fixture(overrides = {}) {
  const events = [], sockets = [];
  const provider = { tunnelTarget: session => ({ serial: session.serial, adbServer: 'shared' }) };
  const tunnels = createAdbTunnels({
    registry: { require: serial => ({ session: { serial }, provider }) },
    send: event => events.push(event),
    bufferedAmount: () => 0,
    maxTunnels: 10,
    connect: () => { const socket = new FakeTcp(); sockets.push(socket); return socket; },
    ...overrides,
  });
  return { events, sockets, tunnels };
}

test('queued ADB requests stay pinned to the current session when a tunnel ID is reused', async () => {
  const { events, sockets, tunnels } = fixture();
  const tunnelId = 'shared-id';
  await tunnels.open({ tunnelId, sessionId: 'old' });
  tunnels.close(tunnelId);
  await tunnels.open({ tunnelId, sessionId: 'new' });
  sockets[0].emit('data', Buffer.from('old'));
  sockets[0].emit('error', new Error('stale'));
  sockets[0].emit('close');
  for (const part of ['000c', 'host:devices']) {
    tunnels.data({ tunnelId, data: Buffer.from(part).toString('base64') });
  }
  assert.deepEqual(events, []);
  sockets[1].open();
  assert.deepEqual(sockets[1].writes, []);
  assert.deepEqual(events.map(event => event.type), ['tunnel-data', 'tunnel-close']);
  assert.equal(Buffer.from(events[0].data, 'base64').toString(), 'OKAY000bnew\tdevice\n');
  assert.equal(sockets[1].destroyed, true);
});

test('unsupported modes, missing device target and excess queued data fail closed', async () => {
  const { events, sockets, tunnels } = fixture();
  const request = { sessionId: 'a', tunnelId: 't' };
  for (const mode of ['server', null, 'device']) await tunnels.open({ ...request, mode });
  assert.equal(sockets.length, 0);
  await tunnels.open(request);
  const data = Buffer.alloc(128 * 1024).toString('base64');
  for (let i = 0; i < 8; i++) tunnels.data({ ...request, data });
  assert.equal(sockets[0].destroyed, false);
  tunnels.data({ ...request, data: 'AA==' });
  assert.equal(sockets[0].destroyed, true);
  assert.deepEqual(events.map(event => event.type), Array(4).fill('tunnel-close'));
});

test('generated tunnel sequences enforce host and lease limits and release sockets on disconnect', async () => {
  const { events, sockets, tunnels } = fixture();
  let seed = 0xADB;
  const random = max => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * max);
  };
  const active = new Map();
  for (let step = 0; step < 400; step++) {
    // First hit the per-session limit, then the host limit, before random interleavings.
    const action = step < 12 ? 0 : random(20);
    const sessionId = step < 12 ? (step < 9 ? 'a' : 'b') : ['a', 'b', 'c'][random(3)];
    const tunnelId = String(step < 12 ? step : random(18));
    if (action < 14) {
      const count = [...active.values()].filter(item => item.sessionId === sessionId).length;
      const before = sockets.length;
      events.length = 0;
      await tunnels.open({ sessionId, tunnelId });
      if (active.has(tunnelId)) {
        assert.deepEqual(events, []);
      } else if (active.size >= 10 || count >= 8) {
        assert.deepEqual(events.map(event => event.type), ['tunnel-data', 'tunnel-close']);
        assert.equal(Buffer.from(events[0].data, 'base64').toString('ascii', 0, 4), 'FAIL');
      } else {
        assert.equal(sockets.length, before + 1);
        active.set(tunnelId, { sessionId, socket: sockets.at(-1) });
      }
    } else if (action < 18) {
      tunnels.close(tunnelId);
      active.delete(tunnelId);
    } else if (action === 18) {
      tunnels.closeSession(sessionId);
      for (const [id, item] of active) if (item.sessionId === sessionId) active.delete(id);
    } else {
      tunnels.closeAll();
      active.clear();
    }
    assert.equal(sockets.filter(socket => !socket.destroyed).length, active.size);
    for (const { socket } of active.values()) assert.equal(socket.destroyed, false);
  }
  tunnels.closeAll();
  assert.ok(sockets.every(socket => socket.destroyed));
});
