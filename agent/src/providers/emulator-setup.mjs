import { diagnostic } from '../diagnostics.mjs';
import { emulatorSerial } from '../emulator-identity.mjs';
import { agentMessage } from '../messages.mjs';
import { probeAndroid } from './android-capabilities.mjs';

function unconfirmed(log, field) {
  log('session.android_identity_unconfirmed', agentMessage('agent.androidIdentityUnconfirmed', { field }), 'warning');
}

async function applySetting(adb, serial, sessionId, namespace, key, value, signal, log) {
  try {
    const args = ['shell', 'settings', '--user', 'current'];
    const result = await adb.run(serial, [...args, 'put', namespace, key, value], { timeoutMs: 5000, signal });
    if (result.exitCode !== 0) throw new Error(agentMessage('agent.androidRejected', { p0: key }));
    if (key === 'device_name') {
      // Some builds accept the settings command without applying it.
      signal?.throwIfAborted();
      const actual = await adb.run(serial, [...args, 'get', namespace, key], { timeoutMs: 2000, maxOutputBytes: 512, signal });
      if (actual.exitCode !== 0 || actual.truncated || actual.stdout?.trim() !== value) unconfirmed(log, key);
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (key === 'device_name') unconfirmed(log, key);
    else console.warn(diagnostic('emulator.51d8cb245f', { p0: key, p1: sessionId, p2: error.message }));
  }
}

export async function initializeEmulator(adb, capabilities, sessionId, entry, signal, log) {
  signal?.throwIfAborted();
  const { serial, androidSerial, existingDisk, reusedContainer } = entry;
  // Never overwrite a user's settings on a disk restart or command replay.
  const defaults = reusedContainer || !(entry.firstBoot ?? !existingDisk) ? [] : [
    ['system', 'screen_off_timeout', '2147483647'],
    ['system', 'show_touches', '1'],
    ['global', 'device_name', androidSerial ?? emulatorSerial(sessionId)],
  ];
  // Inspect the same property dump used to probe the SDK. No raw device
  // identifiers or output from ADB belong in the session log or heartbeat.
  const results = await Promise.allSettled([
    probeAndroid(adb, serial, capabilities, { signal, expectedSerial: androidSerial }),
    ...defaults.map(([namespace, key, value]) => applySetting(adb, serial, sessionId, namespace, key, value, signal, log)),
  ]);
  // Drain all in-flight ADB commands before handing a cancelled start to cleanup.
  signal?.throwIfAborted();
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  const { serialConfirmed, ...details } = results[0].value;
  if (serialConfirmed === false) unconfirmed(log, 'ro.serialno');
  return details;
}
