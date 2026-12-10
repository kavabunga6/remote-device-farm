import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { createBrowserAgent } from './browser-agent.mjs';

export const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
export const command = (action, sessionId = randomUUID(), params = {}) => ({ type: 'command', id: randomUUID(), sessionId, action, params,
  ...(action === 'webdriver' ? { deadlineAt: Date.now() + 10_000 } : {}) });
export async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) { if (Date.now() >= deadline) throw new Error('test_condition_timeout'); await delay(5); }
}

export class FakeBrowserProvider {
  sessions = new Map();
  stopped = [];
  failCleanup = false;
  startGate = null;
  requestGate = null;
  reconcileGate = null;
  lost = [];
  requests = 0;
  contexts = [];
  async recover() {}
  async inventory() { return [{ kind: 'browser', platform: 'web', id: 'chromium-1', capabilities: ['webdriver'], state: 'free', reason: null }]; }
  async reconcile() { await this.reconcileGate?.promise; return this.lost.splice(0); }
  async maintain() {}
  activeSessions() {
    return [...this.sessions].map(([sessionId, entry]) => ({ sessionId, kind: 'browser', deviceSerial: 'chromium-1',
      model: 'Chromium', platform: 'web', capabilities: ['webdriver'], ready: entry.ready, preparing: entry.startupPending }));
  }
  async wait(gate, signal) {
    signal.throwIfAborted();
    if (!gate) return;
    let aborted;
    try {
      await Promise.race([gate.promise, new Promise((_, reject) => {
        aborted = () => reject(signal.reason);
        signal.addEventListener('abort', aborted, { once: true });
      })]);
    } finally { signal.removeEventListener('abort', aborted); }
    signal.throwIfAborted();
  }
  async start(sessionId, params, { signal }) {
    const entry = { abort: new AbortController(), ready: false, startupPending: true };
    this.sessions.set(sessionId, entry);
    try { await this.wait(this.startGate, AbortSignal.any([signal, entry.abort.signal])); }
    catch (error) { entry.startupPending = false; throw error; }
    entry.ready = true;
    entry.startupPending = false;
    return { deviceSerial: 'chromium-1', ready: true };
  }
  async stop(id) {
    this.stopped.push(id);
    if (this.failCleanup) throw new Error('private cleanup detail');
    this.sessions.get(id)?.abort.abort();
    this.sessions.delete(id);
  }
  get ops() { return { webdriver: async (entry, params, context) => {
    this.requests++;
    this.contexts.push(context);
    await this.wait(this.requestGate, entry.abort.signal);
    return { status: 200, body: { value: null } };
  } }; }
}

export async function harness(t, overrides = {}) {
  const broker = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => broker.once('listening', resolve));
  const peers = [];
  const registration = { autoWelcome: overrides.autoWelcome ?? true };
  broker.on('connection', (socket, request) => {
    const peer = { socket, authorization: request.headers.authorization, messages: [] };
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      peer.messages.push(message);
      if (message.type === 'hello' && registration.autoWelcome) socket.send(JSON.stringify({ type: 'welcome', hostId: message.hostId }));
    });
    peers.push(peer);
  });
  const provider = new FakeBrowserProvider();
  const config = { brokerUrl: `ws://127.0.0.1:${broker.address().port}/agent/connect`, token: 't'.repeat(40),
    agentId: 'browser-test', name: 'Browser test', slots: 1, maxPending: 64, heartbeatMs: 100,
    maintenanceMs: 15, disconnectGraceMs: 200, reconnectMs: 15, registrationTimeoutMs: 100,
    shutdownTimeoutMs: 500, ...overrides };
  const agent = await createBrowserAgent({ config, provider, logger: { warn() {}, error() {} } });
  t.after(async () => {
    provider.failCleanup = false;
    provider.reconcileGate?.resolve();
    await agent.stop();
    for (const peer of peers) peer.socket.terminate();
    await new Promise(resolve => broker.close(resolve));
  });
  await agent.start();
  await until(() => peers[0]?.messages.some(message => message.type === 'hello'));
  if (registration.autoWelcome) await until(() => agent.connected);
  function send(message, peer = peers.at(-1)) { peer.socket.send(JSON.stringify(message)); return message.id; }
  async function result(id, peer = peers.at(-1)) {
    await until(() => peer.messages.some(message => message.type === 'result' && message.id === id));
    return peer.messages.find(message => message.type === 'result' && message.id === id);
  }
  return { agent, config, provider, broker, peers, send, result, registration };
}
