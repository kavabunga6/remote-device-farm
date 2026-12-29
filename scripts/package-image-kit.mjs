// Build an offline source bundle, never a tarball of the working directory.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { assertPublicText } from './wiki-privacy.mjs';
import { imageContextFiles } from '../agent/src/emulator-image-context.mjs';
import { tarArchive } from '../agent/src/tar-archive.mjs';

export const kitName = 'rdf-image-kit-v1.tar.gz';

export async function buildImageKit() {
  const files = await imageContextFiles();
  for (const file of ['LICENSE', 'NOTICE', 'THIRD_PARTY.md', 'deploy/emulator/image-kit/README.md',
    'deploy/emulator/image-kit/README.en.md',
    'deploy/emulator/image-kit/Dockerfile.android']) {
    const source = await readFile(new URL('../' + file, import.meta.url), 'utf8');
    files.push({ name: basename(file), data: Buffer.from(source.replace(/\r\n/g, '\n')), mode: 0o644 });
  }
  for (const { name, data } of files) assertPublicText(name, data);
  const bytes = gzipSync(tarArchive(files), { level: 9 });
  // RFC 1952 §2.3.1: omit the host OS so Windows and Linux produce the same download.
  bytes[9] = 255;
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function writeImageKit(directory) {
  const { bytes, sha256 } = await buildImageKit();
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, kitName), bytes);
  await writeFile(join(directory, kitName + '.sha256'), sha256 + '  ' + kitName + '\n');
  return sha256;
}

if (import.meta.main) {
  const directory = 'build/image-kit';
  console.log(await writeImageKit(directory), join(directory, kitName));
}
