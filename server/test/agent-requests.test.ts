import assert from 'node:assert/strict';
import test from 'node:test';
import type WebSocket from 'ws';
import { AgentRequests } from '../src/agent-requests.js';
const meta = (action = 'adb') => ({ ws: {} as WebSocket, hostId: 'host', sessionId: 'session', action });
test('RPC timeout, send failure and response settle once and release their timers', async () => {
  const requests = new AgentRequests();
  let id = '';
  const pending = requests.request(meta(), 1000, value => { id = value; });
  requests.take(id)!.resolve({ ok: true });
  assert.deepEqual(await pending, { ok: true });
  assert.equal(requests.take(id), undefined);
  await assert.rejects(requests.request(meta(), 1000, () => { throw Error('send failed'); }), /send failed/);
  await assert.rejects(requests.request(meta(), 5, () => {}), /timed out/);
  assert.equal([...requests].length, 0);
});

test('only the negotiated video RPC on its own socket and host accepts a binary reply', async () => {
  const requests = new AgentRequests();
  const video = { ...meta('ios-media-read'), binaryMedia: true };
  const data = Buffer.from('video');
  let id = '';
  for (const other of [{ ...video, action: 'ios-control' }, { ...video, binaryMedia: false }]) {
    const rpc = requests.request(other, 1000, value => { id = value; });
    await requests.completeMedia(video.ws, video.hostId, { id, data });
    assert.ok(requests.get(id));
    await requests.complete(id, entry => entry.resolve({ ok: true }));
    assert.deepEqual(await rpc, { ok: true });
  }
  const rpc = requests.request(video, 1000, value => { id = value; });
  await requests.completeMedia(meta().ws, video.hostId, { id, data });
  await requests.completeMedia(video.ws, 'another-host', { id, data });
  assert.ok(requests.get(id));
  await requests.completeMedia(video.ws, video.hostId, { id, data });
  assert.equal((await rpc).data, data);
  assert.equal(requests.get(id), undefined);

  const controller = new AbortController();
  const cancelled = requests.request(video, 1000, value => { id = value; }, controller.signal);
  controller.abort();
  await requests.completeMedia(video.ws, video.hostId, { id, data });
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal([...requests].length, 0);
});
test('disconnect preserves starts for recovery and disposal rejects all outstanding requests', async () => {
  const requests = new AgentRequests();
  const start = requests.request(meta('start'), 1000, () => {});
  const command = requests.request(meta(), 1000, () => {});
  const failed = assert.rejects(command, /disconnected/);
  requests.rejectWhere(entry => entry.action !== 'start', Error('disconnected'));
  await failed;
  assert.equal([...requests].length, 1);
  const stopped = assert.rejects(start, /shutdown/);
  requests.rejectWhere(() => true, Error('shutdown'));
  await stopped;
  assert.equal([...requests].length, 0);
});

test('a result waiting on diagnostics still has a deadline and cannot settle twice', async () => {
  const requests = new AgentRequests();
  let id = '';
  let written!: () => void;
  const rpc = requests.request(meta('stop'), 15, value => { id = value; });
  requests.get(id)!.diagnosticWrites = new Promise<void>(resolve => { written = resolve; });
  const completing = requests.complete(id, entry => entry.resolve({ stopped: true }));
  await requests.complete(id, () => assert.fail('duplicate result won the race'));
  await assert.rejects(rpc, /timed out/);
  assert.equal(requests.get(id), undefined);
  written();
  await completing;
});
