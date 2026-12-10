import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const fail = message => { throw new Error(message); };
export const exactVersion = value => typeof value === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value);
export const baseImage = value => typeof value === 'string' && /^debian:bookworm-slim(?:@sha256:[a-f0-9]{64})?$/.test(value);
export const taggedImage = value => typeof value === 'string' && value.length <= 300 &&
  /^(?:[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/)?[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value) &&
  !/:latest$/i.test(value);

export function vendorUrls(browser, version) {
  if (!['chrome', 'edge'].includes(browser) || !exactVersion(version)) fail('Exact four-part vendor version required');
  return browser === 'chrome' ? {
    browserUrl: `https://storage.googleapis.com/chrome-for-testing-public/${version}/linux64/chrome-linux64.zip`,
    driverUrl: `https://storage.googleapis.com/chrome-for-testing-public/${version}/linux64/chromedriver-linux64.zip`,
  } : {
    browserUrl: `https://packages.microsoft.com/repos/edge/pool/main/m/microsoft-edge-stable/microsoft-edge-stable_${version}-1_amd64.deb`,
    driverUrl: `https://msedgedriver.microsoft.com/${version}/edgedriver_linux64.zip`,
  };
}

export function validateLock(lock, browser, version) {
  const fields = ['browser', 'version', 'browserUrl', 'driverUrl', 'browserSha256', 'driverSha256', 'baseImage'];
  if (!lock || typeof lock !== 'object' || Array.isArray(lock) || Object.keys(lock).some(key => !fields.includes(key))) fail('Invalid lock fields');
  if (lock.browser !== browser || lock.version !== version) fail('Lock browser/version mismatch');
  const urls = vendorUrls(browser, version);
  for (const key of Object.keys(urls)) if (lock[key] !== urls[key]) fail('Lock URL is not the exact trusted vendor URL');
  for (const key of ['browserSha256', 'driverSha256']) {
    if (typeof lock[key] !== 'string' || !/^[a-f0-9]{64}$/.test(lock[key])) fail('Lock requires lowercase SHA-256 hashes');
  }
  if (lock.baseImage !== undefined && !baseImage(lock.baseImage)) fail('Invalid Debian bookworm base image/digest');
  return lock;
}

export async function fileHash(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('Artifact must be a regular file');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyArtifacts(directory, lock) {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('Invalid artifact directory');
  const names = await readdir(directory);
  if (names.length !== 2 || !names.includes('browser.archive') || !names.includes('driver.zip')) fail('Artifact directory must contain only browser.archive and driver.zip');
  for (const [name, key] of [['browser.archive', 'browserSha256'], ['driver.zip', 'driverSha256']]) {
    if (await fileHash(join(directory, name)) !== lock[key]) fail('Artifact SHA-256 mismatch');
  }
}
