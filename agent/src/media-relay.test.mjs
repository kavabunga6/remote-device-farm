import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { decodeVideoFrame, encodeVideoFrame, legacyVideoJson, VIDEO_PROTOCOL } from './video-wire.mjs';
const source = await readFile(new URL('./main.mjs', import.meta.url), 'utf8');
const sendCode = source.slice(source.indexOf('function send(message) {'), source.indexOf('const metrics ='));
function fixture() {
  const sent = [], requested = [], relayMedia = new Map(), relayNeedsKeyframe = new Set();
  const socket = { readyState: 1, welcomed: true, bufferedAmount: 0, send: raw => sent.push(Buffer.isBuffer(raw) ? raw : JSON.parse(raw)) };
  const sessions = new Map();
  const context = vm.createContext({ socket, emulator: { sessions }, WebSocket: { OPEN: 1 }, relayMedia, relayNeedsKeyframe,
    encodeVideoFrame, legacyVideoJson, VIDEO_PROTOCOL,
    streams: { streams: new Map([['s', { requestKeyframe: () => requested.push('s') }]]) } });
  vm.runInContext(sendCode, context);
  return { sent, requested, relayMedia, sessions, socket, send: message => context.send({ sessionId: 's', ...message }) };
}

test('raw scrcpy data defaults to JSON until a binary relay is requested', () => {
  const f = fixture(), sessionId = '12345678-1111-4111-8111-111111111111';
  const frame = { type: 'video-frame', sessionId, keyframe: true, timestamp: 2 ** 35, data: Buffer.from([1, 0, 255]) };
  f.send(frame);
  assert.equal(f.sent[0].data, frame.data.toString('base64'));
  f.relayMedia.set(sessionId, VIDEO_PROTOCOL);
  f.send(frame);
  assert.deepEqual(decodeVideoFrame(f.sent[1]).data, frame.data);
  assert.equal(decodeVideoFrame(f.sent[1]).timestamp, frame.timestamp);
});

test('RTC-only viewers do not duplicate H264/Opus through broker, retaining metadata and PCM fallback', () => {
  const f = fixture(); f.relayMedia.set('s', false);
  for (const type of ['video-frame', 'frame']) f.send({ type, data: 'media' });
  f.send({ type: 'audio-frame', codec: 'opus', data: 'opus' });
  f.send({ type: 'audio-frame', codec: 'pcm-s16le', data: 'pcm' });
  f.send({ type: 'video-config', data: 'config' });
  f.send({ type: 'result', id: 'command-result' });
  assert.deepEqual(f.sent.map(event => event.type), ['audio-frame', 'video-config', 'result']);
});

test('broker congestion drops stale media independently of RTC and resumes only on a fresh keyframe', () => {
  const f = fixture(); f.socket.bufferedAmount = 300 * 1024;
  f.send({ type: 'video-frame', keyframe: false, data: 'stale' });
  f.send({ type: 'audio-frame', codec: 'pcm-s16le', data: 'stale' });
  f.send({ type: 'result', id: 'ack' });
  assert.deepEqual(f.sent.map(event => event.type), ['result']);
  f.socket.bufferedAmount = 0;
  f.send({ type: 'video-frame', keyframe: false, data: 'undecodable' });
  assert.deepEqual(f.requested, ['s']);
  f.send({ type: 'video-frame', keyframe: true, data: 'fresh' });
  f.send({ type: 'video-frame', keyframe: false, data: 'next' });
  assert.deepEqual(f.sent.filter(event => event.type === 'video-frame').map(event => event.data), ['fresh', 'next']);
});

test('reconnect cannot forward stale audio or video before recovery', () => {
  const f = fixture();
  f.sessions.set('s', { recoveryPending: true });
  for (const type of ['frame', 'video-frame', 'audio-frame']) f.send({ type, data: 'old' });
  f.send({ type: 'audio-frame', codec: 'opus', data: 'old' });
  assert.equal(f.sent.length, 0);
  f.sessions.get('s').recoveryPending = false;
  f.send({ type: 'frame', data: 'new' });
  assert.equal(f.sent[0].data, 'new');
});
