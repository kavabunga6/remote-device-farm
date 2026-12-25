import { agentMessage } from './messages.mjs';
import { setTimeout as delay } from 'node:timers/promises';

export async function waitForAndroidBoot(adb, serial, { signal, timeoutMs = 10 * 60_000, pollMs = 750, probeTimeoutMs = 5000, isRunning, onProbe } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const probeSignal = () => AbortSignal.any([combined, AbortSignal.timeout(Math.min(timeoutMs, probeTimeoutMs))]);
  const assertRunning = async (signal) => {
    if (!isRunning) return;
    let running;
    try { running = await isRunning({ signal }); }
    catch { combined.throwIfAborted(); return; } // An unavailable control API does not prove the container exited.
    combined.throwIfAborted();
    if (running === false) throw new Error(agentMessage('agent.43edc8d561c1'));
  };
  // A working shell already proves the transport is connected. Reconnect only
  // after an error, never on every empty boot property.
  let connected = false;
  try {
    while (true) {
      combined.throwIfAborted();
      await assertRunning(probeSignal());
      const probe = probeSignal();
      let ready = false;
      try {
        // ADB connect retries internally. Bound each probe so it cannot hide a stopped container for minutes.
        if (!connected) await adb.connect(serial, { signal: probe });
        const result = await adb.run(serial, ['shell', 'getprop', 'sys.boot_completed'],
          { timeoutMs: Math.min(timeoutMs, probeTimeoutMs), maxOutputBytes: 4096, signal: probe });
        probe.throwIfAborted();
        connected = result.exitCode === 0;
        await onProbe?.(result.exitCode === 0 ? 'sys.boot_completed=' + String(result.stdout).trim() : 'ADB: ' + String(result.stderr || result.stdout));
        ready = result.exitCode === 0 && String(result.stdout).trim() === '1';
      } catch (error) {
        connected = false;
        combined.throwIfAborted();
        await onProbe?.(agentMessage('agent.bootProbe', { p0: error.message }));
        combined.throwIfAborted();
      }
      if (ready) { await assertRunning(probeSignal()); return; }
      await delay(pollMs, undefined, { signal: combined });
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(agentMessage('agent.1af461dcc07c'));
    if (timeout.aborted) throw new Error(agentMessage('agent.2271047a7f94'));
    throw error;
  }
}
