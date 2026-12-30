import { spawn } from 'node:child_process';
import { validateRemoval } from './storage.mjs';

const GC_TIMEOUT_MS = 24 * 60 * 60_000;

export function runGc(spawnProcess = spawn) {
  return new Promise((resolve, reject) => {
    // Untagged published manifests are legitimate. Never pass --delete-untagged.
    const child = spawnProcess('registry', ['garbage-collect', '/etc/docker/registry/config.yml'], { stdio: ['ignore', 'inherit', 'inherit'] });
    const timeout = setTimeout(() => child.kill('SIGKILL'), GC_TIMEOUT_MS);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('exit', code => { clearTimeout(timeout); code === 0 ? resolve() : reject(new Error('GC failed')); });
  });
}

/** Always stop Distribution before mark-and-sweep and restart it even when GC fails. */
export async function runCleanup({ job, drain, inventory, remove, stop, gc, restart, save }) {
  job.state = 'running'; job.stage = 'draining'; await save();
  await drain();
  const snapshot = await inventory();
  if (snapshot.repositories.some(repo => repo !== 'rdf-emulator')) throw new Error('Shared registry cannot be collected');
  validateRemoval(snapshot.items, job.digests);
  job.stage = 'deleting'; await save();
  for (const digest of job.digests) { await remove(digest); job.deleted.push(digest); await save(); }
  job.stage = 'collecting'; await save();
  await stop();
  try { await gc(); } finally { await restart(); }
  job.state = 'done'; job.stage = 'done';
}
