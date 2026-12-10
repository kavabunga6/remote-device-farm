import { constants } from 'node:fs';
import { mkdir, lstat, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isUuid } from './http-common.js';

/** Flat, server-generated names only. A private root is never served statically. */
export class ArtifactFiles {
  constructor(readonly root: string) {}
  async check(): Promise<void> {
    const root = path.resolve(this.root);
    for (let dir = root; ; dir = path.dirname(dir)) {
      try { const stat = await lstat(dir); if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('artifact_root_unsafe'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (path.dirname(dir) === dir) break;
    }
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw new Error('artifact_root_unsafe');
  }
  name(id: string, suffix = ''): string {
    if (!isUuid(id) || !['', '.part', '.h264', '.mux.mp4'].includes(suffix)) throw new Error('artifact_path_invalid');
    return path.join(this.root, id + suffix);
  }
  async create(id: string, suffix = '.part') {
    await this.check();
    return open(this.name(id, suffix), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW || 0), 0o600);
  }
  async read(id: string, suffix = '') {
    await this.check();
    if ((await lstat(this.name(id, suffix))).isSymbolicLink()) throw new Error('artifact_file_unsafe');
    const file = await open(this.name(id, suffix), constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (await lstat(this.name(id, suffix))).isSymbolicLink()) {
        throw new Error('artifact_file_unsafe');
      }
      return file;
    } catch (error) {
      await file.close().catch(() => {});
      throw error;
    }
  }
  async publish(id: string) {
    await this.check();
    try { await lstat(this.name(id)); throw new Error('artifact_exists'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await rename(this.name(id, '.part'), this.name(id));
  }
  async remove(id: string) {
    await this.check();
    for (const suffix of ['', '.part', '.h264', '.mux.mp4']) {
      try { await unlink(this.name(id, suffix)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
}
