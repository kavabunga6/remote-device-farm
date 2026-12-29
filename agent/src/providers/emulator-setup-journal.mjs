import { mkdir, opendir, rmdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

// Only an interrupted first start is allowed to reapply defaults after an
// agent restart. A missing journal (upgrade, moved state) never grants that
// permission. Empty directories are atomic and carry no Android identifiers.
export class EmulatorSetupJournal {
  constructor(stateDir) {
    this.dir = stateDir && join(stateDir, 'pending-avd-setup');
  }

  key(id) {
    return createHash('sha256').update(id).digest('hex');
  }

  async sync() {
    if (process.platform === 'win32') return;
    const directory = await open(this.dir, 'r');
    try { await directory.sync(); }
    finally { await directory.close(); }
  }

  async begin(id) {
    if (!this.dir) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try { await mkdir(join(this.dir, this.key(id)), { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    await this.sync();
  }

  async complete(id) {
    if (!this.dir) return;
    try { await rmdir(join(this.dir, this.key(id))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return; }
    await this.sync();
  }

  // Runs before accepting broker commands, after the verified Docker sweep.
  async recover(entries) {
    const pending = new Set();
    if (!this.dir) return pending;
    const live = new Map(entries.filter(e => !e.cleanupPending && e.firstBoot).map(e => [this.key(e.sessionId), e.sessionId]));
    let directory;
    try { directory = await opendir(this.dir); }
    catch (error) { if (error.code === 'ENOENT') return pending; throw error; }
    for await (const item of directory) {
      if (!item.isDirectory() || !/^[0-9a-f]{64}$/.test(item.name)) continue;
      if (live.has(item.name)) pending.add(live.get(item.name));
      else await rmdir(join(this.dir, item.name));
    }
    return pending;
  }
}
