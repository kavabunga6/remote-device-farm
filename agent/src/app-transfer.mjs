import { diagnostic } from './diagnostics.mjs';
import { installApkSet } from './apk-sets.mjs';
import { installApkFiles } from './apk-install.mjs';
import { isStorageFailure, pushAndroidFile, storageFull, uploadTimeoutMs } from './android-upload.mjs';
import { runProcess } from './adb.mjs';
import { agentMessage } from './messages.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, open, readdir, realpath, rm, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const IDLE_MS = 120_000;
const MAX_ACTIVE = 4;

const validName = name => typeof name === 'string' && name.length > 0 && Buffer.byteLength(name) <= 240 &&
  !/[\\/\p{C}]/u.test(name) && name !== '.' && name !== '..';

// Only the dedicated Compose volume is exclusive to this agent process. Never
// scan the shared temporary directory, a custom path, or a link to another root.
export async function recoverUploadDirectories(root, fs = { lstat, readdir, realpath, rm }) {
  if (root !== '/var/lib/rdf-transfers' || await fs.realpath(root) !== root) return;
  const owner = await fs.lstat(root);
  if (!owner.isDirectory() || owner.uid !== 10001) return;
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^rdf-app-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const directory = path.posix.join(root, entry.name);
    const details = await fs.lstat(directory);
    if (!details.isDirectory() || details.uid !== owner.uid || (details.mode & 0o077)) continue;
    await fs.rm(directory, { recursive: true, force: true });
  }
}

// Only the current chunk is held in memory. The mode is fixed at admission.
export class AppTransfers {
  constructor(adb, { tmpRoot = os.tmpdir(), idleMs = IDLE_MS, stat = statfs } = {}) {
    this.adb = adb;
    this.tmpRoot = tmpRoot;
    this.idleMs = idleMs;
    this.stat = stat;
    this.admission = Promise.resolve();
    this.active = new Map();
    this.opening = new Set();
  }

  async begin(sessionId, { name, size, sha256, install = true }) {
    if (typeof install !== 'boolean' || !validName(name)) throw new Error(diagnostic('adb.39c988b77a'));
    if (install && !/\.(apk|apks|zip)$/i.test(name)) throw new Error(agentMessage('apps.invalidSet'));
    if (!Number.isSafeInteger(size) || size < 1) throw new Error(diagnostic('app-transfer.3964773ef3'));
    if (sha256 !== undefined && !/^[a-f0-9]{64}$/.test(sha256)) throw new Error(diagnostic('app-transfer.17eba61e97'));
    if (this.opening.has(sessionId)) throw new Error(diagnostic('app-transfer.b0f30aeea9'));
    for (const t of this.active.values()) if (t.sessionId === sessionId) throw new Error(diagnostic('app-transfer.b0f30aeea9'));
    if (this.active.size + this.opening.size >= MAX_ACTIVE) throw new Error(diagnostic('app-transfer.69b13e9989'));
    this.opening.add(sessionId);
    // Serialize only admission. statfs already accounts for bytes written to
    // disk, so reserve the outstanding part of each other transfer exactly once.
    const previous = this.admission;
    let release, directory;
    this.admission = new Promise(resolve => { release = resolve; });
    try {
      await previous;
      let required = BigInt(size);
      for (const other of this.active.values()) required += BigInt(other.size - other.received);
      const { bavail, bsize } = await this.stat(this.tmpRoot, { bigint: true });
      if (required > BigInt(bavail) * BigInt(bsize)) throw storageFull();
      directory = await mkdtemp(path.join(this.tmpRoot, 'rdf-app-'));
      const local = path.join(directory, name);
      const handle = await open(local, 'wx', 0o600);
      const id = randomUUID();
      const transfer = { id, sessionId, name, size, sha256, install, directory, local, handle, received: 0, next: 0,
        hash: createHash('sha256'), timer: null, busy: false };
      this.active.set(id, transfer);
      this.arm(transfer);
      return { transferId: id, install };
    } catch (error) {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
      throw isStorageFailure(error) ? storageFull() : error;
    } finally {
      this.opening.delete(sessionId);
      release();
    }
  }

  arm(transfer) {
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => { void this.discard(transfer.id); }, this.idleMs);
    transfer.timer.unref?.();
  }

  get(sessionId, transferId) {
    const transfer = typeof transferId === 'string' ? this.active.get(transferId) : undefined;
    if (!transfer || transfer.sessionId !== sessionId) throw new Error(diagnostic('app-transfer.e67d3d5cd9'));
    return transfer;
  }

  async chunk(sessionId, { transferId, index, contentBase64 }) {
    const transfer = this.get(sessionId, transferId);
    if (transfer.busy) throw new Error(diagnostic('app-transfer.379bbc435e'));
    transfer.busy = true;
    clearTimeout(transfer.timer);
    try {
      if (index !== transfer.next) throw new Error(diagnostic('app-transfer.6dd790ed18'));
      if (typeof contentBase64 !== 'string' || contentBase64.length > Math.ceil(MAX_CHUNK_BYTES / 3) * 4 + 4 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64)) throw new Error(diagnostic('app-transfer.6e5a95024e'));
      const data = Buffer.from(contentBase64, 'base64');
      if (data.length === 0 || data.length > MAX_CHUNK_BYTES) throw new Error(diagnostic('app-transfer.a84f14d1d6'));
      if (data.length > transfer.size - transfer.received) throw new Error(diagnostic('app-transfer.a77e2b8168'));
      let offset = 0;
      while (offset < data.length) {
        const { bytesWritten } = await transfer.handle.write(data, offset, data.length - offset);
        if (bytesWritten < 1) throw new Error(diagnostic('app-transfer.2332d75d69'));
        offset += bytesWritten;
      }
      transfer.hash.update(data);
      transfer.received += data.length;
      transfer.next += 1;
      this.arm(transfer);
      return { received: transfer.received };
    } catch (error) {
      await this.discard(transferId);
      throw isStorageFailure(error) ? storageFull() : error;
    } finally {
      transfer.busy = false;
    }
  }

  async finish(sessionId, serial, { transferId }) {
    const transfer = this.get(sessionId, transferId);
    if (transfer.busy) throw new Error(diagnostic('app-transfer.379bbc435e'));
    transfer.busy = true;
    clearTimeout(transfer.timer);
    try {
      if (transfer.received !== transfer.size) throw new Error(diagnostic('app-transfer.9761875bcc'));
      if (transfer.sha256 && transfer.hash.digest('hex') !== transfer.sha256) throw new Error(diagnostic('app-transfer.e3a1ad2b99'));
      // Delayed allocation can report an out-of-space error only at flush.
      await transfer.handle.datasync();
      await transfer.handle.close();
      await this.adb.connect(serial);
      const timeoutMs = uploadTimeoutMs(transfer.size);
      if (!transfer.install) return await pushAndroidFile(this.adb, serial, transfer.local, transfer.name, timeoutMs);
      if (!transfer.name.toLowerCase().endsWith('.apk')) return await installApkSet(this.adb, serial, transfer, runProcess, { timeoutMs });
      return await installApkFiles(this.adb, serial, [transfer.local], { timeoutMs });
    } catch (error) {
      throw isStorageFailure(error) ? storageFull() : error;
    } finally {
      await this.discard(transferId);
      transfer.busy = false;
    }
  }

  async abort(sessionId, transferId) {
    this.get(sessionId, transferId);
    await this.discard(transferId);
  }

  async discard(transferId) {
    const transfer = this.active.get(transferId);
    if (!transfer) return;
    this.active.delete(transferId);
    clearTimeout(transfer.timer);
    await transfer.handle.close().catch(() => {});
    await rm(transfer.directory, { recursive: true, force: true }).catch(() => {});
  }

  async discardSession(sessionId) {
    for (const t of [...this.active.values()]) if (t.sessionId === sessionId) await this.discard(t.id);
  }
}
