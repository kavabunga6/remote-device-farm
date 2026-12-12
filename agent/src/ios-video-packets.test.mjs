import assert from 'node:assert/strict';
import test from 'node:test';
import { mp4Length, nativeLength, videoPackets } from './ios-video-packets.mjs';

for (const length of [mp4Length, nativeLength]) {
  test(`${length.name} preserves fragmented headers, consecutive packets and incomplete input`, async () => {
    const first = Buffer.alloc(25, 4), second = Buffer.alloc(51, 2);
    first.writeUInt32BE(length === nativeLength ? 0x8000000d : first.length);
    second.writeUInt32BE(length === nativeLength ? 39 : second.length);
    const whole = Buffer.concat([first, second]);
    for (let split = 0; split <= whole.length; split++) {
      const pieces = [whole.subarray(0, split), whole.subarray(split)];
      assert.deepEqual(await Array.fromAsync(videoPackets(pieces, length)), [first, second]);
    }
    const bytes = [...whole].map(b => Buffer.of(b));
    assert.deepEqual(await Array.fromAsync(videoPackets(bytes, length)), [first, second]);
    await assert.rejects(Array.fromAsync(videoPackets([whole.subarray(0, 27)], length)), /Truncated/);
    await assert.rejects(Array.fromAsync(videoPackets([whole.subarray(0, 46)], length)), /Truncated/);
    for (const invalid of [Buffer.alloc(4), Buffer.alloc(4, 255)]) {
      await assert.rejects(Array.fromAsync(videoPackets([invalid], length)), /Invalid/);
    }
  });
}
