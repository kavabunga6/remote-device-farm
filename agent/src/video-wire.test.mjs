import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeVideoFrame, decodeVideoFrame, legacyVideoJson } from './video-wire.mjs';

const sessionId = 'cbd55091-aaaa-4bbb-8ccc-000000000001';
const generation = 'cbd55091-aaaa-4bbb-8ccc-000000000002';
const frame = { type: 'video-frame', sessionId, data: Buffer.from([0, 0, 1, 0x65, 0xff]), timestamp: 2 ** 41 + 5 };

test('H264 and VP8 preserve capture identity and timestamps across binary and JSON relay', () => {
  for (const codec of ['h264', 'vp8']) for (const keyframe of [true, false]) for (const tag of [undefined, generation]) {
    const message = { ...frame, codec, keyframe, generation: tag };
    const packet = encodeVideoFrame(message);
    const decoded = decodeVideoFrame(packet);
    assert.deepEqual(decoded, message);
    assert.equal(encodeVideoFrame(decoded), packet);
    assert.deepEqual(encodeVideoFrame(JSON.parse(legacyVideoJson(decoded))), packet);
  }
});

test('unknown, oversized, truncated and corrupt packets cannot become video or commands', () => {
  const valid = { ...frame, codec: 'h264', keyframe: true, generation };
  for (const patch of [{ type: 'input' }, { sessionId: 's' }, { generation: {} }, { timestamp: -1 }, { codec: 'pcm' },
    { keyframe: 1 }, { timestamp: 1.5 }, { data: Buffer.alloc(0) }, { data: Buffer.alloc(9_000_001) }]) {
    assert.equal(encodeVideoFrame({ ...valid, ...patch }), undefined);
  }
  const packet = encodeVideoFrame(valid);
  for (const length of [0, 1, 49, 50, 84, 85]) assert.equal(decodeVideoFrame(packet.subarray(0, length)), undefined);
  for (const position of [0, 4, 5, 13, 49]) {
    const corrupt = Buffer.from(packet); corrupt[position] = 255;
    assert.equal(decodeVideoFrame(corrupt), undefined);
  }
});
