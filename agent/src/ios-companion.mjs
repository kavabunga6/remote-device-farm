import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// The CLI's UDID discovery creates detached companions in /tmp/idb. Keep a
// private Unix socket and direct ownership of this lease's child instead.
export async function openIosCompanion(udid, idbPath, env, signal) {
  signal.throwIfAborted();
  const dir = await mkdtemp('/tmp/rdf-idb-');
  const socket = join(dir, 'device.sock');
  const child = spawn(join(dirname(idbPath), 'idb_companion'),
    ['--udid', udid, '--only', 'simulator', '--grpc-domain-sock', socket, '--terminate-offline', '1'],
    { env, stdio: 'ignore' });
  let ended = false, termination;
  const closed = new Promise(resolve => {
    child.once('error', () => {});
    child.once('close', resolve);
  }).finally(async () => {
    ended = true; clearTimeout(termination);
    signal.removeEventListener('abort', stop);
    await rm(dir, { recursive: true, force: true });
  });
  function stop() {
    if (ended || termination || !child.pid) return;
    child.kill('SIGTERM');
    termination = setTimeout(() => { if (!ended) child.kill('SIGKILL'); }, 2000);
  }
  signal.addEventListener('abort', stop, { once: true });
  try {
    for (let i = 0; i < 120; i++) {
      signal.throwIfAborted();
      if (ended) throw new Error('Simulator companion stopped');
      if (await stat(socket).then(s => s.isSocket(), e => { if (e.code !== 'ENOENT') throw e; return false; })) {
        signal.throwIfAborted();
        return { socket, closed };
      }
      await delay(50, undefined, { signal });
    }
    throw new Error('Simulator companion did not become ready');
  } catch (error) { stop(); await closed; throw error; }
}

export function leaseService(entry, key, open) {
  if (entry[key]) return entry[key];
  const pending = Promise.resolve().then(() => { entry.controller.signal.throwIfAborted(); return open(); });
  entry[key] = pending;
  const done = pending.then(service => service.closed).catch(() => {}).finally(() => {
    if (entry[key] === pending) delete entry[key];
    entry.operations.delete(done);
  });
  entry.operations.add(done);
  return pending;
}

// One local RPC client per manual lease. Never replay a command after dispatch:
// a failed acknowledgement does not prove that the simulator missed the input.
export async function openIosPointer(udid, socket, idbPath, env, signal) {
  const interpreter = join(dirname(await realpath(idbPath)), 'python');
  signal.throwIfAborted();
  const script = fileURLToPath(new URL('../scripts/ios-pointer.py', import.meta.url));
  const child = spawn(interpreter, ['-I', '-u', script, udid, socket], { env, stdio: ['pipe','pipe','ignore'] });
  return connectIosPointer(child, signal);
}

export async function connectIosPointer(child, signal) {
  const lines = createInterface({ input: child.stdout });
  let pending, ended = false;
  function stop() { if (child.pid && !ended) child.kill('SIGKILL'); }
  child.once('error', () => {});
  child.stdin.on('error', stop);
  lines.on('error', stop);
  const closed = new Promise(resolve => child.once('close', resolve)).finally(() => {
    ended = true; lines.close(); signal.removeEventListener('abort', stop);
    pending?.reject(new Error('Simulator pointer service stopped'));
  });
  signal.addEventListener('abort', stop, { once: true });
  function response(ms) {
    if (ended || pending) throw new Error('Simulator pointer service unavailable');
    const timer = setTimeout(stop, ms);
    return new Promise((resolve, reject) => { pending = { resolve, reject }; })
      .finally(() => { clearTimeout(timer); pending = undefined; });
  }
  lines.on('line', line => {
    if (line === 'ok' || line === 'busy') pending?.resolve(line === 'ok');
    else if (line === 'unsupported') pending?.resolve('unsupported');
    else {
      if (/^error:\w+:\w+:\d+$/.test(line)) console.warn('iOS pointer', line);
      pending?.reject(new Error('Simulator rejected pointer input'));
    }
  });
  try {
    await response(12000);
    return { closed, async send(input, requestSignal) {
      requestSignal.throwIfAborted();
      const reply = response(3000);
      // Once written the HID event cannot be revoked. Drain exactly its
      // reply even if the viewer disconnects. Killing the worker here would
      // strand the finger and lose the next authorized release. Lease abort
      // and the per-reply timeout still terminate the process.
      try { child.stdin.write(JSON.stringify(input) + '\n'); }
      catch (error) { pending.reject(error); stop(); }
      return await reply;
    } };
  } catch (error) { stop(); await closed; throw error; }
}
