import WebSocket from 'ws';
import { workerFetch, loopbackEndpoint } from './browser-container-http.mjs';
import { identifier, object } from './browser-webdriver-policy.mjs';

export const DEVTOOLS_FRAME_LIMIT = 8 * 1024 * 1024;
export const DEVTOOLS_QUEUE_LIMIT = 16 * 1024 * 1024;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
const fail = () => Object.assign(new Error('browser_devtools_unavailable'), { code: 'browser_devtools_unavailable' });
const keys = (value, names) => object(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const jsonMessage = data => {
  if (typeof data !== 'string' || !data.length || Buffer.byteLength(data) > DEVTOOLS_FRAME_LIMIT) throw fail();
  try { if (!object(JSON.parse(data))) throw fail(); } catch { throw fail(); }
  return data;
};

/** Private native-worker transport. Never accept a debugger address or URL from a broker client. */
export class BrowserDevTools {
  constructor({ binding, fetchImpl = workerFetch, WebSocketImpl = WebSocket, emit = () => false } = {}) {
    if (typeof binding !== 'function') throw fail();
    Object.assign(this, { binding, fetchImpl, WebSocketImpl, emit, channels: new Map(), pendingBytes: 0 });
  }
  setEmitter(emit) { this.emit = emit; }
  lease(entry, driverId, context) {
    if (!entry || context.signal !== entry.abort?.signal || context.resourceId !== entry.token || !identifier(driverId)) throw fail();
    let binding;
    try { binding = this.binding({ ...context, driverId }); } catch { throw fail(); }
    if (binding.driverId !== driverId || !Number.isSafeInteger(binding.port) || binding.port < 1 || binding.port > 65535 ||
        !(binding.signal instanceof AbortSignal) || binding.signal.aborted || context.signal.aborted) throw fail();
    return binding;
  }
  budget(context) {
    if (!Number.isSafeInteger(context.deadlineAt) || context.deadlineAt <= Date.now()) throw fail();
    return Math.min(context.deadlineAt - Date.now(), 10_000);
  }
  current(channel) {
    try {
      const current = this.lease(channel.entry, channel.driverId, channel.context);
      return this.channels.get(channel.channelId) === channel && !channel.abort.signal.aborted &&
        current.signal === channel.binding.signal && current.port === channel.binding.port;
    } catch { return false; }
  }
  end(channel) {
    if (this.channels.get(channel.channelId) !== channel) return;
    this.channels.delete(channel.channelId);
    channel.abort.abort();
    channel.context.signal.removeEventListener('abort', channel.onAbort);
    channel.binding.signal.removeEventListener('abort', channel.onAbort);
    channel.socket?.terminate();
    try { this.emit({ type: 'devtools-closed', sessionId: channel.context.sessionId, channelId: channel.channelId }); } catch { /* No payloads in diagnostics. */ }
  }
  async list(entry, driverId, context, binding = this.lease(entry, driverId, context)) {
    const budget = this.budget(context);
    const abort = new AbortController();
    const signal = AbortSignal.any([context.signal, binding.signal, abort.signal]);
    let response, reader, cancel;
    const cancelled = new Promise((_, reject) => { cancel = () => { abort.abort(); reject(fail()); }; });
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, budget);
    const wait = pending => Promise.race([pending, cancelled]);
    try {
      signal.throwIfAborted();
      const pending = Promise.resolve(this.fetchImpl(loopbackEndpoint(entry.mediaEndpoint) + '/devtools/targets', {
        method: 'GET', redirect: 'error', signal,
        headers: { Host: 'localhost:9000', 'X-RDF-Debugger-Port': String(binding.port), accept: 'application/json' },
      }));
      pending.then(late => { if (signal.aborted) late.body?.cancel().catch(() => {}); }, () => {}).catch(() => {});
      response = await wait(pending);
      if (response.status !== 200 || response.redirected || !response.body ||
          !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') ||
          Number(response.headers.get('content-length')) > 1024 * 1024) throw fail();
      reader = response.body.getReader();
      const chunks = []; let size = 0;
      for (;;) {
        const { done, value } = await wait(reader.read());
        if (done) break;
        if ((size += value.byteLength) > 1024 * 1024) throw fail();
        chunks.push(Buffer.from(value));
      }
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      if (!keys(body, ['targets']) || !Array.isArray(body.targets) || body.targets.length > 64 ||
          body.targets.some(target => !keys(target, ['id', 'type', 'title']) || !identifier(target.id) || target.type !== 'page' ||
            typeof target.title !== 'string' || [...target.title].length > 512 || /[\x00-\x1f\x7f]/.test(target.title)) || new Set(body.targets.map(target => target.id)).size !== body.targets.length) throw fail();
      const fresh = this.lease(entry, driverId, context);
      if (signal.aborted || Date.now() >= context.deadlineAt || fresh.signal !== binding.signal || fresh.port !== binding.port) throw fail();
      return { driverId, targets: body.targets };
    } catch { throw fail(); }
    finally {
      clearTimeout(timer); signal.removeEventListener('abort', cancel); abort.abort();
      if (reader) { reader.cancel().catch(() => {}); try { reader.releaseLock(); } catch { /* Cancelled read. */ } }
      else response?.body?.cancel().catch(() => {});
    }
  }
  targets(entry, params, context) {
    if (!keys(params, ['driverId'])) throw fail();
    return this.list(entry, params.driverId, context);
  }
  async open(entry, params, context) {
    if (!keys(params, ['driverId', 'targetId', 'channelId']) || !identifier(params.targetId) || !uuid(params.channelId) ||
        this.channels.has(params.channelId) || this.channels.size >= 16 ||
        [...this.channels.values()].some(channel => channel.context.sessionId === context.sessionId)) throw fail();
    const binding = this.lease(entry, params.driverId, context);
    const channel = { ...params, entry, context: { ...context }, binding, abort: new AbortController() };
    channel.onAbort = () => this.end(channel);
    this.channels.set(params.channelId, channel);
    context.signal.addEventListener('abort', channel.onAbort, { once: true });
    binding.signal.addEventListener('abort', channel.onAbort, { once: true });
    try {
      if (!(await this.list(entry, params.driverId, context, binding)).targets.some(target => target.id === params.targetId) || !this.current(channel)) throw fail();
      const socket = new this.WebSocketImpl(loopbackEndpoint(entry.mediaEndpoint).replace('http:', 'ws:') + '/devtools/page/' + params.targetId, {
        headers: { Host: 'localhost:9000', 'X-RDF-Debugger-Port': String(binding.port) },
        maxPayload: DEVTOOLS_FRAME_LIMIT, handshakeTimeout: this.budget(context), perMessageDeflate: false, followRedirects: false,
      });
      channel.socket = socket;
      socket.on('message', (raw, binary) => {
        try {
          if (!this.current(channel) || binary) throw fail();
          const data = jsonMessage(new TextDecoder('utf-8', { fatal: true }).decode(raw));
          if (this.emit({ type: 'devtools-data', sessionId: context.sessionId, channelId: params.channelId, data }) === false) throw fail();
        } catch { this.end(channel); }
      });
      socket.on('error', () => this.end(channel));
      socket.on('close', () => this.end(channel));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.end(channel); reject(fail()); }, this.budget(context));
        const finish = callback => { clearTimeout(timer); channel.abort.signal.removeEventListener('abort', closed); socket.off('open', opened); callback(); };
        const closed = () => finish(() => reject(fail()));
        const opened = () => finish(() => this.current(channel) ? resolve() : reject(fail()));
        channel.abort.signal.addEventListener('abort', closed, { once: true });
        socket.once('open', opened);
        if (channel.abort.signal.aborted) closed();
      });
      if (!this.current(channel)) throw fail();
      return { opened: true };
    } catch { this.end(channel); throw fail(); }
  }
  async send(entry, params, context) {
    if (!keys(params, ['channelId', 'data']) || !uuid(params.channelId)) throw fail();
    const channel = this.channels.get(params.channelId);
    if (!channel || channel.entry !== entry || channel.context.signal !== context.signal || channel.context.sessionId !== context.sessionId ||
        channel.context.resourceId !== context.resourceId || !this.current(channel) || channel.socket?.readyState !== WebSocket.OPEN) throw fail();
    const data = jsonMessage(params.data); const size = Buffer.byteLength(data);
    const budget = this.budget(context);
    if (this.pendingBytes + size > DEVTOOLS_QUEUE_LIMIT || channel.socket.bufferedAmount + size > DEVTOOLS_QUEUE_LIMIT) { this.end(channel); throw fail(); }
    this.pendingBytes += size;
    let timer, cancel;
    try {
      await Promise.race([
        new Promise((resolve, reject) => { channel.socket.send(data, error => error ? reject(fail()) : resolve()); }),
        new Promise((_, reject) => { cancel = () => reject(fail()); channel.abort.signal.addEventListener('abort', cancel, { once: true }); timer = setTimeout(cancel, budget); if (channel.abort.signal.aborted) cancel(); }),
      ]);
      if (!this.current(channel)) throw fail();
      return { accepted: true };
    } catch { this.end(channel); throw fail(); }
    finally { this.pendingBytes -= size; clearTimeout(timer); channel.abort.signal.removeEventListener('abort', cancel); }
  }
  close(entry, params, context) {
    if (!keys(params, ['channelId']) || !uuid(params.channelId)) throw fail();
    const channel = this.channels.get(params.channelId);
    if (channel && (channel.entry !== entry || channel.context.sessionId !== context.sessionId || channel.context.resourceId !== context.resourceId || channel.context.signal !== context.signal)) throw fail();
    if (channel) this.end(channel);
    return { closed: true };
  }
  stop(sessionId) { for (const channel of [...this.channels.values()]) if (channel.context.sessionId === sessionId) this.end(channel); }
  closeAll() { for (const channel of [...this.channels.values()]) this.end(channel); }
}
