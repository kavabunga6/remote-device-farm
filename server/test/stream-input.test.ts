import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { Pool } from 'pg';
import { canSelectScrcpy } from '../src/session-access.js';
import { attachRtcSignaling } from '../src/rtc-signaling.js';
import { AgentHub } from '../src/agent.js';
import { inputParams } from '../src/http-common.js';
import { AgentStreams } from '../src/agent-streams.js';
import { encodeVideoFrame, decodeVideoFrame, VIDEO_PROTOCOL } from '../../agent/src/video-wire.mjs';
import { readInputMetadata, streamHeartbeat } from '../src/stream-input.js';
const EPOCH = '11111111-1111-4111-8111-111111111111';
class Socket extends EventEmitter {
  readyState = WebSocket.OPEN as number;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  pings = 0;
  send(value: string) { this.sent.push(JSON.parse(value)); }
  ping() { this.pings++; }
  close() { if (this.readyState !== WebSocket.CLOSED) { this.readyState = WebSocket.CLOSED; this.emit('close'); } }
  terminate() { this.close(); }
  get ws() { return this as unknown as WebSocket; }
}

test('input metadata rejects old connection, replay, expired and unbounded deadlines', () => {
  const valid = { epoch: EPOCH, seq: 2, deadline: 11000 };
  assert.deepEqual(readInputMetadata(valid, EPOCH, 1, 10000), valid);
  assert.throws(() => readInputMetadata(valid, EPOCH, 2, 10000), /already received/);
  assert.throws(() => readInputMetadata({ ...valid, epoch: 'old' }, EPOCH, 1, 10000), /another connection/);
  assert.throws(() => readInputMetadata({ ...valid, deadline: 10000 }, EPOCH, 1, 10000), /expired/);
  assert.throws(() => readInputMetadata({ ...valid, deadline: 999999 }, EPOCH, 1, 10000), /expired/);
});

test('heartbeat detects half-open socket; valid pong extends liveness', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 10000;
  const socket = new Socket();
  const handle = streamHeartbeat(socket.ws, { intervalMs: 2000, timeoutMs: 8000, now: () => now });
  assert.equal(handle({ type: 'ping', id: 'heartbeat-1' }), true);
  assert.deepEqual(socket.sent, [{ type: 'pong', id: 'heartbeat-1', serverTime: 10000 }]);
  now += 6000; t.mock.timers.tick(2000);
  assert.equal(socket.readyState, WebSocket.OPEN);
  socket.emit('pong');
  now += 6000; t.mock.timers.tick(2000);
  assert.equal(socket.readyState, WebSocket.OPEN);
  now += 2000; t.mock.timers.tick(2000);
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

function hubFixture() {
  const hub = new AgentHub({} as Pool);
  const commands: Array<{ action: string; params: Record<string, unknown>; input?: Record<string, unknown> }> = [];
  hub.command = async (_host, _session, action, params, _timeout, input) => {
    commands.push({ action, params, input });
    return action === 'input-open' ? { agentTime: Date.now() - 2000 } : {};
  };
  hub.hasAgent = () => true;
  return { hub, commands };
}

test('stream limits survive viewer churn, transport switches and agent recovery without leaking across sessions', async () => {
  const { hub, commands } = hubFixture();
  try {
    for (const streamMaxSize of [undefined, 0, 720, 960, 1280, 1600, 1920, 2400]) {
      const expected = streamMaxSize === undefined ? {} : { streamMaxSize };
      const a = new Socket(), b = new Socket();
      const checkpoint = commands.length;
      hub.addViewer('s', 'h', a.ws, undefined, false, streamMaxSize);
      hub.setViewerTransport(a.ws, 'webrtc');
      hub.addViewer('s', 'h', b.ws, undefined, false, streamMaxSize);
      a.close();
      hub.refreshStream('s', 'h');
      b.close();
      const starts = commands.slice(checkpoint).filter(c => c.action === 'stream-start');
      assert.equal(starts.length, 6);
      for (const { params } of starts) {
        const { relayMedia, ...options } = params;
        assert.deepEqual(options, expected);
      }
    }
  } finally { await hub.dispose(); }
});

test('touch viewport requires two bounded dimensions and strictly interior coordinates', () => {
  const touch = { kind: 'touch', action: 'move', pointerId: 0, x: 0, y: 0 };
  const reject = (fields: object) => assert.throws(() => inputParams({ ...touch, ...fields }), { status: 400, code: 'invalid_input' });
  assert.deepEqual(inputParams({ ...touch, x: 8192 }), { ...touch, x: 8192 });
  for (const width of [2, 720, 1080, 2400, 8192]) {
    const viewport = { viewportWidth: width, viewportHeight: 8194 - width };
    const corner = { ...touch, ...viewport, x: width - 1, y: viewport.viewportHeight - 1 };
    assert.deepEqual(inputParams(corner), corner);
    reject({ viewportWidth: width });
    reject({ viewportHeight: width });
    reject({ ...viewport, x: width });
    reject({ ...viewport, y: viewport.viewportHeight });
    for (const invalid of [-1, 0, 1, 2.5, 8193, null, false, '1080', [1080], Infinity, NaN]) {
      reject({ ...viewport, viewportWidth: invalid });
      reject({ ...viewport, viewportHeight: invalid });
    }
    for (const invalid of [-1, 1.5, '1', null, false]) {
      reject({ ...viewport, x: invalid });
      reject({ ...viewport, y: invalid });
    }
  }
});

test('each streamed touch keeps its source frame dimensions through resizing and rotation', async () => {
  const { hub, commands } = hubFixture();
  const socket = new Socket();
  try {
    const { inputEpoch } = await hub.openInput('s', 'h', socket.ws);
    let seq = 0;
    for (const [action, viewportWidth, viewportHeight] of [
      ['down', 1080, 2400], ['move', 576, 1280], ['move', 1280, 576], ['up', 2400, 1080],
    ] as const) {
      const touch = { kind: 'touch', action, pointerId: 0, x: viewportWidth - 1, y: viewportHeight - 1, viewportWidth, viewportHeight };
      const message = { type: 'input', epoch: inputEpoch, seq: ++seq, deadline: Date.now() + 1000, ...touch };
      await hub.input('s', 'h', socket.ws, message, inputParams(message));
      const sent = commands.at(-1)!;
      assert.equal(sent.action, 'input');
      assert.deepEqual(sent.params, touch);
      assert.equal(sent.input?.seq, seq);
    }
  } finally { socket.close(); await hub.dispose(); }
});

test('disconnect releases only its input epoch even with a remaining spectator', async () => {
  const { hub, commands } = hubFixture();
  const controller = new Socket(), spectator = new Socket();
  const ready = await hub.openInput('s', 'h', controller.ws);
  hub.addViewer('s', 'h', controller.ws, ready);
  hub.addViewer('s', 'h', spectator.ws);
  await hub.input('s', 'h', controller.ws, { epoch: ready.inputEpoch, seq: 1, deadline: Date.now() + 1000 }, { kind: 'key', keyCode: 4 });
  const sent = commands.find(item => item.action === 'input')!;
  assert.ok(Number(sent.input?.deadline) < Date.now() - 500, 'deadline converted conservatively to the agent clock');
  await assert.rejects(hub.input('s', 'h', controller.ws, { epoch: ready.inputEpoch, seq: 1, deadline: Date.now() + 1000 }, {}), /already received/);
  assert.deepEqual(commands.filter(item => item.action === 'input-release').map(item => item.params.epoch), [ready.inputEpoch], 'rejecting input releases immediately, before browser disconnect');
  controller.close();
  assert.equal(spectator.readyState, WebSocket.OPEN);
  assert.deepEqual(commands.filter(item => item.action === 'input-release').map(item => item.params.epoch), [ready.inputEpoch]);
  assert.equal(commands.some(item => item.action === 'stream-stop'), false);
  await assert.rejects(hub.input('s', 'h', controller.ws, { epoch: ready.inputEpoch, seq: 2, deadline: Date.now() + 1000 }, {}), /closed/);
  await hub.dispose();
});

test('only an authorized owner or administrator can request a session-wide scrcpy switch', async () => {
  for (const access of ['owner', 'admin', 'view', 'control'] as const) {
    for (const controller of [false, true]) {
      const { hub, commands } = hubFixture();
      const socket = new Socket();
      const ready = controller ? await hub.openInput('s', 'h', socket.ws) : undefined;
      hub.addViewer('s', 'h', socket.ws, ready, canSelectScrcpy(access));
      assert.equal(commands.at(-1)?.params.source,
        controller && (access === 'owner' || access === 'admin') ? 'scrcpy' : undefined);
      hub.refreshStream('s', 'h');
      assert.equal(commands.at(-1)?.params.source, undefined, 'refresh must not request another switch');
      socket.close();
      await hub.dispose();
    }
  }
});

test('direct RTC policy and the ability to select scrcpy are independent and fail closed', async () => {
  for (const canSelect of [undefined, false, true, 'true']) {
    for (const available of [false, true]) {
      for (const allowScrcpy of [false, true]) {
        const { hub } = hubFixture();
        hub.command = async () => ({ available, canSelectScrcpy: canSelect });
        const socket = new Socket();
        attachRtcSignaling({ socket: socket.ws, hub, sessionId: 's', hostId: 'h', enabled: false,
          canControl: true, allowScrcpy, activity() {} });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(socket.sent, [{ type: 'rtc-capabilities', available, iceServers: [],
          canSelectScrcpy: allowScrcpy && canSelect === true }]);
        socket.close();
        await hub.dispose();
      }
    }
  }
});

test('brief viewer reconnect cancels deferred stream stop; no viewers stop media after grace', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, commands } = hubFixture();
  const first = new Socket(); hub.addViewer('s', 'h', first.ws); first.close();
  assert.equal(commands.at(-1)?.action, 'stream-start');
  assert.equal(commands.at(-1)?.params.relayMedia, false);
  t.mock.timers.tick(14000);
  const second = new Socket(); hub.addViewer('s', 'h', second.ws);
  t.mock.timers.tick(2000);
  assert.equal(commands.some(item => item.action === 'stream-stop'), false);
  second.close(); t.mock.timers.tick(15000);
  assert.equal(commands.filter(item => item.action === 'stream-stop').length, 1);
  await hub.dispose();
});

test('rejected reconnect at the global limit does not cancel the last viewer stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, commands } = hubFixture();
  const first = new Socket(); hub.addViewer('s', 'h', first.ws); first.close();
  for (let i = 0; i < 128; i++) hub.addViewer('other-' + Math.floor(i / 8), 'h', new Socket().ws);
  const rejected = new Socket(); hub.addViewer('s', 'h', rejected.ws);
  assert.equal(rejected.readyState, WebSocket.CLOSED);
  t.mock.timers.tick(15000);
  assert.equal(commands.filter(item => item.action === 'stream-stop').length, 1);
  await hub.dispose();
});

test('binary and legacy viewers share one stream and recover independently at a keyframe', async () => {
  const { hub, commands } = hubFixture(), streams = new AgentStreams(hub);
  const legacy = new Socket(), modern = Object.assign(new Socket(), { protocol: VIDEO_PROTOCOL });
  const packets: Buffer[] = [];
  modern.send = (value: string | Buffer) => { if (Buffer.isBuffer(value)) packets.push(value); };
  streams.addViewer(EPOCH, 'h', legacy.ws);
  assert.equal(commands.at(-1)?.params.videoTransport, undefined);
  streams.addViewer(EPOCH, 'h', modern.ws);
  assert.equal(commands.at(-1)?.params.videoTransport, VIDEO_PROTOCOL);
  const data = Buffer.from([0, 0, 1, 101, 42]);
  const key = { type: 'video-frame', codec: 'h264', sessionId: EPOCH, keyframe: true, timestamp: 111, data };
  const packet = encodeVideoFrame(key)!;
  streams.relay(EPOCH, 'h', decodeVideoFrame(packet)!);
  assert.equal(packets[0], packet);
  assert.equal(legacy.sent.at(-1)?.data, data.toString('base64'));
  modern.bufferedAmount = 300_000;
  streams.relay(EPOCH, 'h', { ...key, keyframe: false });
  modern.bufferedAmount = 0;
  streams.relay(EPOCH, 'h', { ...key, keyframe: false });
  assert.equal(packets.length, 1);
  assert.equal(legacy.sent.length, 4);
  streams.relay(EPOCH, 'h', { ...key, data: data.toString('base64') });
  assert.deepEqual(packets, [packet, packet]);
  modern.close();
  assert.equal(commands.at(-1)?.params.videoTransport, undefined);
  streams.dispose();
  await hub.dispose();
});

test('RTC viewer stops redundant relay while mixed viewers keep the WebSocket media path', async () => {
  const { hub, commands } = hubFixture();
  const rtc = new Socket(), ws = new Socket();
  hub.addViewer('s', 'h', rtc.ws); hub.setViewerTransport(rtc.ws, 'webrtc');
  assert.equal(commands.at(-1)?.params.relayMedia, false);
  hub.addViewer('s', 'h', ws.ws);
  assert.equal(commands.at(-1)?.params.relayMedia, true);
  ws.close();
  assert.equal(commands.at(-1)?.params.relayMedia, false);
  await hub.dispose();
});
