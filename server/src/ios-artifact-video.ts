import type { FileHandle } from 'node:fs/promises';
import type { AgentHub } from './agent.js';
import type { ArtifactStore } from './artifact-store.js';
import { VIDEO_MAX_BYTES } from './artifact-video.js';

export class IosArtifactVideo {
  private resolveDone!: () => void;
  readonly done = new Promise<void>(resolve => { this.resolveDone = resolve; });
  private readonly controller = new AbortController();
  private writing?: Promise<void>;
  private cancelled = false;

  private constructor(readonly id: string, private store: ArtifactStore, private hub: AgentHub,
    private sessionId: string, private hostId: string, private verify: () => Promise<void>) {}

  static async start(store: ArtifactStore, hub: AgentHub, sessionId: string, hostId: string, ownerId: string, verify: () => Promise<void>) {
    const id = await store.reserve(sessionId, ownerId, { kind: 'video', contentType: 'video/mp4', filename: 'simulator.mp4' }, VIDEO_MAX_BYTES);
    return new IosArtifactVideo(id, store, hub, sessionId, hostId, verify);
  }
  activate() { this.writing ??= this.write().finally(() => this.resolveDone()); }
  stop() { this.controller.abort(); this.activate(); return this.done; }
  cancel() { this.cancelled = true; return this.stop(); }

  private async write() {
    const signal = this.controller.signal;
    let reader: unknown, file: FileHandle | undefined, complete = 0, bytes = 0, nextCheck = 0;
    let pending = Buffer.alloc(0);
    try {
      file = await this.store.files.create(this.id);
      signal.throwIfAborted();
      reader = (await this.hub.command(this.hostId, this.sessionId, 'ios-media-open', {}, 10000, undefined, signal)).reader;
      if (typeof reader !== 'string') throw new Error('Invalid reader');
      while (!signal.aborted) {
        // A stopped source may precede the broker's session-closed event. Preserve
        // previously admitted, complete fragments when the transport ends.
        const packet = await this.hub.command(this.hostId, this.sessionId, 'ios-media-read', { reader }, 20000, undefined, signal)
          .catch(() => undefined);
        if (!packet) break;
        const { data } = packet;
        if (typeof data !== 'string' || !data.length || data.length > 1400000) throw new Error('Invalid media');
        if (Date.now() >= nextCheck) { await this.verify(); nextCheck = Date.now() + 1000; }
        signal.throwIfAborted();
        pending = Buffer.concat([pending, Buffer.from(data, 'base64')]);
        while (pending.length >= 8) {
          const size = pending.readUInt32BE();
          if (size < 8 || size > 8 * 1024 * 1024) throw new Error('Invalid MP4 box');
          if (bytes + size > VIDEO_MAX_BYTES) { this.controller.abort(); break; }
          if (pending.length < size) break;
          const box = pending.subarray(0, size);
          await file.writeFile(box); bytes += size;
          if (box.toString('ascii', 4, 8) === 'mdat') complete = bytes;
          pending = pending.subarray(size);
        }
      }
    } catch { if (!signal.aborted) this.cancelled = true; }
    finally {
      if (typeof reader === 'string') await this.hub.command(this.hostId, this.sessionId, 'ios-media-close', { reader }, 3000).catch(() => {});
      try {
        if (this.cancelled || !file || !complete) throw new Error('Recording incomplete');
        await file.truncate(complete); await file.sync(); await file.close(); file = undefined;
        await this.store.finalize(this.id, 'video/mp4', VIDEO_MAX_BYTES);
      } catch {
        await file?.close().catch(() => {});
        await this.store.fail(this.id, 'video_source_unavailable').catch(() => {});
      }
    }
  }
}
