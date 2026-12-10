import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createBrowserAgentConnection } from './browser-agent-connection.mjs';

test('metrics heartbeats cannot expire a socket before the independent elapsed watchdog; close removes the watchdog', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  const sockets = [];
  class Socket extends EventEmitter {
    readyState = 0;
    bufferedAmount = 0;
    pings = 0;
    messages = [];
    constructor() { super(); sockets.push(this); }
    send(raw, callback) { this.messages.push(JSON.parse(raw)); callback?.(); }
    ping() { this.pings++; }
    terminate() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close', 1006);
    }
  }
  const runtime = { async initialize() {}, async maintain() {}, async shutdown() {}, async cleanupAll() {},
    report(type) { return { type, hostId: 'browser-test' }; } };
  const agent = createBrowserAgentConnection({ runtime, WebSocketImpl: Socket,
    config: { brokerUrl: 'wss://broker.example/agent/connect', token: 't'.repeat(40), agentId: 'browser-test',
      heartbeatMs: 100, maintenanceMs: 15, registrationTimeoutMs: 1000, disconnectGraceMs: 200,
      reconnectMs: 1000, shutdownTimeoutMs: 500 } });
  t.after(() => agent.stop());
  await agent.start();
  const socket = sockets[0];
  socket.readyState = 1;
  socket.emit('open');
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'welcome', hostId: 'browser-test' })), false);
  assert.equal(agent.connected, true);

  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.equal(socket.messages.filter(message => message.type === 'heartbeat').length, 2);
  assert.equal(socket.readyState, 1);
  assert.equal(socket.pings, 0);

  t.mock.timers.tick(1800);
  assert.equal(socket.pings, 1);
  t.mock.timers.tick(2000);
  t.mock.timers.tick(2000);
  assert.equal(socket.readyState, 1);
  t.mock.timers.tick(2000);
  assert.equal(socket.readyState, 3);
  assert.equal(socket.listenerCount('pong'), 0);
  assert.equal(agent.connected, false);

  await agent.stop();
  const pings = socket.pings;
  const messages = socket.messages.length;
  t.mock.timers.tick(10_000);
  assert.equal(socket.pings, pings);
  assert.equal(socket.messages.length, messages);
  assert.equal(sockets.length, 1);
});
