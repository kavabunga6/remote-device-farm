import { constants } from 'node:fs';
import { open, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const maxBytes = 4 * 1024 * 1024;
const validator = fileURLToPath(new URL('../scripts/ios-simulator-app.py', import.meta.url));
const short = (s, limit = 200) => typeof s === 'string' ? s.replace(/[\x00-\x1f]/g, ' ').slice(0, limit) : '';
const integer = n => Number.isSafeInteger(n) && n >= 0;
const hex = n => '0x' + n.toString(16);
const armOrIntel = arch => ['arm64', 'arm64e', 'x86_64', 'x86_64h'].includes(arch);

function parseIps(text) {
  try { return JSON.parse(text); }
  catch {
    // Apple's .ips files start with a single-line metadata object.
    const newline = text.indexOf('\n');
    if (newline < 0) return null;
    try { JSON.parse(text.slice(0, newline)); return JSON.parse(text.slice(newline + 1)); }
    catch { return null; }
  }
}

export function leaseCrash(text, apps) {
  const data = parseIps(text);
  if (!data || !uuid.test(data.incident) || typeof data.procPath !== 'string') return null;
  const marker = '/Containers/Bundle/Application/';
  const index = data.procPath.lastIndexOf(marker);
  if (index < 0) return null;
  const [containerId, bundle, executable, extra] = data.procPath.slice(index + marker.length).split('/');
  if (!uuid.test(containerId) || !bundle?.endsWith('.app') || !executable || extra !== undefined) return null;
  const app = apps.get(containerId.toUpperCase());
  if (!app || app.bundleId !== data.bundleInfo?.CFBundleIdentifier || app.bundle !== bundle || app.executable !== executable) return null;
  const when = Date.parse(String(data.captureTime).replace(/^(\d{4}-\d\d-\d\d) /, '$1T').replace(/ ([+-]\d\d)(\d\d)$/, '$1:$2'));
  if (!Number.isFinite(when) || !Number.isFinite(app.installedAt) || when < app.installedAt) return null;
  const images = data.usedImages;
  if (!Array.isArray(images) || !Array.isArray(data.threads)) return null;
  const thread = data.threads.findIndex(t => t?.triggered === true);
  const fault = thread >= 0 ? thread : data.faultingThread;
  if (!integer(fault) || !Array.isArray(data.threads[fault]?.frames)) return null;
  const frames = data.threads[fault].frames.slice(0, 256).flatMap(f => {
    const image = images[f?.imageIndex];
    if (!image || !integer(f.imageOffset) || !integer(image.base) || !integer(image.base + f.imageOffset)) return [];
    return [{ image: short(image.name || path.basename(String(image.path || ''))), uuid: uuid.test(image.uuid) ? image.uuid.toUpperCase() : '',
      arch: short(image.arch, 16), base: image.base, address: image.base + f.imageOffset, offset: f.imageOffset, symbol: short(f.symbol, 500) }];
  });
  return { incident: data.incident.toUpperCase(), bundleId: app.bundleId, when: new Date(when).toISOString(),
    exception: [short(data.exception?.type), short(data.exception?.signal)].filter(Boolean).join(' · '), thread: fault, frames };
}

export async function collectLeaseCrashes(directory, apps, incident, signal) {
  const reports = [];
  if (!apps?.size) return reports;
  const candidates = [];
  let dir;
  try { dir = await opendir(directory); }
  catch (error) { if (error.code === 'ENOENT') return reports; throw error; }
  const names = [...new Set([...apps.values()].flatMap(app => ['-', '_'].map(sep => app.executable.toLowerCase() + sep)))];
  for await (const entry of dir) {
    signal.throwIfAborted();
    if (entry.isFile() && entry.name.endsWith('.ips') && names.some(prefix => entry.name.toLowerCase().startsWith(prefix))) candidates.push(entry.name);
  }
  // Timestamped filenames sort by recency per executable. Retain the newest from each app.
  const recent = new Set(names.flatMap(prefix => candidates.filter(n => n.toLowerCase().startsWith(prefix)).sort().reverse().slice(0, 40)));
  const earliest = Math.min(...[...apps.values()].map(a => a.installedAt));
  for (const name of recent) {
    signal.throwIfAborted();
    let file;
    try {
      file = await open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes || stat.mtimeMs + 1000 < earliest) continue;
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== bytes.length) continue;
      const report = leaseCrash(bytes.toString('utf8'), apps);
      if (report && (!incident || report.incident === incident)) {
        if (incident) return [report];
        const { frames, ...summary } = report;
        reports.push(summary);
      }
    } catch (error) { if (!['ENOENT', 'ELOOP'].includes(error.code)) throw error; }
    finally { await file?.close(); }
  }
  return reports.sort((a,b) => b.when.localeCompare(a.when)).slice(0, 100);
}

export async function symbolicate(report, files, execute, signal) {
  const resolved = new Set();
  let matched = false;
  for (const file of files) {
    const slices = await execute('/usr/bin/xcrun', ['dwarfdump', '--uuid', file], { signal, timeout: 15000 });
    for (const match of slices.matchAll(/^UUID:\s*([\da-f-]+)\s+\(([^)]+)\)/gim)) {
      const [, id, arch] = match;
      if (!uuid.test(id) || !armOrIntel(arch)) continue;
      const frames = report.frames.filter(f => f.uuid === id.toUpperCase() && f.arch === arch);
      if (frames.length) matched = true;
      for (const base of new Set(frames.map(f => f.base))) {
        const batch = frames.filter(f => f.base === base);
        const output = await execute('/usr/bin/xcrun', ['atos', '-arch', arch, '-o', file, '-l', hex(base), ...batch.map(f => hex(f.address))],
          { signal, timeout: 20000, maxBuffer: 512 * 1024 });
        const lines = output.trimEnd().split(/\r?\n/);
        if (lines.length !== batch.length) continue;
        lines.forEach((line, i) => {
          if (line && !/^0x[\da-f]+\b/i.test(line)) { batch[i].symbol = short(line, 500); resolved.add(batch[i]); }
        });
      }
    }
  }
  return { ...report, matched, resolved: resolved.size };
}

export async function simulatorCrashes(entry, requested, signal, archive, execute) {
  if (requested !== undefined && (typeof requested !== 'string' || !uuid.test(requested))) throw new Error('Invalid incident ID');
  const results = await collectLeaseCrashes(path.join(homedir(), 'Library', 'Logs', 'DiagnosticReports'), entry.crashInstalls, requested?.toUpperCase(), signal);
  if (!requested) return { reports: results };
  if (!results.length) throw new Error('Crash report unavailable');
  if (!archive) return results[0];
  const relative = JSON.parse(await execute('/usr/bin/python3', ['-I', validator, archive.zip, archive.dest, 'dsym'], { signal, timeout: 90000 }));
  return symbolicate(results[0], relative.map(p => path.join(archive.dest, p)), execute, signal);
}
