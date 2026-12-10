import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { isUuid } from './http-common.js';

type MediaLink = { ws: WebSocket; hostId: string };
type MediaAdmission = {
  link: MediaLink; sessionId: string; ready: boolean; pending?: Promise<void>;
  queue: Record<string, unknown>[]; bytes: number; waitingForKeyframe: boolean;
};
const MAX_PENDING_MEDIA_BYTES = 4 * 1024 * 1024;
const MAX_MEDIA_ADMISSIONS = 256;
const MAX_PENDING_MEDIA_MESSAGES = 32;

export class AgentMedia {
  private readonly admissions = new Map<string, MediaAdmission>();
  private pendingBytes = 0;

  constructor(
    private readonly pool: Pick<Pool, 'query'>,
    private readonly sessionHosts: Map<string, string>,
    private readonly isCurrent: (link: MediaLink) => boolean,
    private readonly relay: (sessionId: string, hostId: string, message: Record<string, unknown>) => void,
  ) {}

  receive(link: MediaLink, message: Record<string, unknown>): Promise<void> | void {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    if (!this.isCurrent(link) || !sessionId || sessionId.length > 100 ||
        (message.generation !== undefined && (typeof message.generation !== 'string' || !isUuid(message.generation))) ||
        (typeof message.data === 'string' && message.data.length > 12_000_000)) return;
    if (message.type === 'video-error') {
      if (message.reason !== 'browser_video_unavailable') return;
      message = { type: 'video-error', sessionId, reason: 'browser_video_unavailable',
        ...(message.generation === undefined ? {} : { generation: message.generation }) };
    }
    const knownHost = this.sessionHosts.get(sessionId);
    if (knownHost !== undefined && knownHost !== link.hostId) return;
    const key = `${link.hostId}:${sessionId}`;
    let state = this.admissions.get(key);
    if (state && state.link !== link) {
      this.remove(key, state);
      state = undefined;
    }
    if (!state) {
      if (this.admissions.size >= MAX_MEDIA_ADMISSIONS) return;
      state = { link, sessionId, ready: knownHost === link.hostId, queue: [], bytes: 0, waitingForKeyframe: false };
      this.admissions.set(key, state);
    }
    // Warm streams never await a DB lookup or a per-frame promise chain.
    if (state.ready) return this.relayAdmitted(key, state, message);
    if (state.pending && state.waitingForKeyframe && message.type === 'video-frame') return;
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (state.queue.length >= MAX_PENDING_MEDIA_MESSAGES || this.pendingBytes + bytes > MAX_PENDING_MEDIA_BYTES) {
      state.waitingForKeyframe = true;
    } else {
      state.queue.push(message);
      state.bytes += bytes;
      this.pendingBytes += bytes;
    }
    if (state.pending) return;
    const admission = state;
    // Coalesce cold-cache ownership admission. Drain the bounded queue in wire
    // order, and fence both the connection and admission after the lookup.
    admission.pending = this.pool.query(
      "SELECT host_id FROM sessions WHERE id=$1 AND state IN ('starting','running')", [sessionId],
    ).then(result => {
      if (!this.isCurrent(link) || this.admissions.get(key) !== admission || result.rows[0]?.host_id !== link.hostId ||
          (this.sessionHosts.has(sessionId) && this.sessionHosts.get(sessionId) !== link.hostId)) {
        this.remove(key, admission);
        return;
      }
      this.sessionHosts.set(sessionId, link.hostId);
      admission.ready = true;
      const queue = admission.queue;
      const dropped = admission.waitingForKeyframe;
      admission.queue = [];
      this.pendingBytes -= admission.bytes;
      admission.bytes = 0;
      admission.waitingForKeyframe = false;
      const updates: Promise<void>[] = [];
      for (const packet of queue) {
        const update = this.relayAdmitted(key, admission, packet);
        if (update) updates.push(update);
      }
      // A dropped frame breaks the reference chain after the queued prefix.
      admission.waitingForKeyframe ||= dropped;
      return Promise.all(updates).then(() => {});
    }).catch(error => { this.remove(key, admission); throw error; });
    return admission.pending;
  }

  cleanupSession(sessionId: string): void {
    for (const [key, state] of this.admissions) if (state.sessionId === sessionId) this.remove(key, state);
  }

  cleanupLink(link: MediaLink): void {
    for (const [key, state] of this.admissions) if (state.link === link) this.remove(key, state);
  }

  dispose(): void {
    for (const [key, state] of this.admissions) this.remove(key, state);
  }

  private relayAdmitted(key: string, state: MediaAdmission, message: Record<string, unknown>): Promise<void> | void {
    const { link, sessionId } = state;
    if (!this.isCurrent(link) || this.admissions.get(key) !== state || this.sessionHosts.get(sessionId) !== link.hostId) return;
    if (message.type === 'video-frame') {
      if (state.waitingForKeyframe && message.keyframe !== true) return;
      if (message.keyframe === true) state.waitingForKeyframe = false;
    }
    const update = message.type === 'audio-unavailable' ? this.pool.query(
      "UPDATE sessions SET audio_enabled=false WHERE id=$1 AND host_id=$2 AND state IN ('starting','running')", [sessionId, link.hostId],
    ) : undefined;
    this.relay(sessionId, link.hostId, message);
    if (update) return update.then(() => {});
  }

  private remove(key: string, state: MediaAdmission): void {
    if (this.admissions.get(key) !== state) return;
    this.admissions.delete(key);
    this.pendingBytes -= state.bytes;
    state.queue = [];
    state.bytes = 0;
  }
}
