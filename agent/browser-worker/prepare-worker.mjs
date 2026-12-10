import { createHash } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { baseImage as validBaseImage, fail, vendorUrls, validateLock } from './worker-lock.mjs';

// Redirects are deliberately rejected: a new CDN needs an explicit source review.
export async function prepareWorker({ browser, version, lockPath, artifacts, lock, baseImage }, fetcher = fetch) {
  const urls = vendorUrls(browser, version);
  if (lock) validateLock(lock, browser, version);
  if (baseImage !== undefined && (lock || !validBaseImage(baseImage))) fail('Invalid base image or existing lock override');
  let lockHandle;
  let createdDirectory = false;
  try {
    if (!lock) lockHandle = await open(lockPath, 'wx', 0o600);
    await mkdir(artifacts, { mode: 0o700 });
    createdDirectory = true;
    const result = { browser, version, ...urls, ...(baseImage ? { baseImage } : {}) };
    for (const [urlKey, hashKey, name] of [
      ['browserUrl', 'browserSha256', 'browser.archive'], ['driverUrl', 'driverSha256', 'driver.zip'],
    ]) {
      const response = await fetcher(urls[urlKey], { redirect: 'error', signal: AbortSignal.timeout(300_000) });
      if (response.status !== 200 || !response.body || (response.url && response.url !== urls[urlKey])) fail('Vendor download failed; no fallback or version substitution');
      const output = await open(join(artifacts, name), 'wx', 0o600);
      const hash = createHash('sha256');
      let size = 0;
      try {
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > 1_000_000_000) fail('Vendor archive exceeds size limit');
          hash.update(chunk);
          await output.writeFile(chunk);
        }
      } finally { await output.close(); }
      if (!size) fail('Empty vendor archive');
      result[hashKey] = hash.digest('hex');
      if (lock && result[hashKey] !== lock[hashKey]) fail('Downloaded artifact SHA-256 mismatch');
    }
    if (lockHandle) await lockHandle.writeFile(`${JSON.stringify(result, null, 2)}\n`);
    return lock ?? result;
  } catch (error) {
    if (createdDirectory) await rm(artifacts, { recursive: true, force: true });
    if (lockHandle) {
      await lockHandle.close();
      lockHandle = undefined;
      await rm(lockPath, { force: true });
    }
    throw error;
  } finally { await lockHandle?.close(); }
}
