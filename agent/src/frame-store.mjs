import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { posix } from 'node:path';
import { diagnostic } from './diagnostics.mjs';

const ROOT = '/run/rdf-frames';
// Emulator 37.3.10 restricts file-backed screenshots to selected directories.
// Only the session's file is mounted here. The pool stays outside the guest.
const TARGET = '/tmp/rdf-frame';
const LABEL = 'remote-device-farm.frames';
const TMPFS_MAGIC = 0x01021994;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
// EmulatorController initially borrows the entire requested square, even
// when the actual display has fewer pixels. Keep in sync with frame-file.h.
export const FRAME_CAPACITY = 2400 * 2400 * 4;
const zeroes = Buffer.alloc(512 * 1024);

function frameName(sessionId) {
  return typeof sessionId === 'string' && uuid.test(sessionId) ? 'rdf-' + sessionId + '.rgba' : null;
}

function poolMount(container, writable) {
  const mounts = container.Mounts?.filter(m => m.Destination === ROOT);
  const mount = mounts?.[0];
  if (mounts?.length !== 1 || mount.Type !== 'volume' || mount.RW !== writable ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,199}$/.test(mount.Name ?? '')) return null;
  return mount.Name;
}

function deadline(signal) {
  const expiry = AbortSignal.timeout(3000);
  return { signal: signal ? AbortSignal.any([signal, expiry]) : expiry };
}

async function poolName(docker, controlId, files, options) {
  // Before 1.45 Docker can silently ignore Subpath and expose the whole pool.
  const version = /^\/v1\.(\d+)$/.exec(docker.apiPrefix);
  if (!version || Number(version[1]) < 45) return null;
  const control = await docker.inspect(controlId, options);
  const name = poolMount(control, true);
  if (!name) return null;
  const volume = await docker.request('GET', '/volumes/' + name, undefined, options);
  const opts = volume.Options;
  const project = control.Config?.Labels?.['com.docker.compose.project'];
  if (volume.Name !== name || volume.Driver !== 'local' || volume.Scope !== 'local' ||
      !project || volume.Labels?.['com.docker.compose.project'] !== project || volume.Labels?.[LABEL] !== 'v1' ||
      opts?.type !== 'tmpfs' || opts.device !== 'tmpfs' ||
      !['noexec', 'nosuid', 'nodev'].every(flag => opts.o?.split(',').includes(flag))) return null;
  const dir = await files.lstat(ROOT);
  const stat = await files.statfs(ROOT);
  if (!dir.isDirectory() || dir.uid !== 0 || (dir.mode & 0o022) || stat.type !== TMPFS_MAGIC) return null;
  return { name, freeBytes: stat.bavail * stat.bsize };
}

// Only the control container can create files. No user-supplied path, no
// reuse on collisions. A sparse truncate alone risks SIGBUS on a full tmpfs.
async function allocate(files, path, signal) {
  const file = await files.open(path, constants.O_WRONLY | constants.O_CREAT |
    constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      for (let left = FRAME_CAPACITY; left > 0; left -= zeroes.length) {
        signal?.throwIfAborted();
        await file.writeFile(zeroes.subarray(0, Math.min(left, zeroes.length)));
      }
      const stat = await file.stat();
      if (stat.size !== FRAME_CAPACITY || stat.uid !== 0 || stat.gid !== 10001 ||
          stat.blocks * 512 < FRAME_CAPACITY) throw new Error(diagnostic('nvenc.buffer'));
      await file.chmod(0o640);
    } finally { await file.close(); }
  } catch (error) {
    await files.unlink(path);
    throw error;
  }
}

// The session lock covers allocation, remove, and recovery. The network
// exists before allocation, so it remains a recovery marker on a crash.
export class FrameStore {
  constructor(docker, controlId, files = fs) {
    this.docker = docker;
    this.controlId = controlId;
    this.files = files;
  }

  async prepare(sessionId, ioId, signal, tmpfs = {}) {
    const name = frameName(sessionId);
    if (!name) return null;
    signal?.throwIfAborted();
    // A profile may already use this path as a directory. Keep its mount
    // and use scrcpy instead of trying to mount a file over it.
    for (const path of Object.keys(tmpfs)) {
      const target = posix.normalize(path);
      if (target === TARGET || target.startsWith(TARGET + '/')) return null;
    }
    try {
      const options = deadline(signal);
      const pool = await poolName(this.docker, this.controlId, this.files, options);
      if (pool && pool.freeBytes >= FRAME_CAPACITY &&
          poolMount(await this.docker.inspect(ioId, options), false) === pool.name) {
        await allocate(this.files, ROOT + '/' + name, signal);
        return { Type: 'volume', Source: pool.name, Target: TARGET,
          VolumeOptions: { NoCopy: true, Subpath: name } };
      }
    } catch {
      signal?.throwIfAborted();
    }
    // This optional path never prevents a scrcpy session on an older host.
    console.warn(diagnostic('nvenc.buffer'));
    return null;
  }

  async remove(sessionId, agentId) {
    const name = frameName(sessionId);
    if (!name) return;
    const path = ROOT + '/' + name;
    let stat;
    try { stat = await this.files.lstat(path); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    // No disk space or I/O agent is needed for release. Never unlink from a
    // different tmpfs, even if an operator has mounted it at the same path.
    const options = deadline();
    if (!await poolName(this.docker, this.controlId, this.files, options)) return;
    if (!stat.isFile() || stat.uid !== 0 || stat.gid !== 10001 || stat.nlink !== 1 ||
        (await this.docker.listManaged(agentId, sessionId, options)).length !== 0) {
      throw new Error(diagnostic('nvenc.bufferBusy'));
    }
    await this.files.unlink(path);
  }
}

// A different or ignored subpath is a hard isolation failure. Check Docker's
// stored configuration before any process in the emulator can start.
export function verifyFrameMount(detail, mount) {
  const matches = m => m.Target === TARGET || m.Source === mount.Source;
  const configured = detail.HostConfig?.Mounts?.filter(matches);
  const actual = detail.Mounts?.filter(m => m.Destination === TARGET || m.Name === mount.Source);
  if (configured?.length !== 1 || configured[0].Type !== 'volume' || configured[0].Target !== TARGET ||
      configured[0].Source !== mount.Source || configured[0].VolumeOptions?.Subpath !== mount.VolumeOptions.Subpath ||
      configured[0].VolumeOptions?.NoCopy !== true || actual?.length !== 1 ||
      actual[0].Destination !== TARGET || actual[0].Type !== 'volume' ||
      actual[0].Name !== mount.Source || actual[0].RW !== true) {
    throw new Error(diagnostic('nvenc.isolation'));
  }
}
