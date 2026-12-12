import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { connectIosPointer } from './ios-companion.mjs';

test('losing a viewer after dispatch drains the reply and preserves the lease pointer for release', async () => {
  const lease = new AbortController();
  const request = new AbortController();
  const child = Object.assign(new EventEmitter(), {
    pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), kills: 0,
    kill() { this.kills++; this.emit('close'); },
  });
  const start = connectIosPointer(child, lease.signal);
  child.stdout.write('ok\n');
  const pointer = await start;
  const down = pointer.send({ phase: 'down' }, request.signal);
  request.abort();
  assert.equal(child.kills, 0);
  child.stdout.write('ok\n');
  assert.equal(await down, true);
  await assert.rejects(pointer.send({ phase: 'move' }, request.signal), { name: 'AbortError' });
  const up = pointer.send({ phase: 'up' }, lease.signal);
  child.stdout.write('ok\n');
  assert.equal(await up, true);
  assert.deepEqual(child.stdin.read().toString().trim().split('\n').map(l => JSON.parse(l).phase), ['down', 'up']);
  const inFlight = pointer.send({ phase: 'down' }, lease.signal);
  lease.abort();
  await assert.rejects(inFlight, /pointer service stopped/);
  await pointer.closed;
  assert.equal(child.kills, 1);
});
