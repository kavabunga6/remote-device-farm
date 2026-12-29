import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tarArchive } from './tar-archive.mjs';

// The catalog and the downloadable kit share exactly the same allowlist.
export const CONTEXT_FILES = [
  ['Dockerfile', 0o644], ['rdf-emulator.sh', 0o755], ['rdf-persistent-avd.sh', 0o644],
  ['rdf-radios.sh', 0o644], ['rdf-snapshots.sh', 0o644], ['adb-auth-gate.sh', 0o755], ['secure-ramdisk.py', 0o644],
  ['ramdisk.py', 0o644], ['import-sdk.py', 0o644], ['xorg.conf', 0o644], ['proxy-env.sh', 0o644],
  ['sdk-proxy.py', 0o644], ['apt-proxy.sh', 0o755],
  ['rdf-video.sh', 0o644], ['modem-loopback.c', 0o644], ['test-modem-loopback.c', 0o644],
  ['qemu-process.h', 0o644], ['x11-threads.c', 0o644],
  ['vp9-parser.c', 0o644], ['test-vp9-parser.c', 0o644], ['build-vp9.sh', 0o644],
];

export async function imageContextFiles(contextDir = new URL('../emulator-image/', import.meta.url)) {
  return Promise.all(CONTEXT_FILES.map(async ([name, mode]) => ({ name, mode, data: Buffer.from((await readFile(new URL(name, contextDir), 'utf8')).replace(/\r\n/g, '\n')) })));
}

export async function readImageContext(contextDir) {
  const files = await imageContextFiles(contextDir);
  const hash = createHash('sha256');
  for (const file of files) hash.update(file.name).update('\0').update(file.data);
  return { tar: tarArchive(files), hash: hash.digest('hex').slice(0, 12) };
}
