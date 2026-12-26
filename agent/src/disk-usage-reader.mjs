import { lstatSync, opendirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SNAPSHOT_LIMIT, validSnapshotName } from './snapshot-options.mjs';

// Invoked only inside the isolated, read-only helper. Never read file contents,
// follow a guest symlink or use the logical length of a sparse disk image.
export function allocatedSpace(root) {
  const snapshotRoot = join(root, 'device', 'avd', 'rdf.avd', 'snapshots');
  const volume = lstatSync(root, { bigint: true });
  const snapshots = [];
  let snapshotBytes = 0, quickBootBytes = 0, count = 0;
  const links = new Set();
  function visit(path, depth) {
    if (++count > 50_000 || depth > 32) throw new Error('disk_usage_limit');
    const item = lstatSync(path, { bigint: true });
    if (item.dev !== volume.dev || item.blocks < 0n) throw new Error('disk_usage_unavailable');
    let bytes = Number(item.blocks * 512n);
    if (!item.isDirectory()) {
      if (item.nlink > 1n) {
        if (links.has(item.ino)) return 0;
        links.add(item.ino);
      }
      return bytes;
    }
    const dir = opendirSync(path);
    try {
      for (let entry; (entry = dir.readSync()); ) {
        const child = join(path, entry.name);
        const usedBytes = visit(child, depth + 1);
        bytes += usedBytes;
        if (path !== snapshotRoot) continue;
        snapshotBytes += usedBytes;
        if (!entry.isDirectory()) continue;
        if (entry.name === 'default_boot') quickBootBytes = usedBytes;
        const name = entry.name.slice(4);
        if (entry.name.startsWith('rdf_') && validSnapshotName(name) && snapshots.length < SNAPSHOT_LIMIT) {
          snapshots.push({ name, usedBytes });
        }
      }
    } finally { dir.closeSync(); }
    return bytes;
  }
  const usedBytes = visit(root, 0);
  if (!Number.isSafeInteger(usedBytes)) throw new Error('disk_usage_limit');
  snapshots.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return { usedBytes, snapshotBytes, quickBootBytes, snapshots };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(JSON.stringify(allocatedSpace('/disk'))); }
  catch { process.exitCode = 1; }
}
