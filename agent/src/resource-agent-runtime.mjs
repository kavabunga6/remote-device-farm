import os from 'node:os';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const validId = value => typeof value === 'string' && uuid.test(value);
const failure = code => Object.assign(new Error(code), { code });

export function createResourceAgentRuntime({ provider, config, protocol, logger = console, now = Date.now }) {
  const jobs = new Set();
  const { controller } = protocol;
  const tails = new Map();
  let devices = [];
  let healthy = false;
  let maintenance;
  let draining;
  let closing = false;
  let initialization;
  let pendingBytes = 0;

  function cancel(sessionId) {
    const entry = provider.sessions.get(sessionId);
    if (entry) {
      entry.ready = false;
      entry.cleanupPending = true;
      controller(entry)?.abort(failure('browser_session_stopped'));
    }
    for (const job of jobs) if (job.sessionId === sessionId) job.abort.abort(failure('browser_session_stopped'));
  }

  function command(message, isCurrent = () => true) {
    if (!message || !validId(message.id) || !validId(message.sessionId) ||
        !protocol.actions.includes(message.action)) return Promise.reject(failure('browser_invalid_command'));
    const { sessionId, action, deadlineAt } = message;
    const expired = () => protocol.timed(action) && (!Number.isSafeInteger(deadlineAt) || deadlineAt <= now());
    if (expired()) return Promise.reject(failure('browser_command_deadline'));
    if (closing || draining || !isCurrent()) return Promise.reject(failure('browser_agent_unavailable'));
    const stopping = action === 'stop' || action === 'kill';
    const priority = protocol.priority?.(action, message.params);
    // Abort before entering the queue: waiting for startup/WebDriver first would deadlock stop.
    if (stopping) cancel(sessionId);
    if (jobs.size >= (stopping || priority ? config.maxPending : config.maxPending - 16)) return Promise.reject(failure('browser_agent_busy'));
    const bytes = protocol.messageBytes?.(message) ?? 0;
    if (bytes > 8 * 1024 * 1024 || pendingBytes + bytes > 16 * 1024 * 1024) return Promise.reject(failure('browser_agent_busy'));
    pendingBytes += bytes;
    const job = { sessionId, action, connection: isCurrent, abort: new AbortController() };
    jobs.add(job);
    const independent = protocol.independent(action, message.params);
    const result = (independent ? Promise.resolve() : tails.get(sessionId) ?? Promise.resolve()).then(async () => {
      if (closing || draining || !isCurrent()) throw failure('browser_stale_connection');
      if (expired()) throw failure('browser_command_deadline');
      if (!stopping) job.abort.signal.throwIfAborted();
      if (action === 'start') {
        try {
          job.started = true;
          return await provider.start(sessionId, message.params ?? {}, { signal: job.abort.signal });
        }
        catch (error) { await protocol.stopSession?.(sessionId); throw error; }
      }
      if (stopping) { await protocol.stopSession?.(sessionId); await provider.stop(sessionId); return { stopped: true }; }
      return protocol.dispatch({ provider, sessionId, action, deadlineAt, message, job });
    });
    const tail = result.catch(() => {}).finally(() => {
      jobs.delete(job);
      pendingBytes -= bytes;
      if (tails.get(sessionId) === tail) tails.delete(sessionId);
    });
    job.done = tail;
    if (!independent) tails.set(sessionId, tail);
    return result;
  }

  async function maintain() {
    if (closing || draining) return;
    if (maintenance) return maintenance;
    maintenance = (async () => {
      let failed = false;
      let lost = [];
      try { lost = await provider.reconcile(); } catch { failed = true; }
      if (protocol.pendingCleanup) lost = [...new Set([...lost, ...protocol.pendingCleanup(provider)])];
      const cleanups = await Promise.allSettled(lost.map(async id => {
        const entry = provider.sessions.get(id);
        cancel(id);
        await protocol.stopSession?.(id);
        await tails.get(id);
        if (provider.sessions.get(id) === entry) await provider.stop(id);
      }));
      try {
        await Promise.all([...provider.sessions].filter(([, entry]) => entry.cleanupPending).map(([id]) => protocol.stopSession?.(id)));
        await provider.maintain();
      } catch { failed = true; }
      try { devices = await provider.inventory(); } catch { failed = true; }
      if (failed || cleanups.some(result => result.status === 'rejected')) throw failure('browser_maintenance_failed');
      healthy = true;
    })().catch(() => { healthy = false; logger.warn('browser_maintenance_failed'); })
      .finally(() => { maintenance = undefined; });
    return maintenance;
  }

  function report(type) {
    const activeSessions = provider.activeSessions();
    const bySlot = new Map(activeSessions.map(session => [session.deviceSerial, session]));
    const available = healthy && !draining && !closing;
    return { type, hostId: config.agentId, name: config.name, slots: 0,
      metrics: { architecture: process.arch, kvm: false, cpuCores: os.cpus().length, memoryTotalMb: Math.floor(os.totalmem() / 1024 / 1024), ...protocol.metrics?.() },
      activeSessions, providers: [{ kind: protocol.kind, platform: protocol.platform, capabilities: protocol.capabilities(activeSessions),
        status: available ? 'ready' : 'unavailable', code: healthy ? null : 'inventory-unavailable',
        devices: available ? devices.map(device => {
          const session = bySlot.get(device.id);
          return protocol.device(device, session, Boolean(session && provider.sessions.get(session.sessionId)?.cleanupPending));
        }) : [] }] };
  }

  function cleanupAll() {
    if (draining) return draining;
    draining = (async () => {
      const pendingJobs = [...jobs];
      const sessionIds = new Set([...provider.sessions.keys(), ...pendingJobs.map(job => job.sessionId)]);
      for (const id of sessionIds) cancel(id);
      const results = await Promise.allSettled([initialization, maintenance]);
      for (const id of provider.sessions.keys()) { sessionIds.add(id); cancel(id); }
      results.push(...await Promise.allSettled([
        ...[...sessionIds].map(async id => {
          await Promise.allSettled(pendingJobs.filter(job => job.sessionId === id).map(job => job.done));
          // Only verified media cleanup permits releasing this session's reservation.
          await protocol.stopSession?.(id);
          await provider.stop(id);
        }),
        Promise.resolve().then(() => protocol.stopAll?.()),
      ]));
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (provider.sessions.size || errors.length) {
        throw Object.assign(new AggregateError(errors, 'browser_cleanup_pending'), { code: 'browser_cleanup_pending' });
      }
    })().finally(() => { draining = undefined; });
    return draining;
  }

  return { command, maintain, report, cleanupAll,
    retireConnection(connection) {
      protocol.closeChannels?.();
      let interrupted = false;
      for (const job of jobs) {
        if (job.connection !== connection || !protocol.cancelOnDisconnect.includes(job.action)) continue;
        job.abort.abort(failure('browser_stale_connection'));
        if (job.entry) {
          // A replacement entry under the same id must never receive this generation's abort.
          job.entry.ready = false;
          job.entry.cleanupPending = true;
          controller(job.entry).abort(failure('browser_stale_connection'));
          interrupted = true;
        } else if (job.started) interrupted = true;
      }
      // This is independent of broker SQL and the reconnect grace. The ordinary provider
      // maintenance path retains failed cleanup reservations and verifies removals.
      if (interrupted) void maintain();
    },
    cancelCommand(message) {
      if (validId(message?.id) && validId(message.sessionId) && ['stop', 'kill'].includes(message.action)) cancel(message.sessionId);
    },
    initialize() {
      initialization ??= (async () => { await provider.recover(); devices = await provider.inventory(); healthy = true; })();
      return initialization;
    },
    async shutdown() { closing = true; await cleanupAll(); if (jobs.size) throw failure('browser_commands_pending'); },
    get pending() { return jobs.size; } };
}
