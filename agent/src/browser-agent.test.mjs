import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { command, deferred, harness, until } from './browser-agent-test-support.mjs';

test('browser-only hello authenticates, advertises full sessions, and dispatches commands', async t => {
  const h = await harness(t);
  const peer = h.peers[0];
  assert.equal(peer.authorization, `Bearer ${h.config.token}`);
  const hello = peer.messages[0];
  assert.equal(hello.type, 'hello');
  assert.equal(hello.slots, 0);
  assert.equal(hello.policyVersion, undefined);
  assert.equal(hello.metrics.architecture, process.arch);
  assert.equal(hello.metrics.kvm, false);
  assert.equal(hello.providers[0].kind, 'browser');
  const start = command('start');
  assert.equal((await h.result(h.send(start))).ok, true);
  await until(() => peer.messages.some(message => message.type === 'heartbeat' && message.activeSessions.length));
  const heartbeat = peer.messages.find(message => message.type === 'heartbeat' && message.activeSessions.length);
  assert.deepEqual(heartbeat.activeSessions[0], { sessionId: start.sessionId, kind: 'browser', deviceSerial: 'chromium-1',
    model: 'Chromium', platform: 'web', capabilities: ['webdriver'], ready: true, preparing: false });
  assert.equal(heartbeat.providers[0].devices[0].state, 'busy');
  assert.equal((await h.result(h.send(command('webdriver', start.sessionId)))).data.status, 200);
  assert.equal((await h.result(h.send(command('kill', start.sessionId)))).ok, true);
  assert.equal(h.provider.sessions.size, 0);
});

test('stop cancels pending startup and queued work without deadlocking', async t => {
  const h = await harness(t);
  h.provider.startGate = deferred();
  const start = command('start');
  h.send(start);
  await until(() => h.provider.sessions.size === 1);
  const queued = command('webdriver', start.sessionId);
  h.send(queued);
  const stop = command('stop', start.sessionId);
  h.send(stop);
  assert.equal((await h.result(start.id)).ok, false);
  assert.equal((await h.result(queued.id)).ok, false);
  assert.equal((await h.result(stop.id)).ok, true);
  assert.equal(h.provider.requests, 0);
  assert.equal(h.provider.sessions.size, 0);
});

test('stop promptly aborts an active WebDriver request', async t => {
  const h = await harness(t);
  const start = command('start');
  await h.result(h.send(start));
  h.provider.requestGate = deferred();
  const request = command('webdriver', start.sessionId);
  h.send(request);
  await until(() => h.provider.requests === 1);
  assert.equal((await h.result(h.send(command('stop', start.sessionId)))).ok, true);
  assert.equal((await h.result(request.id)).ok, false);
  assert.equal(h.provider.sessions.size, 0);
});

test('heartbeat remains current while maintenance is blocked', async t => {
  const h = await harness(t);
  const entered = deferred();
  const gate = deferred();
  h.provider.reconcileGate = gate;
  const reconcile = h.provider.reconcile.bind(h.provider);
  h.provider.reconcile = () => { entered.resolve(); return reconcile(); };
  t.after(() => gate.resolve());
  await entered.promise;
  const start = command('start');
  await h.result(h.send(start));
  await until(() => h.peers[0].messages.some(message => message.type === 'heartbeat' && message.activeSessions.length === 1));
  const before = h.peers[0].messages.length;
  assert.equal((await h.result(h.send(command('stop', start.sessionId)))).ok, true);
  await until(() => h.peers[0].messages.slice(before).some(message => message.type === 'heartbeat' && !message.activeSessions.length));
  assert.equal(h.agent.connected, true);
  assert.equal(h.peers.length, 1);
});

test('reconnect retires in-flight startup and never routes old results or queued commands to the new socket', async t => {
  const h = await harness(t);
  const providerStart = h.provider.start.bind(h.provider);
  // Match BrowserProvider's cleanup-on-start-failure contract in this connection fixture.
  h.provider.start = async (...args) => {
    try { return await providerStart(...args); }
    catch (error) { await h.provider.stop(args[0]); throw error; }
  };
  h.provider.startGate = deferred();
  const start = command('start');
  h.send(start);
  await until(() => h.provider.sessions.size === 1);
  h.send(command('webdriver', start.sessionId));
  h.peers[0].socket.terminate();
  await until(() => h.peers.length === 2 && h.peers[1].messages.length > 0);
  assert.equal(h.peers[1].messages[0].activeSessions.some(session => session.ready), false);
  h.provider.startGate.resolve();
  await until(() => !h.provider.sessions.has(start.sessionId));
  await delay(60);
  assert.equal(h.provider.requests, 0);
  assert.equal(h.peers[1].messages.some(message => message.type === 'result'), false);
  assert.equal(h.provider.sessions.size, 0);
  assert.ok(h.provider.stopped.includes(start.sessionId));
});

test('disconnect grace cleans sessions even through failed reconnect attempts', async t => {
  const h = await harness(t, { disconnectGraceMs: 50, reconnectMs: 200 });
  const start = command('start');
  await h.result(h.send(start));
  h.peers[0].socket.terminate();
  await until(() => h.provider.sessions.size === 0);
  assert.ok(h.provider.stopped.includes(start.sessionId));
});

test('credential revocation cleans sessions and permanently disables reconnect', async t => {
  const h = await harness(t);
  const start = command('start');
  await h.result(h.send(start));
  h.peers[0].socket.close(4003, 'revoked');
  assert.deepEqual(await h.agent.done, { exitCode: 1, reason: 'revoked' });
  await delay(60);
  assert.equal(h.provider.sessions.size, 0);
  assert.equal(h.peers.length, 1);
});

test('shutdown cleans all sessions, is idempotent, and stops reconnect and heartbeats', async t => {
  const h = await harness(t);
  for (let index = 0; index < 3; index++) await h.result(h.send(command('start')));
  const first = h.agent.stop();
  assert.equal(h.agent.stop(), first);
  assert.equal((await first).exitCode, 0);
  assert.equal(h.provider.sessions.size, 0);
  assert.equal(h.provider.stopped.length, 3);
  await delay(60);
  assert.equal(h.peers.length, 1);
});

test('shutdown failure preserves unresolved sessions and exits nonzero without leaking errors', async t => {
  const h = await harness(t);
  await h.result(h.send(command('start')));
  h.provider.failCleanup = true;
  assert.equal((await h.agent.stop()).exitCode, 1);
  assert.equal(h.provider.sessions.size, 1);
  assert.equal(JSON.stringify(h.peers[0].messages).includes('private cleanup detail'), false);
});

test('shutdown deadline returns nonzero for unsettled cleanup', async t => {
  const h = await harness(t, { shutdownTimeoutMs: 30 });
  await h.result(h.send(command('start')));
  const cleanup = deferred();
  const original = h.provider.stop.bind(h.provider);
  h.provider.stop = async id => { await cleanup.promise; return original(id); };
  assert.equal((await h.agent.stop()).exitCode, 1);
  assert.equal(h.provider.sessions.size, 1);
  cleanup.resolve();
  await until(() => h.provider.sessions.size === 0);
});

test('repeated failed handshakes do not renew disconnect grace', async t => {
  const h = await harness(t, { disconnectGraceMs: 100, reconnectMs: 10 });
  const start = command('start');
  await h.result(h.send(start));
  h.broker.options.verifyClient = () => false;
  h.peers[0].socket.terminate();
  await until(() => h.provider.sessions.size === 0);
  assert.equal(h.peers.length, 1);
});

test('duplicate pending request IDs close the offending connection', async t => {
  const h = await harness(t);
  h.provider.startGate = deferred();
  const start = command('start');
  h.send(start);
  await until(() => h.provider.sessions.size === 1);
  h.send(start);
  await until(() => h.peers[0].socket.readyState === 3);
  h.provider.startGate.resolve();
});

test('start is single-flight and cannot restart a stopped agent', async t => {
  const h = await harness(t);
  await Promise.all([h.agent.start(), h.agent.start()]);
  await delay(40);
  assert.equal(h.peers.length, 1);
  await h.agent.stop();
  assert.equal(h.agent.connected, false);
  await h.agent.start();
  await delay(40);
  assert.equal(h.peers.length, 1);
});
