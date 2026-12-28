import assert from 'node:assert/strict';
import test from 'node:test';
import { StreamManager } from './scrcpy.mjs';
import { NativeEmulatorStream } from './emulator-native-stream.mjs';
import { protoBytes, protoFields } from './emulator-rtc-signaling.mjs';

function event() { const handlers = []; return { subscribe: fn => handlers.push(fn), emit: (...args) => handlers.forEach(fn => fn(...args)) }; }
const key = Buffer.from([0x10, 0, 0, 0x9d, 1, 0x2a, 0x38, 4, 0x60, 9, 42]);
const landscapeKey = Buffer.from(key);
landscapeKey.writeUInt16LE(2400, 6);
landscapeKey.writeUInt16LE(1080, 8);
const delta = Buffer.from([1, 42]);
function pngSeed(width, height) {
  const dimension = value => [128 | (value & 127), value >> 7];
  return Buffer.concat([protoBytes(1, Buffer.from([24, ...dimension(width), 32, ...dimension(height)])),
    protoBytes(4, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))]);
}
function fixture({ sdp = 'm=video 9 RTP/AVP 96\r\na=ssrc:42\r\n', ...options } = {}) {
  const messages = [], inputs = [], geometry = [], rpc = [];
  let ready, rotation = 0, failPaste = false, closed = 0;
  const answered = new Promise(resolve => { ready = resolve; });
  const track = { kind: 'video', onReceiveRtp: event() };
  const pc = { onTrack: event(), onDataChannel: event(), connectionStateChange: event(),
    iceTransports: [{ connection: {} }],
    getTransceivers: () => [{ kind: 'video', setDirection() {}, receiver: { sendRtcpPLI: async () => {} } }],
    setRemoteDescription: async () => { pc.onTrack.emit(track); }, createAnswer: async () => ({}),
    setLocalDescription: async () => {}, localDescription: { sdp: 'answer' }, addIceCandidate: async () => {}, close: async () => { closed++; } };
  const control = { client: { socket: { remoteAddress: '192.0.2.20', localAddress: '192.0.2.21' } },
    prepare: async () => ({ width: 1080, height: 2400 }),
    rpc: async (method, bytes) => {
      rpc.push({ method, bytes });
      if (method === 'getScreenshot') return Buffer.concat([protoBytes(1, protoBytes(2, Buffer.from([8, rotation]))), protoBytes(4, Buffer.from('pixel'))]);
      if (failPaste && method === 'sendKey' && bytes.includes(Buffer.from('v'))) throw new Error('paste failed');
      return Buffer.alloc(0);
    }, setGeometry: g => geometry.push(g), sendTouch: p => { inputs.push(p); return true; }, releaseInput: async () => {}, close: async () => { closed++; } };
  const signaling = { start: async receive => receive({ type: 'offer', sdp }),
    snapshot: async () => pngSeed(480, 768),
    send: async () => ready(), close: async () => { closed++; } };
  const stream = new NativeEmulatorStream({ sessionId: 'native-test', serial: 'rdf-11111111-1111-4111-8111-111111111111:5555',
    emit: message => messages.push(message), createPeer: () => pc, createSignaling: () => signaling, createTouch: () => control, ...options });
  let seq = 0;
  const frame = (timestamp = 0, data = key, ssrc = 42) => track.onReceiveRtp.emit({ header: { timestamp, sequenceNumber: seq++, marker: true, ssrc }, payload: Buffer.concat([Buffer.from([0x10]), data]) });
  return { stream, answered, pc, frame, messages, inputs, geometry, rpc, control, closed: () => closed, rotation: value => { rotation = value; }, failPaste: () => { failPaste = true; } };
}

test('native keyframe requests use video SDP before RTP and follow the video source afterwards', async () => {
  let now = 0;
  const f = fixture({ now: () => now, sdp: 'm=audio 9 RTP/AVP 111\r\na=ssrc:7 cname:audio\r\nm=video 9 RTP/AVP 96\r\na=ssrc:42 cname:video\r\n' });
  const starting = f.stream.start(); await f.answered;
  const requested = [];
  f.stream.videoReceiver.sendRtcpPLI = async ssrc => { requested.push(ssrc); };
  f.stream.requestKeyframe();
  f.frame(0, key, 74);
  await starting;
  now += 600;
  f.stream.requestKeyframe();
  assert.deepEqual(requested, [42, 74]);
  await f.stream.close();
});

test('an advertised audio track does not claim playback; missing Opus uses a stable fallback source', async () => {
  const f = fixture({ audioEnabled: true });
  const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  f.pc.onTrack.emit({ kind: 'audio', onReceiveRtp: event() });
  assert.equal(f.stream.audioAvailable, false);
  assert.equal(f.messages.some(x => x.type === 'audio-config'), false);
  f.stream.selectAudioSource(); f.stream.setAudio(true);
  f.stream.audioPacket({ header: { timestamp: 0 }, payload: Buffer.from([0xf8, 0xff, 0xfe]) });
  assert.equal(f.stream.audioAvailable, false);
  assert.equal(f.messages.some(x => x.type.startsWith('audio-')), false);
  await f.stream.close();
});

test('actual Opus packets establish native audio and precede playback with a decoder config', async () => {
  const f = fixture({ audioEnabled: true });
  const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  f.stream.audioPacket({ header: { timestamp: 0 }, payload: Buffer.from([0xf8, 0xff, 0xfe]) });
  assert.equal(f.stream.audioAvailable, true); f.stream.selectAudioSource();
  assert.equal(f.stream.audioSource, 'opus');
  assert.deepEqual(f.messages.filter(x => x.type.startsWith('audio-')).map(x => x.type), ['audio-config', 'audio-frame']);
  await f.stream.close();
});

test('the native peer opens ICE from the management interface and only to its emulator', async () => {
  const f = fixture(); let options;
  f.pc.iceTransports = [{ connection: { stunServer: ['stun.example.com', 19302], turnServer: ['turn.example.com', 3478] } }];
  f.stream.createPeer = value => { options = value; return f.pc; };
  f.pc.setLocalDescription = async () => {
    assert.equal(f.pc.iceTransports[0].connection.stunServer, undefined, 'disable default STUN before gathering');
    assert.equal(f.pc.iceTransports[0].connection.turnServer, undefined);
  };
  const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  assert.equal(options.iceLite, false); assert.deepEqual(options.iceServers, []);
  assert.deepEqual(options.iceInterfaceAddresses, { udp4: '192.0.2.21' });
  assert.equal(options.iceFilterCandidatePair({ remoteCandidate: { host: '192.0.2.20' } }), true);
  for (const host of ['192.0.2.21', '198.51.100.1', '127.0.0.1', 'attacker.example', '::1']) {
    assert.equal(options.iceFilterCandidatePair({ remoteCandidate: { host } }), false);
    assert.equal(options.iceFilterStunResponse(null, [host, 5000]), false);
  }
  assert.equal(options.iceFilterStunResponse(null, ['192.0.2.20', 5000]), true);
  await f.stream.close();
});

test('native ICE refuses to start without a connected IPv4 management socket', async () => {
  const f = fixture(); f.control.client = { socket: { remoteAddress: 'attacker.example', localAddress: '192.0.2.21' } };
  const result = f.stream.start();
  await assert.rejects(result, /invalid/i);
  assert.equal(f.closed(), 1);
});
test('connected alone is not ready: native startup waits for the first decodable keyframe', async () => {
  const f = fixture(); let ready = false;
  const starting = f.stream.start().then(() => { ready = true; });
  await f.answered; f.pc.connectionStateChange.emit('connected');
  await new Promise(resolve => setImmediate(resolve)); assert.equal(ready, false);
  f.frame(); await starting; assert.equal(ready, true);
  assert.ok(f.rpc[0].bytes.includes(Buffer.from('WakeUp')));
  assert.equal(f.messages[0].codec, 'vp8'); assert.equal(f.messages[1].type, 'video-frame');
  await f.stream.close(); assert.equal(f.closed(), 3);
});
test('codec metadata is available with video admission disabled so RTC negotiation cannot deadlock', async () => {
  const f = fixture({ canEmitVideo: () => false }); const starting = f.stream.start(); await f.answered;
  f.frame(); await starting;
  assert.deepEqual(f.messages.map(m => m.type), ['video-config']);
  await f.stream.close();
});
test('an emulator with no video frame times out and releases all native resources', async () => {
  const f = fixture({ startTimeoutMs: 20 });
  await assert.rejects(f.stream.start(), /decodable video frame/);
  assert.equal(f.closed(), 3);
});
test('closing pending startup rejects it and cannot publish late media', async () => {
  const f = fixture(); const starting = f.stream.start(); await f.answered;
  const rejected = assert.rejects(starting, /closed/); await f.stream.close(); await rejected;
  f.frame(); assert.equal(f.messages.length, 0);
});
test('native input uses native framebuffer orientation and rejects old input epochs after release', async () => {
  const f = fixture(); const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  f.rotation(3); await f.stream.touch({ action: 'down', x: 10, y: 20, pointerId: 0 });
  assert.equal(f.geometry.at(-1).rotation, 3); assert.equal(f.inputs.at(-1).width, 1080);
  const epoch = f.stream.inputEpoch; await f.stream.releaseInput();
  await assert.rejects(f.stream.input({ kind: 'key', keyCode: 3 }, epoch), /closed/);
  await f.stream.input({ kind: 'key', keyCode: 3 });
  assert.ok(f.rpc.at(-1).bytes.includes(Buffer.from('GoHome')));
  await f.stream.close();
});
test('clipboard paste releases Control even when delivery of the paste key fails', async () => {
  const f = fixture(); const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  f.rpc.length = 0;
  f.failPaste(); await assert.rejects(f.stream.input({ kind: 'text', text: 'Привет' }), /paste failed/);
  assert.equal(f.rpc[0].method, 'setClipboard');
  assert.equal(f.rpc.at(-1).bytes[1], 1); assert.equal(f.stream.controlHeld, false);
  await f.stream.close();
});

test('release waits for pending text and prevents its paste after another controller takes over', async () => {
  const f = fixture(); const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  let finish, entered, done = false;
  const enteredClipboard = new Promise(resolve => { entered = resolve; });
  const previous = f.control.rpc;
  f.control.rpc = async (...args) => { if (args[0] === 'setClipboard') { entered(); await new Promise(resolve => { finish = resolve; }); } return previous(...args); };
  const text = f.stream.input({ kind: 'text', text: 'test' }).finally(() => { done = true; });
  const rejected = assert.rejects(text, /closed/); await enteredClipboard;
  const released = f.stream.releaseInput(); assert.equal(done, false); finish();
  await released; assert.equal(done, true); await rejected;
  await f.stream.input({ kind: 'key', keyCode: 3 }); await f.stream.close();
});

test('a static screen receives one native PNG seed, then switches to the unchanged VP8 stream on redraw', async () => {
  const f = fixture(); const starting = f.stream.start(); await f.answered;
  await f.stream.snapshot(); await starting;
  assert.deepEqual(f.messages.map(m => m.type), ['video-config', 'frame']);
  assert.equal(f.messages[1].mime, 'image/png');
  assert.deepEqual([f.messages[1].width, f.messages[1].height], [480, 768]);
  f.frame(); assert.equal(f.messages.at(-1).codec, 'vp8');
  assert.equal(f.messages.filter(m => m.type === 'frame').length, 1);
  await f.stream.close();
});

test('a scaled PNG after idle uses VP8 touch coordinates and rechecks even a half turn', async t => {
  let now = 0;
  const f = fixture({ now: () => now }); t.after(() => f.stream.close());
  const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  f.stream.signaling.snapshot = async () => pngSeed(461, 1024);
  now += 1100;
  await f.stream.snapshot();
  const seed = f.messages.at(-1);
  assert.equal(seed.type, 'frame');
  assert.deepEqual([seed.width, seed.height], [1080, 2400]);
  for (const rotation of [0, 2]) {
    f.rotation(rotation);
    for (const action of ['down', 'up']) {
      await f.stream.touch({ action, pointerId: 0, x: seed.width / 2, y: seed.height / 2 });
      assert.deepEqual(f.inputs.at(-1), { action, pointerId: 0, x: 540, y: 1200, width: 1080, height: 2400 });
    }
    assert.equal(f.geometry.at(-1).rotation, rotation);
  }
  f.frame(3000, delta);
  assert.equal(f.messages.at(-1).type, 'video-frame');
  assert.equal(f.messages.at(-1).keyframe, false);
});

test('rotation drops a mismatched seed and a pending old-viewport down until fresh VP8 dimensions arrive', async t => {
  let now = 0;
  const f = fixture({ now: () => now }); t.after(() => f.stream.close());
  const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  f.stream.signaling.snapshot = async () => pngSeed(1024, 461);
  now += 1100;
  await f.stream.snapshot();
  assert.equal(f.messages.some(message => message.type === 'frame'), false);
  assert.equal(f.stream.videoConfig.width, 1080);
  const rpc = f.control.rpc;
  f.control.rpc = async (...args) => { f.rotation(1); f.frame(3000, landscapeKey); return rpc(...args); };
  await assert.rejects(f.stream.touch({ action: 'down', x: 540, y: 1200, pointerId: 0 }));
  assert.deepEqual(f.inputs, []);
  f.control.rpc = rpc;
  now += 1100;
  await f.stream.snapshot();
  const seed = f.messages.at(-1);
  assert.equal(seed.type, 'frame');
  assert.deepEqual([seed.width, seed.height], [2400, 1080]);
  await f.stream.touch({ action: 'down', pointerId: 0, x: 1200, y: 540 });
  assert.equal(f.geometry.at(-1).rotation, 1);
  assert.equal(f.inputs.at(-1).width, 2400);
});

test('a late PNG cannot overwrite a newer VP8 redraw even after the screen goes idle again', async t => {
  let now = 0;
  const f = fixture({ now: () => now }); t.after(() => f.stream.close());
  const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  now += 1100;
  let finish;
  f.stream.signaling.snapshot = () => new Promise(resolve => { finish = resolve; });
  const seed = f.stream.snapshot();
  f.frame(3000, delta);
  now += 1100;
  finish(pngSeed(461, 1024)); await seed;
  assert.equal(f.messages.at(-1).type, 'video-frame');
  assert.equal(f.messages.at(-1).keyframe, false);
});

test('a new viewer asks for a PLI without interrupting existing deltas, while source loss still requires a keyframe', async t => {
  let allowed = true;
  const f = fixture({ canEmitVideo: () => allowed }); t.after(() => f.stream.close());
  const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  const requests = [];
  f.stream.videoReceiver.sendRtcpPLI = async ssrc => { requests.push(ssrc); };
  f.stream.resendConfig(true);
  f.frame(3000, delta);
  assert.deepEqual(requests, [42]);
  assert.equal(f.messages.at(-1).keyframe, false);
  allowed = false;
  f.frame(6000, delta);
  allowed = true;
  f.stream.resendConfig(true);
  const count = f.messages.length;
  f.frame(9000, delta);
  assert.equal(f.messages.length, count);
  f.frame(12000);
  assert.equal(f.messages.at(-1).keyframe, true);
});

test('a stale touch is rejected if the orientation sample consumes its deadline', async () => {
  let now = 1000;
  const f = fixture({ now: () => now });
  const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  const rpc = f.control.rpc;
  f.control.rpc = (...args) => { now += 60; return rpc(...args); };
  await assert.rejects(f.stream.touch({ action: 'down', x: 10, y: 20, pointerId: 0, inputDeadline: 1050 }));
  assert.equal(f.inputs.length, 0);
  await f.stream.close();
});

test('release cannot deliver a queued touch after its previous controller was revoked', async () => {
  const f = fixture(); const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  const down = f.stream.touch({ action: 'down', x: 10, y: 20, pointerId: 0 });
  const rejected = assert.rejects(down, /closed/); await f.stream.releaseInput(); await rejected;
  assert.equal(f.inputs.length, 0); await f.stream.close();
});

test('native OK is DPAD center rather than Enter, while navigation and normal Enter remain distinct', async () => {
  const f = fixture(); const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  try {
    await f.stream.input({ kind: 'key', keyCode: 23 });
    let sent = protoFields(f.rpc.at(-1).bytes);
    assert.equal(f.rpc.at(-1).method, 'sendKey');
    assert.equal(sent.get(1), 1, 'evdev code type');
    assert.equal(sent.get(2), 2, 'complete press and release');
    assert.equal(sent.get(3), 232, 'Goldfish qwerty maps scancode 232 to Android DPAD_CENTER');
    assert.equal(sent.has(4), false, 'no W3C Enter overriding the hardware code');
    for (const [keyCode, name] of [[19, 'ArrowUp'], [20, 'ArrowDown'], [21, 'ArrowLeft'], [22, 'ArrowRight'], [66, 'Enter'], [4, 'GoBack'], [3, 'GoHome']]) {
      await f.stream.input({ kind: 'key', keyCode });
      sent = protoFields(f.rpc.at(-1).bytes);
      assert.equal(sent.get(4).toString(), name);
      assert.equal(sent.get(2), 2);
    }
  } finally { await f.stream.close(); }
});

test('native volume mute uses the exact Android keycode fallback instead of a different W3C key', async () => {
  const f = fixture(); const starting = f.stream.start(); await f.answered; f.frame(); await starting;
  try {
    const calls = []; const manager = new StreamManager({ adb: { input: (...args) => { calls.push(args); return { ok: true }; } }, serverPath: '/unused', emit: () => {} });
    manager.streams.set('native-test', f.stream);
    const input = { kind: 'key', keyCode: 164 };
    assert.equal(f.stream.canInput(input), false);
    assert.equal(manager.realtimeInput('native-test', f.stream.serial, input), null);
    await manager.input('native-test', f.stream.serial, input);
    assert.deepEqual(calls, [[f.stream.serial, input]]);
  } finally { await f.stream.close(); }
});

test('printable key presses bypass the Android clipboard and Unicode uses a single ordered paste', async () => {
  const f = fixture(); const opening = f.stream.start(); await f.answered; f.frame(); await opening;
  const texts = ['Привет, Ёж!', 'Ы', 'ё', '123', '👍', '😀'.repeat(500), ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32))];
  for (const text of texts) {
    f.rpc.length = 0;
    await f.stream.input({ kind: 'text', text });
    if (/^[ -~]$/.test(text)) {
      assert.deepEqual(f.rpc.map(r => r.method), ['sendKey']);
      assert.equal(protoFields(f.rpc[0].bytes).get(4).toString(), text);
    } else {
      assert.deepEqual(f.rpc.map(r => r.method), ['setClipboard', 'sendKey', 'sendKey', 'sendKey']);
      assert.equal(protoFields(f.rpc[0].bytes).get(1).toString(), text);
      assert.deepEqual(f.rpc.slice(1).map(r => protoFields(r.bytes).get(4).toString()), ['Control', 'v', 'Control']);
      assert.deepEqual(f.rpc.slice(1).map(r => protoFields(r.bytes).get(2)), [0, 2, 1]);
      assert.equal(f.stream.controlHeld, false);
    }
  }
  for (const [keyCode, key] of [[67, 'Backspace'], [112, 'Delete'], [66, 'Enter']]) {
    assert.equal(f.stream.canInput({ kind: 'key', keyCode }), true);
    await f.stream.input({ kind: 'key', keyCode });
    assert.equal(protoFields(f.rpc.at(-1).bytes).get(4).toString(), key);
  }
  const count = f.rpc.length;
  await assert.rejects(f.stream.input({ kind: 'text', text: 'Б', inputDeadline: 0 }));
  await f.stream.close();
  await assert.rejects(f.stream.input({ kind: 'text', text: 'ё' }));
  assert.equal(f.rpc.length, count);
});

test('a clipboard update finishing after its deadline cannot press paste or hold Ctrl', async () => {
  let now = 10;
  const f = fixture({ now: () => now });
  const opening = f.stream.start(); await f.answered; f.frame(); await opening;
  f.rpc.length = 0;
  const rpc = f.control.rpc;
  f.control.rpc = async (method, bytes) => {
    if (method === 'setClipboard') now = 100;
    return rpc(method, bytes);
  };
  await assert.rejects(f.stream.input({ kind: 'text', text: 'Ю', inputDeadline: 100 }));
  assert.deepEqual(f.rpc.map(x => x.method), ['setClipboard']);
  assert.ok(!f.stream.controlHeld);
  await f.stream.close();
});

test('expiry while pressing Ctrl skips V and still releases the modifier', async () => {
  let now = 50;
  const f = fixture({ now: () => now });
  const opening = f.stream.start(); await f.answered; f.frame(); await opening;
  f.rpc.length = 0;
  const rpc = f.control.rpc;
  f.control.rpc = async (method, bytes) => {
    if (method === 'sendKey') now = 100;
    return rpc(method, bytes);
  };
  await assert.rejects(f.stream.input({ kind: 'text', text: 'Ю', inputDeadline: 100 }));
  assert.deepEqual(f.rpc.map(x => x.method), ['setClipboard', 'sendKey', 'sendKey']);
  assert.deepEqual(f.rpc.slice(1).map(x => protoFields(x.bytes).get(4).toString()), ['Control', 'Control']);
  assert.deepEqual(f.rpc.slice(1).map(x => protoFields(x.bytes).get(2)), [0, 1]);
  assert.equal(f.stream.controlHeld, false);
  await f.stream.close();
});
