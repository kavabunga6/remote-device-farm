import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vendorUrls } from './worker-lock.mjs';

export const version = '142.0.3595.94';
export const hash = value => createHash('sha256').update(value).digest('hex');
export function fixtureLock(browser = 'edge') {
  return { browser, version, ...vendorUrls(browser, version), browserSha256: hash('browser'), driverSha256: hash('driver') };
}
export async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rdf-worker-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
export function fakeFetch(calls = []) {
  return async (url, options) => {
    calls.push({ url, options });
    return new Response(url.endsWith('driver_linux64.zip') || url.endsWith('chromedriver-linux64.zip') ? 'driver' : 'browser');
  };
}
export async function writeLock(directory, lock = fixtureLock()) {
  const path = join(directory, 'operator.json');
  await writeFile(path, JSON.stringify(lock));
  return path;
}
