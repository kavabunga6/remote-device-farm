import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { encodeTextInput } from './scrcpy-protocol.mjs';
import { InputGate } from './input-gate.mjs';
import { ScrcpyStream } from './scrcpy-stream.mjs';

const receipt = message => Buffer.concat([Buffer.of(1), message.subarray(1, 9)]);

function channel() {
  const stream = new ScrcpyStream({ sessionId: 'live', serial: 'local', adb: {}, emit: assert.fail });
  const writes = [];
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false, writableLength: 0, write: bytes => writes.push(bytes),
    destroy(error) {
      if (this.destroyed) return;
      this.destroyed = true;
      if (error) this.emit('error', error);
      this.emit('close');
    },
  });
  stream.bindControl(socket);
  return { stream, writes, socket };
}

test('live typing preserves every UTF-8 code point in one acknowledged paste and never requests clipboard contents', async () => {
  const { stream, writes, socket } = channel();
  let sequence = 0n;
  const corpus = ['Привет', 'ё', '🙂', 'ё'.repeat(1000), '中'.repeat(1000), '👋'.repeat(500), ' ', '0', 'hello!'];
  let seed = 0x81060;
  const rand = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0);
  const alphabet = Array.from('еЁжЯ¿!Ω- 29中☺😀');
  for (let i = 0; i < 120; i++) {
    corpus.push(Array.from({ length: 1 + rand() % 490 }, () => alphabet[rand() % alphabet.length]).join(''));
  }
  for (const text of corpus) {
    const result = stream.input({ kind: 'text', text });
    assert.equal(writes.length, 1);
    const msg = writes.shift();
    if (/^[ -~]+$/.test(text)) {
      assert.deepEqual(msg, encodeTextInput(text));
    } else {
      assert.equal(msg[0], 9);
      assert.equal(msg.readBigUInt64BE(1), ++sequence);
      // A receipt can be fragmented at any byte boundary.
      const ack = receipt(msg);
      const split = 1 + rand() % 8;
      socket.emit('data', ack.subarray(0, split));
      assert.equal(stream.control.pastePending, true);
      socket.emit('data', ack.subarray(split));
      assert.equal(msg[9], 1);
      assert.equal(msg.readUInt32BE(10), Buffer.byteLength(text));
      assert.equal(msg.subarray(14).toString(), text);
    }
    assert.deepEqual(await result, { ok: true });
  }
  for (const text of ['а'.repeat(1001), 'а\nб', 'а\r', 'а\0', null, 33]) {
    assert.throws(() => stream.input({ kind: 'text', text }));
    assert.equal(writes.length, 0);
  }
  stream.controlSocket.writableLength = 100000;
  assert.throws(() => stream.input({ kind: 'text', text: 'остановка' }));
  assert.equal(writes.length, 0);
});

test('a late, malformed, missing or rejected receipt cannot acknowledge another paste or cause a retry', async () => {
  for (const reason of ['old', 'type', 'oversize', 'disconnect', 'timeout']) {
    const { stream, writes, socket } = channel();
    const params = { kind: 'text', text: 'тест' };
    const accepted = stream.input(params);
    const first = receipt(writes[0]);
    socket.emit('data', first);
    await accepted;
    const pending = stream.input(params);
    const failed = assert.rejects(pending, error => !error.message.includes(params.text));
    assert.throws(() => stream.input(params), /congested/);
    const ack = receipt(writes[1]);
    if (reason === 'old') socket.emit('data', first);
    if (reason === 'type') socket.emit('data', Buffer.alloc(9));
    if (reason === 'oversize') socket.emit('data', Buffer.alloc(10));
    if (reason === 'disconnect') socket.destroy();
    await failed;
    assert.equal(socket.destroyed, true);
    assert.equal(stream.control.controlReader.waiting.length, 0);
    socket.emit('data', ack);
    assert.throws(() => stream.input(params));
    assert.equal(writes.length, 2);
    await stream.close();
  }
});

test('a failed text command cancels queued Enter on that epoch before the server replies, even if contact reset fails', async () => {
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '22222222-2222-4222-8222-222222222222';
  for (const reason of ['lost', 'malformed', 'partial', 'expired']) {
    const { stream, writes, socket } = channel();
    let now = 0, resets = 0;
    const gate = new InputGate({ now: () => now, releaseInput: async () => {
      resets++;
      if (reason === 'lost') throw new Error('device lost');
    } });
    gate.open('s', a);
    gate.open('s', b);
    const delivered = [];
    if (reason === 'partial') socket.write = msg => { writes.push(msg); throw new Error('partial write'); };
    const pending = gate.dispatch('s', { epoch: a, seq: 1, deadline: 1200 }, { kind: 'text', text: 'тест' },
      (fresh, params) => stream.input(params));
    const key = (epoch, seq) => gate.dispatch('s', { epoch, seq, deadline: now + 1400 },
      { kind: 'key', keyCode: 66 }, () => delivered.push(epoch));
    const rejected = Promise.all([assert.rejects(pending), assert.rejects(key(a, 2), { code: 'input_closed' })]);
    const other = key(b, 1);
    if (reason === 'expired') now = 1210;
    await new Promise(resolve => setImmediate(resolve));
    if (reason === 'lost') socket.destroy();
    if (reason === 'malformed') socket.emit('data', Buffer.alloc(9));
    await Promise.all([rejected, other]);
    assert.deepEqual(delivered, [b]);
    assert.equal(writes.length, reason === 'expired' ? 0 : 1);
    assert.equal(resets, reason === 'expired' ? 0 : 1);
    assert.throws(() => key(a, 3), { code: 'input_closed' });
    await gate.disconnect();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(gate.sessions.size, 0);
    await gate.disposeSession('s');
    await stream.close();
  }
});
