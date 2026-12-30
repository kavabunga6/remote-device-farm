import { uiMessage } from './messages.js';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { StartupStage } from './startup-progress.js';

// The broker is draining. The node can still be completing a durable start.
export class StartUnconfirmed extends Error {}
export class BrokerShutdown extends StartUnconfirmed {}

// The RPC deadline still applies. A slow diagnostic store gets at most one
// query timeout after the agent has already confirmed its result.
const MAX_DIAGNOSTIC_FLUSH_MS = 3000;

export type PendingAgentRequest = {
  ws: WebSocket; hostId: string; sessionId: string; action: string;
  progressWrittenAt?: number; progressStage?: StartupStage;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  completing?: boolean;
  diagnosticFlushExpired?: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
  diagnosticWrites?: Promise<void>; diagnosticCount?: number; progressLoggedAt?: number;
};

/** Owns RPC deadlines and settlement; AgentHub validates transport identity and protocol messages. */
export class AgentRequests {
  private readonly entries = new Map<string, PendingAgentRequest>();
  private readonly bySession = new Map<string, Set<PendingAgentRequest>>();

  get(id: string) { return this.entries.get(id); }
  values() { return this.entries.values(); }
  [Symbol.iterator]() { return this.entries[Symbol.iterator](); }
  hasAction(sessionId: string, ...actions: string[]): boolean {
    const session = this.bySession.get(sessionId);
    if (!session) return false;
    for (const entry of session) if (actions.includes(entry.action)) return true;
    return false;
  }
  take(id: string) {
    const entry = this.entries.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      if (entry.onAbort) entry.signal?.removeEventListener('abort', entry.onAbort);
      this.entries.delete(id);
      const session = this.bySession.get(entry.sessionId)!;
      session.delete(entry);
      if (!session.size) this.bySession.delete(entry.sessionId);
    }
    return entry;
  }
  async complete(id: string, settle: (entry: PendingAgentRequest) => void) {
    const entry = this.entries.get(id);
    if (!entry || entry.completing) return;
    entry.completing = true;
    if (entry.diagnosticWrites) {
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>(resolve => {
        timer = setTimeout(() => {
          if (this.get(id) === entry) entry.diagnosticFlushExpired = true;
          resolve();
        }, MAX_DIAGNOSTIC_FLUSH_MS);
      });
      try { await Promise.race([entry.diagnosticWrites, limit]); }
      finally { clearTimeout(timer); }
    }
    if (this.take(id)) settle(entry);
  }
  rejectWhere(predicate: (entry: PendingAgentRequest) => boolean, error: Error) {
    for (const [id, entry] of this.entries) if (predicate(entry)) this.take(id)!.reject(error);
  }
  request(meta: Pick<PendingAgentRequest, 'ws' | 'hostId' | 'sessionId' | 'action'>, timeoutMs: number,
    send: (id: string, fail: (error: Error) => void) => void, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const fail = (error: Error) => this.take(id)?.reject(error);
      const timer = setTimeout(() => fail(new Error(uiMessage('agent.e73e28a04029', {}, 'en'))), timeoutMs);
      const onAbort = signal && (() => {
        fail(signal.reason);
        if (meta.action === 'image-cache' && meta.ws.readyState === WebSocket.OPEN) {
          // A disconnect cancels outstanding reads on the agent as well.
          try { meta.ws.send(JSON.stringify({ type: 'cancel-image-cache', id }), () => {}); } catch { /* closed */ }
        }
      });
      const entry = { ...meta, resolve, reject, timer, signal, onAbort };
      this.entries.set(id, entry);
      // A synchronous send failure or pre-aborted signal must unwind both indexes.
      let session = this.bySession.get(meta.sessionId);
      if (!session) this.bySession.set(meta.sessionId, session = new Set());
      session.add(entry);
      if (signal?.aborted) { fail(signal.reason); return; }
      if (onAbort) signal?.addEventListener('abort', onAbort, { once: true });
      try { send(id, fail); } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
    });
  }
}
