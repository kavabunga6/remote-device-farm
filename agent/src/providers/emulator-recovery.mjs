import { agentMessage } from '../messages.mjs';
import { SESSION_GUARD } from '../proxy-only/policy.mjs';
import { sameDisk } from '../virtual-disk.mjs';
import { initializeEmulator } from './emulator-setup.mjs';
import { diagnosticReporter } from '../session-diagnostics.mjs';
import { probeAndroid } from './android-capabilities.mjs';

const RECOVERING = { startupPending: true, recoveryPending: true, bootReady: false };
const PROBE_TIMEOUT_MS = 3000;
const GUARD_BATCH = 2;

export async function recoverEmulators(provider) {
  const onLog = event => {
    if (provider.recoveryDiagnostics.length < 4000) provider.recoveryDiagnostics.push(event);
  };
  // Protected leases report their reservation first. Verify their network
  // separately after registration so a slow node can still send hello.
  const entries = await provider.control.recover({ onLog });
  const pending = await provider.setupJournal.recover(entries);
  for (const entry of entries) {
    provider.sessions.set(entry.sessionId, {
      ...entry, ...RECOVERING, setupPending: pending.has(entry.sessionId), serial: `${entry.name}:5555`, inspectorRecovery: true, captureDisplay: true,
    });
  }
  await provider.maintain({ onLog, deferGuards: true });
}

// A new broker socket must not inherit the previous socket's proof of readiness.
// Leave in-flight starts under their original boot probe and cancellation lock.
export function beginEmulatorReconnect(sessions) {
  for (const entry of sessions.values()) {
    if (entry.cleanupPending || (entry.startupPending && !entry.recoveryPending)) continue;
    entry.recoveryAbort?.abort();
    delete entry.proxyGuard;
    if (entry.proxyOnly) entry.networkEnabled = null;
    Object.assign(entry, RECOVERING, { revalidate: true });
  }
}

export async function probeRecoveredEmulators(provider, { onLog, deferGuards = false } = {}) {
  const probes = [];
  const pending = [...provider.sessions].filter(([, entry]) => entry.recoveryPending && !entry.cleanupPending);
  // A broken lease must not keep winning the first two places on every pass.
  pending.sort(([, a], [, b]) => (a.guardAttempts ?? 0) - (b.guardAttempts ?? 0));
  let available = GUARD_BATCH - pending.filter(([, entry]) => entry.proxyOnly && entry.recoveryProbe).length;
  for (const [sessionId, entry] of pending) {
    if (entry.proxyOnly && deferGuards) continue;
    if (!entry.recoveryProbe) {
      if (entry.proxyOnly) {
        if (available <= 0) continue;
        available--;
        entry.guardAttempts = (entry.guardAttempts ?? 0) + 1;
      }
      entry.recoveryAbort = new AbortController();
      entry.recoveryProbe = probe(provider, sessionId, entry, entry.recoveryAbort.signal, onLog)
        .catch(() => { /* Keep preparing. The next heartbeat retries the check. */ })
        .finally(() => {
          entry.recoveryProbe = null;
          entry.recoveryAbort = null;
        });
    }
    probes.push(entry.recoveryProbe);
  }
  await Promise.all(probes);
}

async function probe(provider, sessionId, entry, reconnectSignal, onLog) {
  const { control, adb, sessions, inspector } = provider;
  if (entry.revalidate || (entry.proxyOnly && entry.proxyGuard !== SESSION_GUARD)) {
    const proof = await control.verifyRecovery(sessionId, entry.containerId, { signal: reconnectSignal });
    reconnectSignal.throwIfAborted();
    if (Boolean(proof.proxyOnly) !== Boolean(entry.proxyOnly) || proof.containerId !== entry.containerId || !sameDisk(proof.virtualDevice, entry.virtualDevice)) return;
    if (entry.proxyOnly) {
      if (proof.proxyOnly !== true || proof.proxyGuard !== SESSION_GUARD) return;
      entry.proxyGuard = proof.proxyGuard;
    }
    entry.networkEnabled = proof.networkEnabled;
  }

  const signal = AbortSignal.any([reconnectSignal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
  await adb.connect(entry.serial, { signal });
  const result = await adb.run(entry.serial, ['shell', 'getprop', 'sys.boot_completed'],
    { timeoutMs: PROBE_TIMEOUT_MS, maxOutputBytes: 4096, signal });
  signal.throwIfAborted();
  if (sessions.get(sessionId) !== entry || result.exitCode !== 0 || String(result.stdout).trim() !== '1') return;

  if (entry.setupPending) {
    const log = diagnosticReporter(event => onLog?.({ sessionId, ...event }));
    entry.details = await initializeEmulator(adb, provider.capabilities, sessionId, entry, signal, log);
    signal.throwIfAborted();
    if (sessions.get(sessionId) !== entry || entry.cleanupPending) return;
    await provider.setupJournal.complete(sessionId);
    entry.setupPending = false;
  } else {
    entry.details = await probeAndroid(adb, entry.serial, provider.capabilities, { signal });
  }
  signal.throwIfAborted();
  if (entry.inspectorRecovery) {
    await inspector.command(sessionId, entry.serial, { op: 'stop', reason: 'recovery' }).catch(() => {});
    entry.inspectorRecovery = false;
  }
  signal.throwIfAborted();
  // A stop or replacement can win the race at any await, including the final inventory.
  const inventory = await control.inventory({ sessionId, signal });
  signal.throwIfAborted();
  if (sessions.get(sessionId) !== entry || entry.cleanupPending || inventory.length !== 1 ||
      inventory[0].containerId !== entry.containerId || inventory[0].running !== true) return;
  entry.revalidate = false;
  delete entry.guardAttempts;
  onLog?.({ sessionId, code: 'session.android_ready', message: agentMessage('agent.androidReady'), severity: 'info', service: 'agent' });
  entry.bootReady = true;
  entry.startupPending = false;
  entry.recoveryPending = false;
}
