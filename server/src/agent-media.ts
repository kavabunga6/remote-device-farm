import type { Pool } from 'pg';
import type WebSocket from 'ws';
import { isUuid } from './http-common.js';

type MediaLink = { ws: WebSocket; hostId: string };
type MediaAdmission = {
  link: MediaLink; sessionId: string; pending?: Promise<void>;
  queue: Record<string, unknown>[]; bytes: number; waitingForKeyframe: boolean;
};
const MAX_PENDING_MEDIA_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_MEDIA_ADMISSIONS = 256;
const MAX_PENDING_MEDIA_MESSAGES = 32;

export class AgentMedia {
  private readonly admissions = new Map<string, MediaAdmission>();
  private readonly waitingForKeyframe = new Map<string, MediaLink>();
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
    const knownHost = this.sessionHosts.get(sessionId);
    // A cold packet is not yet tied to an authorized viewer. Reject malformed
    // identifiers before binding a value to the PostgreSQL UUID column.
    if (knownHost === undefined ? !isUuid(sessionId) : knownHost !== link.hostId) return;
    const key = `${link.hostId}:${sessionId}`;
    let state = this.admissions.get(key);
    if (state && state.link !== link) {
      this.remove(key, state);
      state = undefined;
    }
    if (!state) {
      // Only cold SQL lookups consume admission capacity. A registered viewer
      // has already been authorized and never waits behind unrelated sessions.
      if (knownHost === link.hostId) return this.forward(link, sessionId, message);
      if (this.admissions.size >= MAX_PENDING_MEDIA_ADMISSIONS) return;
      state = { link, sessionId, queue: [], bytes: 0, waitingForKeyframe: false };
      this.admissions.set(key, state);
    }
    if (state.pending && state.waitingForKeyframe && message.type === 'video-frame') return;
    const bytes = Buffer.isBuffer(message.data) ? message.data.length + 85 : Buffer.byteLength(JSON.stringify(message));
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
      const queue = admission.queue;
      this.remove(key, admission);
      const updates: Promise<void>[] = [];
      for (const packet of queue) {
        if (!this.isCurrent(link) || this.sessionHosts.get(sessionId) !== link.hostId) break;
        const update = this.forward(link, sessionId, packet);
        if (update) updates.push(update);
      }
      // A dropped frame breaks the reference chain after the queued prefix.
      if (admission.waitingForKeyframe && this.isCurrent(link) && this.sessionHosts.get(sessionId) === link.hostId) {
        this.waitingForKeyframe.set(sessionId, link);
      }
      return Promise.all(updates).then(() => {});
    }).catch(error => { this.remove(key, admission); throw error; });
    return admission.pending;
  }

  cleanupSession(sessionId: string): void {
    this.waitingForKeyframe.delete(sessionId);
    for (const [key, state] of this.admissions) if (state.sessionId === sessionId) this.remove(key, state);
  }

  cleanupLink(link: MediaLink): void {
    for (const [id, source] of this.waitingForKeyframe) if (source === link) this.waitingForKeyframe.delete(id);
    for (const [key, state] of this.admissions) if (state.link === link) this.remove(key, state);
  }

  dispose(): void {
    this.waitingForKeyframe.clear();
    for (const [key, state] of this.admissions) this.remove(key, state);
  }

  private forward(link: MediaLink, sessionId: string, message: Record<string, unknown>): Promise<void> | void {
    if (message.type === 'video-frame' && this.waitingForKeyframe.get(sessionId) === link) {
      if (message.keyframe !== true) return;
      this.waitingForKeyframe.delete(sessionId);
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
