import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { command, harness, until } from './browser-agent-test-support.mjs';

test('upgrade alone accepts no commands or heartbeats; matching welcome completes registration', async t => {
  const h = await harness(t, { autoWelcome: false, registrationTimeoutMs: 1000 });
  assert.equal(h.agent.connected, false);
  h.send(command('start'));
  await delay(120);
  assert.equal(h.provider.sessions.size, 0);
  assert.deepEqual(h.peers[0].messages.map(message => message.type), ['hello']);
  h.peers[0].socket.send(JSON.stringify({ type: 'welcome', hostId: h.config.agentId }));
  await until(() => h.agent.connected);
  assert.equal((await h.result(h.send(command('start')))).ok, true);
});

test('missing, malformed, or wrong-host welcomes cannot register an upgraded socket', async t => {
  const h = await harness(t, { autoWelcome: false, registrationTimeoutMs: 1000, reconnectMs: 10 });
  for (const hostId of [undefined, null, 123, 'other-host']) {
    const peer = h.peers.at(-1);
    peer.socket.send(JSON.stringify({ type: 'welcome', hostId }));
    await until(() => peer.socket.readyState === 3);
    assert.equal(h.agent.connected, false);
    await until(() => h.peers.at(-1) !== peer && h.peers.at(-1).messages.length > 0);
  }
});

test('repeated upgrades without welcome time out and cannot extend the original session grace', async t => {
  const h = await harness(t, { disconnectGraceMs: 350, registrationTimeoutMs: 25, reconnectMs: 10 });
  const start = command('start');
  await h.result(h.send(start));
  h.registration.autoWelcome = false;
  h.peers[0].socket.terminate();
  await until(() => !h.agent.connected);
  await until(() => h.peers.length >= 3);
  assert.equal(h.provider.sessions.size, 1);
  await until(() => h.provider.sessions.size === 0, 700);
  assert.ok(h.peers.length >= 4);
  assert.equal(h.agent.connected, false);
  assert.ok(h.provider.stopped.includes(start.sessionId));
});

test('a late valid welcome clears grace and keeps sessions through the original deadline', async t => {
  const h = await harness(t, { disconnectGraceMs: 250, registrationTimeoutMs: 1000 });
  await h.result(h.send(command('start')));
  h.registration.autoWelcome = false;
  h.peers[0].socket.terminate();
  await until(() => h.peers.length === 2 && h.peers[1].messages.length > 0);
  assert.equal(h.agent.connected, false);
  h.peers[1].socket.send(JSON.stringify({ type: 'welcome', hostId: h.config.agentId }));
  await until(() => h.agent.connected);
  await delay(300);
  assert.equal(h.provider.sessions.size, 1);
});
