import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import test from 'node:test';
import type WebSocket from 'ws';
import type { Session } from '../src/http-common.js';
import { attachIosTouchSocket } from '../src/ios-touch-socket.js';
import type { ServerContext } from '../src/server-context.js';

test('a live drag coalesces waiting moves, preserves release, and checks access before the next contact', async () => {
  const session = { id: 'ios-test', ownerId: 'owner', hostId: 'mac', deviceId: 'device',
    state: 'running', deviceKind: 'ios-simulator', capabilities: ['touch'] } as Session;
  const socket = Object.assign(new EventEmitter(), {
    send(value: string) { this.emit('sent', value); },
    close() { this.emit('close'); },
  });
  const user = { id: 'owner', permissions: ['sessions.view', 'sessions.control'] };
  const delivered: [string, number][] = [];
  const down = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const firstMove = Promise.withResolvers<void>();
  const secondMove = Promise.withResolvers<void>();
  const allowMoves = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const context = {
    auth: { authenticate: async () => ({ user }) }, ownedSession: async () => session,
    activity: { touch() {} },
    hub: { async command(_host: string, _id: string, _command: string, event: { phase: string; x: number }) {
      delivered.push([event.phase, event.x]);
      if (event.phase === 'down') { down.resolve(); await release.promise; }
      if (event.phase === 'move') {
        (event.x === 0.6 ? firstMove : secondMove).resolve();
        await allowMoves.promise;
      }
      if (event.phase === 'up') done.resolve();
      return { available: true };
    } },
  };
  const ready = once(socket, 'sent');
  attachIosTouchSocket(socket as unknown as WebSocket, context as unknown as ServerContext, {} as IncomingMessage, user.id, session);
  assert.deepEqual(await ready, ['ready']);
  function finger(phase: string, x: number) {
    socket.emit('message', Buffer.from(JSON.stringify({ action: 'touch', phase,
      gestureId: 'c8888888-8888-4888-8888-888888888888', x, y: 0.5 })), false);
  }
  finger('down', 0);
  await down.promise;
  finger('move', 0.3);
  finger('move', 0.6);
  // First movement is sent while down is still awaiting its acknowledgement.
  await Promise.race([firstMove.promise, new Promise<void>((_, reject) =>
    setImmediate(() => reject(Error('First move blocked on down'))))]);
  finger('move', 0.75);
  await secondMove.promise;
  finger('move', 0.8);
  finger('move', 0.9);
  finger('up', 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered, [['down', 0], ['move', 0.6], ['move', 0.75]]);
  allowMoves.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered.at(-1)?.[0], 'move');
  release.resolve();
  await done.promise;
  user.permissions = ['sessions.view'];
  const closed = once(socket, 'close');
  finger('down', 0);
  await closed;
  assert.deepEqual(delivered, [['down', 0], ['move', 0.6], ['move', 0.75], ['move', 0.9], ['up', 1]]);
});

for (const end of ['interrupted', 'revoked', 'released']) {
  test(`touch heartbeat and outstanding landscape contact on disconnect: ${end}`, async () => {
    const session = { id: 'ios-test', ownerId: 'owner', hostId: 'mac', deviceId: 'phone',
      state: 'running', deviceKind: 'ios-simulator', capabilities: ['touch'] } as Session;
    const user = { id: 'owner', permissions: ['sessions.view', 'sessions.control'] };
    const delivered: unknown[] = [];
    const replies: string[] = [];
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1, send(value: string) { replies.push(value); },
      close() { this.emit('close'); }, ping() {},
    });
    const context = {
      auth: { authenticate: async () => ({ user }) }, ownedSession: async () => session,
      activity: { touch() {} },
      hub: { async command(_host: string, _id: string, _cmd: string, input: unknown) {
        delivered.push(input);
        return { available: true };
      } },
    };
    attachIosTouchSocket(socket as unknown as WebSocket, context as unknown as ServerContext,
      { url: '/stream?transport=ios-touch&heartbeat=1' } as IncomingMessage, user.id, session);
    const tick = () => new Promise(resolve => setImmediate(resolve));
    await tick();
    socket.emit('pong');
    assert.deepEqual(replies, ['ready:heartbeat', 'alive']);
    const finger = { action: 'touch', gestureId: 'c8888888-8888-4888-8888-888888888888', x: 0.3, y: 0.7 };
    const down = { ...finger, phase: 'down', landscape: true };
    const up = { ...finger, phase: 'up' };
    socket.emit('message', Buffer.from(JSON.stringify(down)), false);
    await tick();
    if (end === 'revoked') user.permissions = ['sessions.view'];
    if (end === 'released') socket.emit('message', Buffer.from(JSON.stringify(up)), false);
    await tick();
    socket.close();
    await tick();
    assert.equal(socket.listenerCount('pong'), 0);
    assert.deepEqual(delivered, end === 'revoked' ? [down] : [down, up]);
  });
}
