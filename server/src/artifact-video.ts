import { spawn } from 'node:child_process';
import { rename, chmod, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { ArtifactStore } from './artifact-store.js';
import type { MediaConsumer } from './agent-streams.js';

export const VIDEO_MAX_BYTES = 256 * 1024 ** 2;
export type MediaSource = { registerMediaConsumer(sessionId: string, hostId: string, listener: MediaConsumer): () => void };

function videoFrameRate(value: unknown): number {
  if (value === undefined) return 20;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 15 || value > 60) throw new Error('video_frame_rate_invalid');
  return value;
}

export async function muxArtifact(store: ArtifactStore, id: string, executable = 'ffmpeg', frameRate = 20) {
  const rate = videoFrameRate(frameRate);
  const output = await store.files.create(id, '.mux.mp4');
  await output.close();
  // ffmpeg writes an already exclusively created private file, with no shell or user arguments.
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, ['-nostdin', '-v', 'error', '-fflags', '+genpts', '-r', String(rate),
      '-f', 'h264', '-protocol_whitelist', 'file', '-i', store.files.name(id, '.h264'), '-c:v', 'copy', '-movflags', '+faststart',
      '-fs', String(VIDEO_MAX_BYTES), '-y', store.files.name(id, '.mux.mp4')], { stdio: 'ignore', shell: false });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 10_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); code === 0 && !timedOut ? resolve() : reject(new Error('video_mux_failed')); });
  });
  await chmod(store.files.name(id, '.mux.mp4'), 0o600);
  await rename(store.files.name(id, '.mux.mp4'), store.files.name(id, '.part'));
}

export class ArtifactVideo {
  private resolveDone!: () => void;
  readonly done = new Promise<void>(resolve => { this.resolveDone = resolve; });
  private stopDemand = () => {};
  private activateDemand?: () => void;
  private generation?: string;
  private config?: string;
  private frameRate?: number;
  private started = false;
  private size = 0;
  private buffered = 0;
  private writing: Promise<void> = Promise.resolve();
  private ending?: Promise<void>;
  private failure?: string;
  private file?: FileHandle;
  private idle?: NodeJS.Timeout;
  private constructor(readonly id: string, private readonly store: ArtifactStore) {}

  static async start(store: ArtifactStore, source: MediaSource, sessionId: string, hostId: string, ownerId: string, deferred = false) {
    const id = await store.reserve(sessionId, ownerId, { kind: 'video', contentType: 'video/mp4', filename: 'recording.mp4' },
      VIDEO_MAX_BYTES * 2, { producer: 'browser-video' });
    const recorder = new ArtifactVideo(id, store);
    try {
      recorder.file = await store.files.create(id, '.h264');
      recorder.activateDemand = () => {
        recorder.stopDemand = source.registerMediaConsumer(sessionId, hostId, message => recorder.receive(message));
        if (recorder.ending) recorder.stopDemand();
        else {
          recorder.idle = setTimeout(() => { recorder.failure = 'video_source_timeout'; void recorder.stop(); }, 30_000);
          recorder.idle.unref();
        }
      };
      if (!deferred) recorder.activate();
      return recorder;
    } catch (error) { await recorder.file?.close(); await store.fail(id, 'video_start_failed').catch(() => {}); throw error; }
  }
  activate(): void {
    const activate = this.activateDemand; this.activateDemand = undefined;
    if (!this.ending) activate?.();
  }
  cancel(): Promise<void> { this.failure = 'video_start_cancelled'; return this.stop(); }
  receive(message: Record<string, unknown>) {
    if (this.ending) return;
    if (message.type === 'media-end') { void this.stop(); return; }
    if (message.type === 'video-error') { this.failure = 'video_source_unavailable'; void this.stop(); return; }
    if (!['video-config', 'video-frame'].includes(String(message.type))) return;
    if (typeof message.generation !== 'string' || (this.generation && this.generation !== message.generation)) {
      this.failure = 'video_generation_changed'; void this.stop(); return;
    }
    this.generation = message.generation;
    const data = message.data;
    if (typeof data !== 'string' || data.length > 3 * 1024 ** 2 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
      this.failure = 'video_data_invalid'; void this.stop(); return;
    }
    if (message.type === 'video-config') {
      let frameRate: number;
      try { frameRate = videoFrameRate(message.frameRate); }
      catch { this.failure = 'video_frame_rate_invalid'; void this.stop(); return; }
      if (this.frameRate !== undefined && this.frameRate !== frameRate) { this.failure = 'video_frame_rate_changed'; void this.stop(); return; }
      if (this.config && this.config !== data) { this.failure = 'video_config_changed'; void this.stop(); return; }
      this.config = data; this.frameRate = frameRate; return;
    }
    if (!this.started && (!this.config || message.keyframe !== true)) return;
    const bytes = Buffer.from((!this.started ? this.config! : ''), 'base64');
    const frame = Buffer.from(data, 'base64');
    const chunk = Buffer.concat([bytes, frame]);
    this.started = true;
    if (this.idle) this.idle.refresh();
    this.size += chunk.length; this.buffered += chunk.length;
    if (this.size > VIDEO_MAX_BYTES || this.buffered > 4 * 1024 ** 2) {
      this.failure = this.size > VIDEO_MAX_BYTES ? 'video_size_limit' : 'video_backpressure'; void this.stop(); return;
    }
    this.writing = this.writing.then(async () => {
      if (this.failure) return;
      try { await this.file!.writeFile(chunk); }
      finally { this.buffered -= chunk.length; }
    }).catch(() => { this.failure = 'video_write_failed'; void this.stop(); });
  }
  stop(): Promise<void> {
    if (this.ending) return this.ending;
    this.stopDemand(); clearTimeout(this.idle);
    this.ending = this.finish().catch(async () => { await this.store.fail(this.id, this.failure || 'video_mux_failed').catch(() => {}); })
      .finally(() => this.resolveDone());
    return this.ending;
  }
  private async finish() {
    await this.writing;
    await this.file?.close(); this.file = undefined;
    if (!this.started) this.failure ||= 'video_no_frames';
    if (this.failure) throw new Error(this.failure);
    await muxArtifact(this.store, this.id, 'ffmpeg', this.frameRate ?? 20);
    await unlink(this.store.files.name(this.id, '.h264'));
    await this.store.finalize(this.id, 'video/mp4', VIDEO_MAX_BYTES);
  }
}
