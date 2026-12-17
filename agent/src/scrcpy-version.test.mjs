import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scrcpyServerArgs, RESET_VIDEO_CONTROL_MESSAGE } from './scrcpy-protocol.mjs';

test('the v5.1 server pin and both launch modes agree', () => {
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^ARG SCRCPY_VERSION=5\.1$/m);
  assert.match(dockerfile, /^ARG SCRCPY_SHA256=7adb82c9634e015df3b34d7eef44a2a0fde4cd2a5d302a886e438e47f15c1739$/m);
  for (const audioOnly of [false, true]) {
    const args = scrcpyServerArgs('serial', '/data/local/tmp/test-scrcpy.jar', 42, 'opus', audioOnly);
    assert.deepEqual(args.slice(2, 8), ['shell', 'CLASSPATH=/data/local/tmp/test-scrcpy.jar', 'app_process', '/',
      'com.genymobile.scrcpy.Server', '5.1']);
    assert.ok(args.includes('tunnel_forward=true'));
    assert.equal(args.includes('video=false'), audioOnly);
  }
  assert.equal(RESET_VIDEO_CONTROL_MESSAGE.toString('hex'), '11');
});
