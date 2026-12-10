import type { ServerContext } from './server-context.js';
import { ApiError } from './http-common.js';
import { ArtifactStore } from './artifact-store.js';
import { loadArtifactConfig } from './artifact-model.js';
import { IosArtifactVideo } from './ios-artifact-video.js';
import { ArtifactVideo } from './artifact-video.js';
import { uiMessage } from './messages.js';

const services = new WeakMap<object, SessionArtifacts>();
/** Backend resource allocation can call this after persisting explicit recording consent. */
export function sessionArtifacts(hub: object): SessionArtifacts | undefined { return services.get(hub); }
type CommandRecord = { method: string; route: string; status: number; durationMs: number; started: number };
export type VideoStartAttempt = { started: boolean; activate?: () => void; cancel?: () => void };
type VideoRecording = { pending: Promise<ArtifactVideo | IosArtifactVideo>; admitted: boolean; timer?: NodeJS.Timeout };

export class SessionArtifacts {
  readonly store: ArtifactStore;
  private readonly videos = new Map<string, VideoRecording>();
  private readonly logs = new Map<string, { ownerId: string; lines: CommandRecord[]; truncated: boolean }>();
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly timer: NodeJS.Timeout;
  private readonly unsubscribe: () => void;
  private sweeping = false;
  private stopped = false;
  constructor(private readonly context: ServerContext) {
    this.store = new ArtifactStore(context.pool, context.config.artifacts ?? loadArtifactConfig());
    services.set(context.hub, this);
    this.unsubscribe = context.hub.onSessionClosed(id => this.track(this.finishSession(id)));
    this.timer = setInterval(() => this.track(this.tick()), 30_000);
    this.timer.unref();
    this.track(this.tick());
  }
  private track(task: Promise<unknown>) {
    this.tasks.add(task);
    void task.catch(() => {}).finally(() => this.tasks.delete(task));
  }
  private async tick() {
    if (this.sweeping || this.stopped) return;
    this.sweeping = true;
    try {
      const ids = (await Promise.all([...this.videos.values()].map(value => value.pending.then(video => video.id).catch(() => '')))).filter(Boolean);
      if (ids.length) await this.context.pool.query("UPDATE session_artifacts SET lease_until=now()+interval '2 minutes' WHERE id=ANY($1::uuid[]) AND state='pending'", [ids]);
      await this.store.sweep();
    } finally { this.sweeping = false; }
  }
  async startVideo(sessionId: string, hostId: string, ownerId: string, attempt?: VideoStartAttempt, verifyIos?: () => Promise<void>): Promise<string> {
    if (this.stopped) throw new ApiError(503, 'artifacts_stopping', uiMessage('api.provider_unavailable'));
    if (attempt) { attempt.started = false; attempt.activate = undefined; attempt.cancel = undefined; }
    let state = this.videos.get(sessionId);
    if (state && !state.admitted) throw new ApiError(409, 'artifact_admission_pending', uiMessage('api.provider_unavailable'));
    if (!state) {
      if (this.videos.size >= 32) throw new ApiError(429, 'artifact_recording_limit', uiMessage('api.provider_unavailable'));
      if (attempt) attempt.started = true;
      state = { pending: verifyIos ? IosArtifactVideo.start(this.store, this.context.hub, sessionId, hostId, ownerId, verifyIos) : ArtifactVideo.start(this.store, this.context.hub, sessionId, hostId, ownerId, !!attempt), admitted: false };
      this.videos.set(sessionId, state);
      const created = state;
      const cancel = () => {
        if (this.videos.get(sessionId) === created) this.track(this.stopVideo(sessionId, undefined, true));
      };
      created.timer = setTimeout(cancel, 30_000); created.timer.unref();
      if (attempt) attempt.cancel = cancel;
      const cleanup = () => {
        clearTimeout(created.timer);
        if (this.videos.get(sessionId) === created) this.videos.delete(sessionId);
      };
      void created.pending.then(video => video.done.then(cleanup)).catch(cleanup);
    }
    const recording = state, video = await recording.pending;
    if (attempt?.started) attempt.activate = () => {
      if (this.videos.get(sessionId) !== recording || !recording.timer)
        throw new ApiError(409, 'artifact_admission_pending', uiMessage('api.provider_unavailable'));
      video.activate(); recording.admitted = true; clearTimeout(recording.timer); recording.timer = undefined;
    };
    else if (!attempt) { recording.admitted = true; clearTimeout(recording.timer); recording.timer = undefined; }
    return video.id;
  }
  async stopVideo(sessionId: string, expectedId?: string, cancel = false): Promise<string | null> {
    const state = this.videos.get(sessionId);
    if (!state) return null;
    const video = await state.pending;
    if (expectedId && video.id !== expectedId) return null;
    state.admitted = false; clearTimeout(state.timer); state.timer = undefined;
    await (cancel ? video.cancel() : video.stop());
    if (this.videos.get(sessionId) === state) this.videos.delete(sessionId);
    return video.id;
  }
  commandStarted(sessionId: string, ownerId: string, method: string): (status: number) => void {
    if (this.stopped) return () => {};
    let log = this.logs.get(sessionId);
    if (!log) {
      if (this.logs.size >= 64) return () => {};
      log = { ownerId, lines: [], truncated: false }; this.logs.set(sessionId, log);
    }
    if (log.lines.length >= 1000) { log.truncated = true; return () => {}; }
    // The caller has admitted an owned session. Accept no body, path, URL or driver reply.
    const record = { method: ['GET', 'POST', 'DELETE'].includes(method) ? method : 'OTHER',
      route: 'webdriver.command', status: 499, durationMs: 0, started: performance.now() };
    log.lines.push(record);
    return status => { record.status = status; record.durationMs = Math.max(0, Math.round(performance.now() - record.started)); };
  }
  private async finishSession(id: string) {
    const log = this.logs.get(id); this.logs.delete(id);
    // Release the temporary raw+MP4 reservation before reserving the metadata log.
    await this.stopVideo(id).catch(() => {});
    if (log) await this.store.put(id, log.ownerId,
      { kind: 'log', contentType: 'application/x-ndjson', filename: 'webdriver.jsonl' },
      (async function* () { yield Buffer.from(log.lines.map(({ started, ...line }) => JSON.stringify({ ...line,
        durationMs: line.status === 499 ? Math.max(0, Math.round(performance.now() - started)) : line.durationMs })).join('\n') + '\n'); })(),
      { producer: 'webdriver', truncated: log.truncated }).catch(() => {});
  }
  async stop() {
    this.stopped = true; clearInterval(this.timer); this.unsubscribe(); services.delete(this.context.hub);
    await Promise.allSettled([...this.tasks]);
    await Promise.allSettled([...new Set([...this.videos.keys(), ...this.logs.keys()])].map(id => this.finishSession(id)));
  }
}
