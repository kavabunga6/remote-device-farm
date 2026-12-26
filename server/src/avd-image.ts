import { createHash } from 'node:crypto';
import type { Config } from './config.js';
import { IMAGE_REPOSITORY } from './registry.js';

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const CONFIG_TYPES = new Map([
  ['application/vnd.docker.distribution.manifest.v2+json', 'application/vnd.docker.container.image.v1+json'],
  ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.oci.image.config.v1+json'],
]);
const MAX_BYTES = 1024 * 1024;
const MAX_CHECKS = 128;
const checks = new Map<string, Promise<boolean>>();

// Bound streamed bodies even if the registry omits Content-Length. Hash the exact
// bytes from the registry before decoding them, not re-serialized JSON.
async function readDocument(base: URL, digest: string, signal: AbortSignal, size?: number) {
  const manifest = size === undefined;
  const path = `/v2/${IMAGE_REPOSITORY}/${manifest ? 'manifests' : 'blobs'}/${digest}`;
  const response = await fetch(new URL(path, base), {
    signal, redirect: 'error', headers: { Accept: manifest ? [...CONFIG_TYPES.keys()].join(', ') : '*/*' },
  });
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    const header = response.headers.get('docker-content-digest');
    const length = response.headers.get('content-length');
    const type = response.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
    if (response.status !== 200 || (manifest && !CONFIG_TYPES.has(type)) ||
        ((manifest || header !== null) && header !== digest) ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES || (size !== undefined && Number(length) !== size)))) return null;
    const bytes = Buffer.allocUnsafe(size ?? (length === null ? MAX_BYTES : Number(length)));
    let used = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - used) return null;
      bytes.set(value, used);
      used += value.byteLength;
    }
    const body = bytes.subarray(0, used);
    if (((size !== undefined || length !== null) && used !== bytes.length) ||
        'sha256:' + createHash('sha256').update(body).digest('hex') !== digest) return null;
    return { type, data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) };
  } finally {
    await reader.cancel();
  }
}

async function checkImage(url: string, digest: string, snapshots: boolean): Promise<boolean> {
  const base = new URL(url);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
      base.pathname !== '/' || base.search || base.hash) return false;
  const signal = AbortSignal.timeout(1500);
  const manifest = await readDocument(base, digest, signal);
  const image = manifest?.data;
  const config = image?.config;
  if (!manifest || image?.schemaVersion !== 2 || !Array.isArray(image.layers) || image.manifests !== undefined ||
      (image.mediaType !== undefined && image.mediaType !== manifest.type) ||
      config?.mediaType !== CONFIG_TYPES.get(manifest.type) || typeof config.digest !== 'string' || !DIGEST.test(config.digest) ||
      !Number.isSafeInteger(config.size) || config.size <= 0 || config.size > MAX_BYTES) return false;
  const blob = await readDocument(base, config.digest, signal, config.size);
  const labels = blob?.data?.config?.Labels;
  return labels?.['remote-device-farm.contract'] === 'emulator-v1' && labels['remote-device-farm.persistence'] === 'avd-v1' &&
    (!snapshots || labels['remote-device-farm.snapshots'] === 'avd-snapshots-v1');
}

/** Caller has resolved this digest in the built-in repository. Never accept a registry URL from a profile. */
export async function supportsAvdImage(config: Config, digest: string, snapshots = false): Promise<boolean> {
  if (typeof digest !== 'string' || !DIGEST.test(digest)) return false;
  const url = config.internalRegistryUrl ?? 'http://registry:5000';
  const key = url + '@' + digest + (snapshots ? '/snapshots' : '');
  const existing = checks.get(key);
  if (existing) return existing;
  // A digest is immutable. Keep only successful results and in-flight requests.
  if (checks.size >= MAX_CHECKS) checks.delete(checks.keys().next().value!);
  const check = checkImage(url, digest, snapshots).catch(() => false);
  checks.set(key, check);
  const supported = await check;
  if (!supported && checks.get(key) === check) checks.delete(key);
  return supported;
}
