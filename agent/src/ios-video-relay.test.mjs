import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { keyframeSchedule } from './ios-keyframes.mjs';
import { iosMediaCommand } from './ios-media.mjs';
import { IOS_BINARY, IOS_CHUNK_BYTES, IOS_READ_AHEAD, decodeIosReply, encodeIosReply } from './ios-video-relay.mjs';

test('binary replies require an explicit iOS read, a valid RPC ID and a bounded payload', () => {
  const id = randomUUID();
  const read = { action: 'ios-media-read', id, params: { transport: IOS_BINARY } };
  const result = { data: Buffer.alloc(IOS_CHUNK_BYTES, 0x80) };
  const wire = encodeIosReply(read, result);
  assert.deepEqual(decodeIosReply(wire), { id, data: result.data });
  assert.equal(encodeIosReply({ ...read, action: 'ios-control' }, result), undefined);
  assert.equal(encodeIosReply({ ...read, params: {} }, result), undefined);
  assert.equal(encodeIosReply(read, { data: 'legacy' }), undefined);
  assert.equal(decodeIosReply(wire.subarray(0, 40)), undefined);
  assert.equal(decodeIosReply(Buffer.concat([wire, Buffer.of(0)])), undefined);
  assert.throws(() => encodeIosReply(read, { data: Buffer.alloc(0) }));
  assert.throws(() => encodeIosReply({ ...read, id: 'invalid' }, result));
  wire[4] = 0xff;
  assert.equal(decodeIosReply(wire), undefined);
});

test('one capture negotiates binary reads per viewer and switches MP4 cadence only while needed', async () => {
  const entry = { slot: { udid: 'lease' }, controller: new AbortController(), operations: new Set() };
  const fragments = new PassThrough({ objectMode: true });
  const audience = [];
  let deliver;
  const runtime = { startMedia(_slot, _signal, _socket, push) {
    deliver = push;
    return { fragments, nativeFrames: true, audience: (...args) => audience.push(args),
      stop: () => fragments.destroy(), closed: Promise.resolve() };
  } };
  const cmd = (name, args) => iosMediaCommand(entry, 'ios-media-' + name, args, runtime);
  try {
    const fast = await cmd('open', { format: 'h264', transport: IOS_BINARY });
    const slow = await cmd('open', { format: 'h264' });
    const recorder = await cmd('open', { transport: IOS_BINARY });
    assert.equal(fast.transport, IOS_BINARY);
    assert.equal(fast.readAhead, IOS_READ_AHEAD);
    assert.equal(slow.transport, undefined);
    assert.equal(slow.readAhead, 3);
    assert.equal(recorder.transport, undefined);
    await cmd('close', recorder);
    assert.deepEqual(audience, [[false, false], [false, true], [true, true], [false, false]]);
    await assert.rejects(cmd('read', { reader: fast.reader }), /Invalid media request/);
    const reads = Array.from({ length: IOS_READ_AHEAD }, () => cmd('read', fast));
    await assert.rejects(cmd('read', fast), /Invalid media request/);
    for (let i = 0; i < reads.length; i++) {
      const expected = Buffer.of(i);
      deliver(expected, i === 0);
      assert.deepEqual((await reads[i]).data, expected);
      assert.equal((await cmd('read', slow)).data, expected.toString('base64'));
    }
  } finally { entry.controller.abort(); await Promise.all([...entry.operations]); }
});

test('keyframes respond to joins, motion and MP4 subscribers without flooding an idle link', () => {
  let time = 0;
  const requests = [];
  const schedule = keyframeSchedule(() => requests.push(time), () => time);
  schedule.tick();
  schedule.update('l');
  schedule.frame(true);
  for (time = 50; time <= 1050; time += 50) schedule.tick();
  assert.deepEqual(requests, [0, 1050]);
  schedule.frame(true);
  schedule.update('LLL');
  time = 1850; schedule.tick(); schedule.frame(true);
  assert.deepEqual(requests, [0, 1050, 1850]);
  for (time = 1900; time <= 2500; time += 50) { schedule.frame(false); schedule.tick(); }
  assert.equal(requests.at(-1), 1850); // Active deltas need no early keyframe.
  time = 2550; schedule.frame(true);
  schedule.update('m');
  time = 2800; schedule.tick(); schedule.frame(true);
  assert.equal(requests.at(-1), 2800);
  schedule.update('l');
  time = 3050; schedule.tick();
  assert.equal(requests.at(-1), 2800);
});

test('silent video during input requests a bounded refresh without changing recording cadence', () => {
  let time = 0;
  const requests = [];
  const schedule = keyframeSchedule(() => requests.push(time), () => time);
  schedule.update('l');
  schedule.frame(true);
  time = 300; schedule.update('t');
  time = 450; schedule.update('t');
  assert.deepEqual(requests, [0]);
  time = 550; schedule.tick(); schedule.frame(true);
  time = 750; schedule.update('t');
  time = 950; schedule.tick();
  assert.deepEqual(requests, [0, 550]);
  time = 1250; schedule.tick(); // Lost contact, no forced refresh.
  assert.deepEqual(requests, [0, 550]);
  schedule.update('mt');
  schedule.frame(true);
  time = 1500; schedule.frame(false); schedule.tick();
  assert.deepEqual(requests, [0, 550, 1250, 1500]);
});

test('a moving finger defers the idle IDR while fresh deltas arrive', () => {
  let time = 0;
  const requests = [];
  const schedule = keyframeSchedule(() => requests.push(time), () => time);
  schedule.update('l');
  schedule.frame(true);
  for (time = 1000; time <= 1900; time += 50) {
    schedule.update('t');
    schedule.frame(false);
    schedule.tick();
  }
  assert.deepEqual(requests, [0, 1900]);
});
