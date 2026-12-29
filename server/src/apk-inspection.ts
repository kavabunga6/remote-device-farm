import { open } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import { inspectApkSet } from '../../shared/apk-set-guard.mjs';
import { diagnostic } from './diagnostics.js';

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

export const hasZipMagic = (head: Buffer): boolean =>
  head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;

type ZipEntry = { name: string; method: number; compressedSize: number; size: number; offset: number };

// Reads the central directory from the end of the file; never loads the whole archive.
async function readCentralDirectory(file: string): Promise<{ entries: ZipEntry[]; fd: Awaited<ReturnType<typeof open>> }> {
  const fd = await open(file, 'r');
  try {
    const { size } = await fd.stat();
    const tailLength = Math.min(size, 65_557);
    const tail = Buffer.alloc(tailLength);
    await fd.read(tail, 0, tailLength, size - tailLength);
    let eocd = -1;
    for (let i = tailLength - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error(diagnostic('app-store.b4524e9ad2'));
    const count = tail.readUInt16LE(eocd + 10);
    const dirSize = tail.readUInt32LE(eocd + 12);
    const dirOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || dirOffset === 0xffffffff || dirSize > 16 * 1024 * 1024 || dirOffset + dirSize > size) throw new Error(diagnostic('app-store.78e6fe8a57'));
    const dir = Buffer.alloc(dirSize);
    await fd.read(dir, 0, dirSize, dirOffset);
    const entries: ZipEntry[] = [];
    let pos = 0;
    for (let n = 0; n < count && pos + 46 <= dir.length; n++) {
      if (dir.readUInt32LE(pos) !== 0x02014b50) throw new Error(diagnostic('app-store.254fa94404'));
      const nameLength = dir.readUInt16LE(pos + 28);
      const extraLength = dir.readUInt16LE(pos + 30);
      const commentLength = dir.readUInt16LE(pos + 32);
      if (pos + 46 + nameLength > dir.length) throw new Error(diagnostic('app-store.254fa94404'));
      entries.push({
        name: dir.toString('utf8', pos + 46, pos + 46 + nameLength), method: dir.readUInt16LE(pos + 10),
        compressedSize: dir.readUInt32LE(pos + 20), size: dir.readUInt32LE(pos + 24), offset: dir.readUInt32LE(pos + 42),
      });
      pos += 46 + nameLength + extraLength + commentLength;
    }
    return { entries, fd };
  } catch (error) {
    await fd.close();
    throw error;
  }
}

async function readEntry(fd: Awaited<ReturnType<typeof open>>, entry: ZipEntry): Promise<Buffer> {
  if (entry.size > MAX_MANIFEST_BYTES || entry.compressedSize > MAX_MANIFEST_BYTES) throw new Error(diagnostic('app-store.a2896e86ce'));
  const local = Buffer.alloc(30);
  await fd.read(local, 0, 30, entry.offset);
  if (local.readUInt32LE(0) !== 0x04034b50) throw new Error(diagnostic('app-store.2059dd5452'));
  const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  const raw = Buffer.alloc(entry.compressedSize);
  await fd.read(raw, 0, raw.length, start);
  if (entry.method === 0) return raw;
  if (entry.method === 8) return inflateRawSync(raw, { maxOutputLength: MAX_MANIFEST_BYTES });
  throw new Error(diagnostic('app-store.a48ce61933'));
}

export type ApkInfo = { packageName?: string; versionName?: string };

// Resolves to null when the file is not a ZIP with AndroidManifest.xml; manifest parse problems only drop the fields.
export async function inspectApk(file: string): Promise<ApkInfo | null> {
  let directory;
  try { directory = await readCentralDirectory(file); } catch { return null; }
  try {
    const entry = directory.entries.find(item => item.name === 'AndroidManifest.xml');
    if (!entry) return null;
    try { return parseManifest(await readEntry(directory.fd, entry)); } catch { return {}; }
  } finally {
    await directory.fd.close();
  }
}

export async function inspectApplication(file: string, name: string): Promise<ApkInfo | null> {
  if (/\.apk$/i.test(name)) return inspectApk(file);
  if (!/\.(apks|zip)$/i.test(name)) return null;
  try { await inspectApkSet(file, /\.apks$/i.test(name)); return {}; } catch { return null; }
}

// Minimal AXML reader: string pool plus the attributes of the root <manifest> element.
export function parseManifest(buffer: Buffer): ApkInfo {
  if (buffer.length < 8 || buffer.readUInt16LE(0) !== 0x0003) throw new Error(diagnostic('app-store.729cb0851a'));
  let pool: string[] = [];
  let pos = buffer.readUInt16LE(2);
  const info: ApkInfo = {};
  while (pos + 8 <= buffer.length) {
    const type = buffer.readUInt16LE(pos);
    const headerSize = buffer.readUInt16LE(pos + 2);
    const size = buffer.readUInt32LE(pos + 4);
    if (size < 8 || pos + size > buffer.length) throw new Error(diagnostic('app-store.9a39793e1b'));
    if (type === 0x0001) pool = readStringPool(buffer.subarray(pos, pos + size));
    else if (type === 0x0102) {
      const base = pos + 16;
      const nameIndex = buffer.readUInt32LE(base + 4);
      if (pool[nameIndex] !== 'manifest') throw new Error(diagnostic('app-store.757f9fbe55'));
      const attrStart = base + buffer.readUInt16LE(base + 8);
      const attrSize = buffer.readUInt16LE(base + 10);
      const attrCount = buffer.readUInt16LE(base + 12);
      if (attrSize < 20) throw new Error(diagnostic('app-store.c54b483e30'));
      for (let i = 0; i < attrCount && attrStart + (i + 1) * attrSize <= pos + size; i++) {
        const at = attrStart + i * attrSize;
        const name = pool[buffer.readUInt32LE(at + 4)];
        const rawIndex = buffer.readUInt32LE(at + 8);
        const valueType = buffer.readUInt8(at + 15);
        const data = buffer.readUInt32LE(at + 16);
        const text = rawIndex !== 0xffffffff ? pool[rawIndex] : valueType === 0x03 ? pool[data] : undefined;
        if (name === 'package' && text) info.packageName = text.slice(0, 255);
        if (name === 'versionName' && text) info.versionName = text.slice(0, 100);
      }
      return info;
    }
    pos += Math.max(size, headerSize);
  }
  throw new Error(diagnostic('app-store.233b1c2053'));
}

function readStringPool(chunk: Buffer): string[] {
  const count = chunk.readUInt32LE(8);
  const flags = chunk.readUInt32LE(16);
  const stringsStart = chunk.readUInt32LE(20);
  const headerSize = chunk.readUInt16LE(2);
  if (count > 200_000 || headerSize + count * 4 > chunk.length) throw new Error(diagnostic('app-store.e8d73d8d01'));
  const utf8 = (flags & 0x100) !== 0;
  const strings: string[] = [];
  for (let i = 0; i < count; i++) {
    let at = stringsStart + chunk.readUInt32LE(headerSize + i * 4);
    if (at >= chunk.length) { strings.push(''); continue; }
    if (utf8) {
      const readLength = (): number => {
        let value = chunk.readUInt8(at++);
        if (value & 0x80) value = ((value & 0x7f) << 8) | chunk.readUInt8(at++);
        return value;
      };
      readLength();
      const bytes = readLength();
      strings.push(chunk.toString('utf8', at, Math.min(at + bytes, chunk.length)));
    } else {
      let length = chunk.readUInt16LE(at);
      at += 2;
      if (length & 0x8000) { length = ((length & 0x7fff) << 16) | chunk.readUInt16LE(at); at += 2; }
      strings.push(chunk.toString('utf16le', at, Math.min(at + length * 2, chunk.length)));
    }
  }
  return strings;
}
