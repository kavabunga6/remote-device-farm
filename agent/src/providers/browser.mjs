import { randomUUID } from 'node:crypto';
import { DeviceProvider } from './base.mjs';
import { normalizeBrowserProfiles, browserProfileSlots } from '../browser-profiles.mjs';
import { loopbackEndpoint } from '../browser-container-http.mjs';
import { BrowserDevTools } from '../browser-devtools.mjs';

// Existing agent factories and integrations import the runtime from this module.
export { createDockerBrowserRuntime } from '../browser-container.mjs';
const failure = code => Object.assign(new Error(code), { code });
const items = snapshot => [...snapshot.containers, ...snapshot.networks, ...(snapshot.intents ?? [])];

export class BrowserProvider extends DeviceProvider {
  #slots;
  constructor({ slots, profiles, runtime, request, devtools, readyTimeoutMs = 60_000 } = {}) {
    super({ kind: 'browser', platform: 'web' });
    if (profiles === undefined && (!Number.isInteger(slots) || slots < 1 || slots > 16)) throw failure('browser_invalid_slots');
    const configured = normalizeBrowserProfiles(profiles, profiles === undefined ? { slots, image: 'legacy-browser:configured' } : {});
    this.#slots = new Map(browserProfileSlots(configured).map(slot => [slot.id, slot]));
    if (slots !== undefined && slots !== this.#slots.size) throw failure('browser_invalid_slots');
    if (!runtime || ['discover', 'create', 'waitReady', 'remove'].some(key => typeof runtime[key] !== 'function')) throw failure('browser_invalid_runtime');
    if (typeof request !== 'function') throw failure('browser_gateway_required');
    if (!Number.isInteger(readyTimeoutMs) || readyTimeoutMs < 1 || readyTimeoutMs > 180_000) throw failure('browser_invalid_ready_timeout');
    Object.assign(this, { slots: this.#slots.size, runtime, request, readyTimeoutMs });
    this.devtools = devtools ?? (typeof request.devtoolsBinding === 'function' ? new BrowserDevTools({ binding: request.devtoolsBinding }) : undefined);
    this.recovered = false;
    this.recovery = null;
  }

  get capabilities() { return ['webdriver', ...(this.runtime.supportsVideo === true ? ['video'] : []),
    ...(this.runtime.supportsDevTools === true && [...this.#slots.values()].some(slot => slot.browserName === 'chromium') ? ['devtools'] : [])]; }
  slotCapabilities(slot) {
    return ['webdriver', ...(this.runtime.supportsVideo === true ? ['video'] : []),
      ...(this.runtime.supportsDevTools === true && slot.browserName === 'chromium' && this.runtime.supportsDevToolsSlot?.(slot.id) === true ? ['devtools'] : [])];
  }
  capabilityMap() { return new Map([['webdriver', ['webdriver']], ...(this.runtime.supportsDevTools === true
    ? [['devtools', ['devtools-targets', 'devtools-open', 'devtools-send', 'devtools-close']]] : [])]); }
  sessionCapabilities(entry) { return this.describe(entry).capabilities; }

  get ops() {
    return {
      webdriver: (entry, params, context) => this.command(entry, context, lease =>
        this.request(loopbackEndpoint(entry.endpoint), params, lease)),
      'browser-input': (entry, params, context) => this.command(entry, context, async lease => {
        if (!entry.mediaEndpoint || typeof this.runtime.desktopInput !== 'function' ||
            typeof this.request.authorizeManual !== 'function') throw failure('browser_manual_input_unavailable');
        if (!params || typeof params !== 'object' || Array.isArray(params)) throw failure('browser_invalid_input');
        const { driverId, ...input } = params;
        if (this.request.authorizeManual({ ...lease, driverId }) !== true) throw failure('browser_manual_input_unauthorized');
        try { return await this.runtime.desktopInput(entry, input, lease); }
        catch (error) {
          if (error.code === 'browser_input_outcome_unknown') {
            entry.ready = false;
            entry.cleanupPending = true;
            entry.abort.abort(error);
          }
          throw error;
        }
      }),
      ...Object.fromEntries(['targets', 'open', 'send', 'close'].map(action => ['devtools-' + action,
        (entry, params, context) => this.devtoolsCommand(entry, context, lease => {
          if (!this.devtools || (action !== 'close' && (!entry.devtoolsReady || this.runtime.supportsDevTools !== true || entry.browserName !== 'chromium')))
            throw failure('browser_devtools_unavailable');
          return this.devtools[action](entry, params, lease);
        })])),
    };
  }

  async devtoolsCommand(entry, { sessionId, deadlineAt } = {}, run) {
    const current = () => this.sessions.get(sessionId) === entry && entry.ready && !entry.cleanupPending && !entry.abort.signal.aborted;
    if (!current() || !Number.isSafeInteger(deadlineAt) || deadlineAt <= Date.now()) throw failure('browser_stale_session');
    // CDP resume must not wait behind a WebDriver operation paused by its debugger.
    const job = Promise.resolve().then(async () => {
      if (!current() || deadlineAt <= Date.now()) throw failure('browser_stale_session');
      const result = await run({ signal: entry.abort.signal, sessionId, resourceId: entry.token,
        browserName: entry.browserName, browserVersion: entry.browserVersion, deadlineAt });
      if (!current()) throw failure('browser_stale_session');
      return result;
    });
    entry.requests.add(job);
    try { return await job; } finally { entry.requests.delete(job); }
  }

  setDevtoolsEmitter(handler) { this.devtools?.setEmitter(handler); }
  closeDevtools() { this.devtools?.closeAll(); }
  closeDevtoolsChannel(sessionId, params) {
    const entry = this.sessions.get(sessionId);
    return this.devtools?.close(entry, params, { sessionId, resourceId: entry?.token, signal: entry?.abort.signal }) ?? { closed: true };
  }

  async command(entry, { sessionId, deadlineAt } = {}, run) {
    const current = () => this.sessions.get(sessionId) === entry && entry.ready && !entry.cleanupPending && !entry.abort.signal.aborted;
    if (!current()) throw failure('browser_stale_session');
    const job = (entry.tail ?? Promise.resolve()).then(async () => {
      if (!current()) throw failure('browser_stale_session');
      if (deadlineAt !== undefined && (!Number.isSafeInteger(deadlineAt) || deadlineAt <= Date.now())) throw failure('browser_command_deadline');
      const result = await run({ signal: entry.abort.signal, sessionId, resourceId: entry.token,
        browserName: entry.browserName, browserVersion: entry.browserVersion, deadlineAt });
      if (!current()) throw failure('browser_stale_session');
      return result;
    });
    entry.tail = job.catch(() => {});
    entry.requests.add(job);
    try { return await job; } finally { entry.requests.delete(job); }
  }

  metadata(entry) {
    const name = { chromium: 'Chromium', chrome: 'Chrome', firefox: 'Firefox', edge: 'Edge' }[entry.browserName];
    return { model: `${name}${entry.browserVersion ? ` ${entry.browserVersion}` : ''}`,
      browserName: entry.browserName, ...(entry.browserVersion === undefined ? {} : { browserVersion: entry.browserVersion }),
      browserProfile: entry.profileId };
  }

  describe(entry) {
    return { deviceSerial: entry.slotId, ...this.metadata(entry), platform: this.platform,
      capabilities: ['webdriver', ...(entry.mediaEndpoint && this.runtime.supportsVideo === true ? ['video'] : []),
        ...(entry.devtoolsReady && this.runtime.supportsDevTools === true && entry.browserName === 'chromium' ? ['devtools'] : [])],
      ready: entry.ready === true && !entry.cleanupPending, preparing: entry.startupPending === true };
  }

  async recover() {
    if (this.recovered) return [];
    if (this.recovery) return this.recovery;
    this.recovery = (async () => {
      const resources = new Map(items(await this.runtime.discover()).map(item => [item.token, item]));
      for (const resource of resources.values()) await this.runtime.remove(resource);
      if (items(await this.runtime.discover()).length) throw failure('browser_recovery_unverified');
      this.recovered = true;
      return [];
    })();
    try { return await this.recovery; } finally { this.recovery = null; }
  }

  async inventory() {
    await this.recover();
    return [...this.#slots.values()].map(slot => {
      const entry = [...this.sessions.values()].find(session => session.slotId === slot.id);
      return { kind: this.kind, platform: this.platform, id: slot.id, ...this.metadata(slot),
        capabilities: entry ? this.describe(entry).capabilities : this.slotCapabilities(slot),
        state: entry?.cleanupPending ? 'cleaning' : entry ? 'busy' : 'free',
        reason: entry?.cleanupPending ? 'browser_cleanup_pending' : entry?.startupPending ? 'browser_startup_pending' : null };
    });
  }

  async start(sessionId, params = {}, { signal } = {}) {
    signal?.throwIfAborted();
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) throw failure('browser_invalid_session');
    if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(key => !['kind', 'deviceSerial'].includes(key)) ||
        (params.kind !== undefined && params.kind !== this.kind)) throw failure('browser_invalid_start_params');
    const requestedSlot = params.deviceSerial;
    if (requestedSlot !== undefined && !this.#slots.has(requestedSlot)) throw failure('browser_invalid_slot');
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (existing.startupPending || existing.cleanupPending) throw failure('browser_session_pending');
      if (requestedSlot !== undefined && requestedSlot !== existing.slotId) throw failure('browser_session_slot_mismatch');
      return this.describe(existing);
    }
    const used = new Set([...this.sessions.values()].map(entry => entry.slotId));
    const slotId = requestedSlot !== undefined ? requestedSlot : [...this.#slots.keys()].find(id => !used.has(id));
    if (slotId === undefined) throw failure('browser_no_capacity');
    if (used.has(slotId)) throw failure('browser_slot_busy');
    const { image: _image, id: _id, ...metadata } = this.#slots.get(slotId);
    const entry = { ...metadata, token: randomUUID(), slotId, startupPending: true, ready: false, abort: new AbortController(), requests: new Set() };
    this.sessions.set(sessionId, entry);
    const startupSignal = AbortSignal.any([entry.abort.signal, AbortSignal.timeout(this.readyTimeoutMs), ...(signal ? [signal] : [])]);
    entry.startupJob = (async () => {
      try {
        await this.recover();
        startupSignal.throwIfAborted();
        const created = await this.runtime.create(entry, { signal: startupSignal });
        entry.endpoint = loopbackEndpoint(created.endpoint);
        if (created.mediaEndpoint !== undefined) entry.mediaEndpoint = loopbackEndpoint(created.mediaEndpoint);
        if (this.runtime.supportsVideo === true && !entry.mediaEndpoint) throw failure('browser_media_unavailable');
        startupSignal.throwIfAborted();
        const readiness = await this.runtime.waitReady(entry.endpoint, { signal: startupSignal, mediaEndpoint: entry.mediaEndpoint, slotId: entry.slotId });
        entry.devtoolsReady = readiness?.devtools === true;
        startupSignal.throwIfAborted();
        if (this.sessions.get(sessionId) !== entry) throw failure('browser_stale_session');
        entry.startupPending = false;
        entry.ready = true;
        return this.describe(entry);
      } catch (error) {
        try { await this.cleanup(sessionId, entry); } catch { /* Retain cleanupPending for maintenance. */ }
        throw error;
      }
    })();
    return entry.startupJob;
  }

  async cleanup(sessionId, entry) {
    if (entry.cleanupJob) return entry.cleanupJob;
    entry.cleanupPending = true;
    entry.startupPending = false;
    entry.ready = false;
    entry.abort.abort(failure('browser_session_stopped'));
    this.devtools?.stop(sessionId);
    entry.cleanupJob = (async () => {
      // Drain both command types before removing the worker or reusing its port/lease.
      await Promise.allSettled([...entry.requests]);
      await this.runtime.remove(entry);
      if (items(await this.runtime.discover()).some(item => item.token === entry.token)) throw failure('browser_cleanup_unverified');
      if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId);
    })();
    try { await entry.cleanupJob; } finally { entry.cleanupJob = null; }
  }

  async stop(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.ready = false;
    entry.cleanupPending = true;
    entry.abort.abort(failure('browser_session_stopped'));
    await entry.startupJob?.catch(() => {});
    if (this.sessions.get(sessionId) === entry) await this.cleanup(sessionId, entry);
  }

  async maintain() {
    await this.recover();
    let cleanupError;
    for (const [sessionId, entry] of this.sessions) {
      if (entry.cleanupPending) {
        try { await this.stop(sessionId); } catch (error) { cleanupError ??= error; }
      }
    }
    if (cleanupError) throw cleanupError;
  }

  async reconcile() {
    await this.recover();
    const candidates = [...this.sessions].filter(([, entry]) => !entry.startupPending);
    const running = new Set((await this.runtime.discover()).containers.filter(item => item.running).map(item => item.token));
    return candidates.filter(([id, entry]) => {
      if (this.sessions.get(id) !== entry || (!entry.cleanupPending && running.has(entry.token))) return false;
      entry.ready = false;
      entry.cleanupPending = true;
      entry.abort.abort(failure('browser_worker_unavailable'));
      return true;
    }).map(([id]) => id);
  }
}
