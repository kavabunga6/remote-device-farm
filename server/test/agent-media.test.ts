import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { AgentHub } from '../src/agent.js';

function fixture() {
  const lookups: Array<{ sessionId: string; resolve: (host?: string) => void }> = [];
  const updates: Array<() => void> = [];
  const pool = { query(sql: string, values: unknown[]) {
    if (sql.startsWith('SELECT host_id')) return new Promise(resolve => {
      lookups.push({ sessionId: String(values[0]), resolve: host => resolve({ rows: host ? [{ host_id: host }] : [] }) });
    });
    assert.match(sql, /UPDATE sessions SET audio_enabled=false.*host_id=\$2/);
    return new Promise(resolve => updates.push(() => resolve({ rows: [] })));
  } } as unknown as Pool;
  const hub = new AgentHub(pool);
  const internal = hub as any;
  const relayed: Array<Record<string, unknown>> = [];
  internal.streams.relay = (sessionId: string, hostId: string, packet: Record<string, unknown>) => {
    assert.equal(sessionId, packet.sessionId);
    assert.equal(hostId, 'host'); relayed.push(packet);
  };
  function link() {
    const ws = { readyState: 1, close() {}, terminate() {} } as unknown as WebSocket;
    return { ws, hostId: 'host', lastHeartbeat: Date.now(), policyVersion: 0, preparingSessions: new Set<string>() };
  }
  const agent = link();
  internal.agents.set('host', agent);
  const receive = (packet: Record<string, unknown>, source = agent) =>
    internal.onAgentMessage(source.ws, 'host', packet, () => {});
  return { hub, internal, relayed, lookups, updates, agent, link, receive };
}

test('invalid media identifiers cannot start a UUID lookup or consume admission capacity', async () => {
  const f = fixture();
  const id = '11111111-2222-4333-8444-555555555555';
  try {
    for (const length of [0, 1, 35, 36, 37, 99, 100, 101]) {
      const malformed = 'x'.repeat(length);
      await f.receive({ type: 'video-frame', sessionId: malformed });
      await f.receive({ type: 'video-frame', sessionId: id, generation: malformed });
      assert.equal(f.lookups.length, 0);
    }
    const pending = f.receive({ type: 'video-config', sessionId: id });
    assert.equal(f.lookups.length, 1);
    f.lookups[0]!.resolve('host'); await pending;
    assert.equal(f.relayed.length, 1);
  } finally { await f.hub.dispose(); }
});

test('cold media coalesces ownership per link/session and retains config/frame wire order even when DB replies reverse', async () => {
  const f = fixture();
  const a = randomUUID(), b = randomUUID(), generation = randomUUID();
  const first = [
    { type: 'video-config', sessionId: a, generation, data: 'config' },
    { type: 'video-frame', sessionId: a, generation, keyframe: true, data: 'keyframe' },
    { type: 'video-frame', sessionId: a, generation, keyframe: false, data: 'delta' },
  ];
  const second = first.map(packet => ({ ...packet, sessionId: b }));
  try {
    const pending = [...first, ...second].map(packet => f.receive(packet));
    assert.deepEqual(f.lookups.map(lookup => lookup.sessionId), [a, b], 'one lookup, not one independent query per frame');
    assert.deepEqual(f.relayed, []);
    f.lookups[1]!.resolve('host');
    await Promise.all(pending.slice(3));
    assert.deepEqual(f.relayed, second);
    f.lookups[0]!.resolve('host');
    await Promise.all(pending.slice(0, 3));
    assert.deepEqual(f.relayed, [...second, ...first]);
    const packet = { type: 'video-frame', sessionId: a, generation, data: 'warm' };
    assert.equal(f.internal.onMediaMessage(f.agent, packet), undefined);
    assert.deepEqual(f.relayed.at(-1), packet, 'warm relay happens synchronously');
    assert.equal(f.lookups.length, 2);
  } finally { await f.hub.dispose(); }
});

test('more than 256 consecutive viewers can receive video even with all cold lookups pending', async () => {
  const f = fixture();
  f.hub.command = async () => ({});
  const id = (i: number) => '11111111-2222-4333-8444-' + String(i).padStart(12, '0');
  const pending: Promise<void>[] = [];
  try {
    for (let i = 0; i < 258; i++) {
      if (i === 257) {
        for (let j = 0; j < 256; j++) pending.push(f.receive({ type: 'video-config', sessionId: id(1000 + j) }));
        assert.equal(f.lookups.length, 256, 'authorized sessions never consume pending SQL slots');
      }
      const viewer = Object.assign(new EventEmitter(), { readyState: 1, send() {}, terminate() {} });
      const sessionId = id(i);
      f.hub.addViewer(sessionId, 'host', viewer as unknown as WebSocket);
      await f.receive({ type: 'video-config', sessionId, data: 'config' });
      await f.receive({ type: 'video-frame', sessionId, keyframe: true, data: 'frame' });
      assert.deepEqual(f.relayed.slice(-2).map(p => [p.sessionId, p.data]), [[sessionId, 'config'], [sessionId, 'frame']]);
      viewer.emit('close');
    }
  } finally {
    for (const query of f.lookups) query.resolve();
    await Promise.all(pending);
    await f.hub.dispose();
  }
});

test('a replaced link cannot finish cold admission, overwrite the current cache, or publish warm media', async () => {
  const f = fixture(), id = randomUUID();
  const packet = { type: 'video-config', sessionId: id, data: 'old' };
  try {
    const old = f.receive(packet);
    const replacement = f.link();
    f.internal.agents.set('host', replacement);
    const current = f.receive({ ...packet, data: 'replacement' }, replacement);
    assert.equal(f.lookups.length, 2);
    f.lookups[1]!.resolve('host'); await current;
    f.lookups[0]!.resolve('host'); await old;
    assert.deepEqual(f.relayed.map(packet => packet.data), ['replacement']);
    assert.equal(f.internal.sessionHosts.get(id), 'host');
    const warm = { type: 'video-frame', sessionId: id, keyframe: true, data: 'replacement-warm' };
    assert.equal(f.internal.onMediaMessage(replacement, warm), undefined);
    assert.equal(f.relayed.at(-1), warm);
    f.internal.onMediaMessage(f.agent, { type: 'video-frame', sessionId: id, keyframe: true, data: 'late-old' });
    assert.deepEqual(f.relayed.map(packet => packet.data), ['replacement', 'replacement-warm']);
  } finally { await f.hub.dispose(); }
});

test('session closure fences an in-flight ownership lookup even if a new admission reuses the same host and ID', async () => {
  const f = fixture(), id = randomUUID();
  try {
    const old = f.receive({ type: 'video-config', sessionId: id, data: 'closed-admission' });
    f.hub.closeSessionChannels(id);
    const active = f.receive({ type: 'video-config', sessionId: id, data: 'new-admission' });
    f.lookups[1]!.resolve('host'); await active;
    f.lookups[0]!.resolve('host'); await old;
    assert.deepEqual(f.relayed.map(packet => packet.data), ['new-admission']);
    f.hub.closeSessionChannels(id);
    const moved = f.receive({ type: 'video-frame', sessionId: id, keyframe: true, data: 'moved' });
    f.internal.sessionHosts.set(id, 'different-host');
    f.lookups[2]!.resolve('host'); await moved;
    assert.equal(f.internal.sessionHosts.get(id), 'different-host');
    assert.deepEqual(f.relayed.map(packet => packet.data), ['new-admission']);
  } finally { await f.hub.dispose(); }
});

test('cold media queues are bounded by messages and aggregate bytes, then recover only on a fresh keyframe', async () => {
  const f = fixture(), id = randomUUID();
  try {
    const pending = f.receive({ type: 'video-config', sessionId: id, data: 'config' });
    for (let i = 0; i < 1000; i++) f.internal.onMediaMessage(f.agent,
      { type: 'video-frame', sessionId: id, keyframe: i === 0, data: String(i) });
    assert.equal(f.lookups.length, 1);
    f.lookups[0]!.resolve('host'); await pending;
    assert.equal(f.relayed.length, 32);
    f.internal.onMediaMessage(f.agent, { type: 'video-frame', sessionId: id, data: 'bad-delta' });
    assert.equal(f.relayed.length, 32);
    f.internal.onMediaMessage(f.agent, { type: 'video-frame', sessionId: id, keyframe: true, data: 'fresh-keyframe' });
    f.internal.onMediaMessage(f.agent, { type: 'video-frame', sessionId: id, data: 'fresh-delta' });
    assert.deepEqual(f.relayed.slice(-2).map(packet => packet.data), ['fresh-keyframe', 'fresh-delta']);

    const a = randomUUID(), b = randomUUID();
    const before = f.relayed.length;
    const first = f.receive({ type: 'video-frame', sessionId: a, keyframe: true, data: 'x'.repeat(3 * 1024 * 1024) });
    const second = f.receive({ type: 'video-frame', sessionId: b, keyframe: true, data: 'x'.repeat(3 * 1024 * 1024) });
    f.lookups[1]!.resolve('host'); f.lookups[2]!.resolve('host');
    await Promise.all([first, second]);
    assert.deepEqual(f.relayed.slice(before).map(packet => packet.sessionId), [a], 'aggregate byte bound drops the second large packet');
    const next = randomUUID();
    const fresh = f.receive({ type: 'video-frame', sessionId: next, keyframe: true, data: 'x'.repeat(3 * 1024 * 1024) });
    f.lookups[3]!.resolve('host'); await fresh;
    assert.equal(f.relayed.at(-1)!.sessionId, next, 'draining releases the byte budget for another cold admission');
  } finally { await f.hub.dispose(); }
});

test('simultaneous unsolicited sessions cannot create unbounded pending admissions', async () => {
  const f = fixture();
  try {
    const pending = Array.from({ length: 1000 }, () => f.receive({ type: 'video-frame', sessionId: randomUUID(), data: 'frame' }));
    assert.equal(f.lookups.length, 256);
    for (const lookup of f.lookups) lookup.resolve();
    await Promise.all(pending);
    assert.deepEqual(f.relayed, []);
    const sessionId = randomUUID();
    const fresh = f.receive({ type: 'video-frame', sessionId, keyframe: true, data: 'fresh' });
    assert.equal(f.lookups.length, 257, 'denied lookups release admission capacity');
    f.lookups[256]!.resolve('host'); await fresh;
    assert.equal(f.relayed.at(-1)!.sessionId, sessionId);
  } finally { await f.hub.dispose(); }
});

test('link cleanup releases admission capacity before delayed lookups from a replaced link finish', async () => {
  const f = fixture();
  try {
    const old = Array.from({ length: 256 }, () => f.receive({ type: 'video-frame', sessionId: randomUUID(), data: 'old' }));
    const replacement = f.link();
    f.internal.agents.set('host', replacement);
    await f.internal.agentClosed(f.agent);
    const sessionId = randomUUID();
    const current = f.receive({ type: 'video-frame', sessionId, keyframe: true, data: 'current' }, replacement);
    assert.equal(f.lookups.length, 257, 'link cleanup restores capacity without waiting for old DB work');
    f.lookups[256]!.resolve('host'); await current;
    for (const lookup of f.lookups.slice(0, 256)) lookup.resolve('host');
    await Promise.all(old);
    assert.deepEqual(f.relayed.map(packet => packet.sessionId), [sessionId]);
    assert.deepEqual([...f.internal.sessionHosts.keys()], [sessionId]);
  } finally { await f.hub.dispose(); }
});

test('hub disposal fences delayed admission and rejects subsequent media without another lookup', async () => {
  const f = fixture(), sessionId = randomUUID();
  try {
    const pending = f.receive({ type: 'video-config', sessionId, data: 'delayed' });
    await f.hub.dispose();
    f.lookups[0]!.resolve('host'); await pending;
    f.internal.onMediaMessage(f.agent, { type: 'video-frame', sessionId, keyframe: true, data: 'after-disposal' });
    assert.deepEqual(f.relayed, []);
    assert.equal(f.lookups.length, 1);
    assert.equal(f.internal.sessionHosts.has(sessionId), false);
  } finally { await f.hub.dispose(); }
});

test('slow audio state persistence cannot reorder audio-unavailable behind later media', async () => {
  const f = fixture(), id = randomUUID();
  try {
    const config = f.receive({ type: 'video-config', sessionId: id, data: 'config' });
    const unavailable = f.receive({ type: 'audio-unavailable', sessionId: id });
    const frame = f.receive({ type: 'video-frame', sessionId: id, keyframe: true, data: 'frame' });
    f.lookups[0]!.resolve('host');
    await unavailable; await frame;
    // Ownership continuation runs before the already-resolved secondary receive calls.
    assert.deepEqual(f.relayed.map(packet => packet.type), ['video-config', 'audio-unavailable', 'video-frame']);
    f.internal.onMediaMessage(f.agent, { type: 'video-frame', sessionId: id, data: 'warm' });
    assert.equal(f.relayed.at(-1)!.data, 'warm');
    f.updates[0]!(); await config;
  } finally { for (const update of f.updates) update(); await f.hub.dispose(); }
});
