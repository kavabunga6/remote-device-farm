import dns from 'node:dns';
import { open, rm, type FileHandle } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AppStoreConfig } from './app-store.js';
import { diagnostic } from './diagnostics.js';

const v4 = (text: string): number[] | null => {
  const parts = text.split('.').map(Number);
  return parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
};

function isPrivateV4(p: number[]): boolean {
  const [a, b, c] = p as [number, number, number, number];
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

function expandV6(address: string): number[] | null {
  let text = address.split('%')[0]!.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const parts = v4(tail[1]!);
    if (!parts) return null;
    text = text.slice(0, -tail[1]!.length) + ((parts[0]! << 8) | parts[1]!).toString(16) + ':' + ((parts[2]! << 8) | parts[3]!).toString(16);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...rest].map(g => parseInt(g, 16));
  return groups.length === 8 && groups.every(g => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

// True for loopback, private, link-local, multicast, reserved and other non-public addresses. Unparseable input counts as private.
export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) { const parts = v4(address); return !parts || isPrivateV4(parts); }
  if (family !== 6) return true;
  const g = expandV6(address);
  if (!g) return true;
  const embedded = (hi: number, lo: number): number[] => [hi >> 8, hi & 255, lo >> 8, lo & 255];
  if (g.slice(0, 5).every(x => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    if (g[5] === 0 && g[6] === 0 && g[7]! <= 1) return true; // :: and ::1
    return isPrivateV4(embedded(g[6]!, g[7]!)); // IPv4-mapped / compatible
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return isPrivateV4(embedded(g[6]!, g[7]!)); // NAT64
  if (g[0] === 0x2002) return isPrivateV4(embedded(g[1]!, g[2]!)); // 6to4
  return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xff00) === 0xff00 ||
    (g[0] === 0x2001 && g[1] === 0x0db8) || g[0] === 0x100 && g[1] === 0;
}

export class DownloadError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

export function parseDownloadUrl(input: unknown, options: Pick<AppStoreConfig, 'allowHttp' | 'allowPrivate'>): URL {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048) throw new DownloadError('invalid_url', diagnostic('app-store.fe01f90356'));
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new DownloadError('invalid_url', diagnostic('app-store.fe01f90356')); }
  if (url.protocol !== 'https:' && !(options.allowHttp && url.protocol === 'http:')) {
    throw new DownloadError('url_not_https', diagnostic('app-store.fbce5697d8'));
  }
  if (url.username || url.password) throw new DownloadError('url_credentials', diagnostic('app-store.3b032d309c'));
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new DownloadError('invalid_url', diagnostic('app-store.fe01f90356'));
  if (!options.allowPrivate && net.isIP(host) && isPrivateAddress(host)) throw new DownloadError('url_private', diagnostic('app-store.429a35a574'));
  return url;
}

// Host name only, safe for audit records (no path, no query).
export const urlHostLabel = (url: URL): string => url.hostname.replace(/[^A-Za-z0-9.-]/g, '').slice(0, 100);

// DNS lookup that rejects non-public results, so the connection goes to an address that was checked.
function guardedLookup(allowPrivate: boolean) {
  return (hostname: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void): void => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) { callback(error); return; }
      const list = addresses as dns.LookupAddress[];
      if (!allowPrivate && list.some(item => isPrivateAddress(item.address))) {
        callback(new DownloadError('url_private', diagnostic('app-store.429a35a574'))); return;
      }
      if (options.all) callback(null, list); else callback(null, list[0]!.address, list[0]!.family);
    });
  };
}

const MAX_REDIRECTS = 3;

// Reserve the caller's fresh path before starting I/O. Only a download that
// created the file can remove it. Close pending writes before cleanup.
export async function downloadToFile(rawUrl: string, destination: string,
  options: Pick<AppStoreConfig, 'allowHttp' | 'allowPrivate' | 'maxFileBytes'>, timeoutMs = 60_000): Promise<{ size: number; url: URL }> {
  const deadline = Date.now() + timeoutMs;
  let url = parseDownloadUrl(rawUrl, options);
  const target = await open(destination, 'wx', 0o600);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const outcome = await fetchOnce(url, target, options, Math.max(1, deadline - Date.now()));
      if (outcome.redirect) {
        if (hop === MAX_REDIRECTS) throw new DownloadError('too_many_redirects', diagnostic('app-store.79311a1637'));
        url = parseDownloadUrl(new URL(outcome.redirect, url).toString(), options);
        continue;
      }
      await target.close();
      return { size: outcome.size, url };
    }
    throw new DownloadError('too_many_redirects', diagnostic('app-store.79311a1637'));
  } catch (error) {
    try { await target.close(); }
    finally { await rm(destination, { force: true }); }
    throw error;
  }
}

function fetchOnce(url: URL, target: FileHandle, options: Pick<AppStoreConfig, 'allowPrivate' | 'maxFileBytes'>,
  timeoutMs: number): Promise<{ size: number; redirect?: string }> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    let out: ReturnType<FileHandle['createWriteStream']> | undefined;
    const finish = (error: Error | null, value?: { size: number; redirect?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { request.destroy(); out?.destroy(); reject(error); } else resolve(value!);
    };
    const request = transport.request(url, {
      method: 'GET', lookup: guardedLookup(options.allowPrivate) as never, agent: false,
      headers: { 'User-Agent': 'remote-device-farm', Accept: '*/*', 'Accept-Encoding': 'identity' },
    }, response => {
      if (settled) { response.destroy(); return; }
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location;
        // No body from an intermediate response belongs to the download.
        response.destroy();
        request.destroy();
        if (!location) finish(new DownloadError('download_failed', diagnostic('app-store.a262d54e7e')));
        else finish(null, { size: 0, redirect: location });
        return;
      }
      if (status !== 200) { response.resume(); finish(new DownloadError('download_failed', diagnostic('app-store.631152c1e9', { p0: status }))); return; }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > options.maxFileBytes) {
        response.resume(); finish(new DownloadError('app_too_large', diagnostic('app-store.eae9ef1eb2'))); return;
      }
      let size = 0;
      // FileHandle streams retain the handle until destruction. Let the stream
      // close itself and wait for close before handing the file to the caller.
      out = target.createWriteStream();
      out.on('error', error => finish(error));
      out.once('close', () => {
        if (out?.writableFinished) finish(null, { size });
        else finish(new DownloadError('download_failed', diagnostic('app-store.7e3ecb6ac9')));
      });
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > options.maxFileBytes) finish(new DownloadError('app_too_large', diagnostic('app-store.eae9ef1eb2')));
      });
      response.on('error', error => finish(error));
      response.on('aborted', () => finish(new DownloadError('download_failed', diagnostic('app-store.7e3ecb6ac9'))));
      response.pipe(out);
    });
    const timer = setTimeout(() => finish(new DownloadError('download_timeout', diagnostic('app-store.f1260eb926'))), timeoutMs);
    request.on('error', error => finish(error instanceof DownloadError ? error : new DownloadError('download_failed', diagnostic('app-store.4f9adb2b15'))));
    request.end();
  });
}
