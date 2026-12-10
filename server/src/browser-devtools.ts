import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import WebSocket from 'ws';
import { tokenHash, type AuthContext } from './auth.js';
import { registerAccessResource } from './access-connections.js';
import { ApiError, sessionCommandDeadline, type Session } from './http-common.js';
import { assertPermission } from './permissions.js';
import { uiMessage } from './messages.js';
import type { DevToolsAgentEvent } from './agent.js';
import type { ServerContext } from './server-context.js';

export const DEVTOOLS_MAX_MESSAGE = 8 * 1024 * 1024;
export const DEVTOOLS_MAX_BUFFER = 16 * 1024 * 1024;
export const DEVTOOLS_PERMISSIONS = ['sessions.control', 'sessions.files', 'sessions.console'] as const;
const TICKET_MS = 30_000;
const MAX_TICKETS = 256;
const MAX_CHANNELS = 64;
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/.test(value) && !value.includes('..');
const unavailable = (status = 409) => new ApiError(status, 'browser_devtools_unavailable', uiMessage('api.provider_unavailable'));
const invalid = () => new ApiError(400, 'invalid_devtools_request', uiMessage('error.invalid'));

export type DevToolsTarget = { id: string; type: string; title: string };
type Bound = { userId: string; request: IncomingMessage; session: Session; generation: string; driverId: string };
type Ticket = Bound & { targetId: string; expiresAt: number; unregister: () => void; timer: NodeJS.Timeout };
type Channel = Bound & { targetId: string; channelId: string; ws: WebSocket; closed: boolean; opened: boolean;
  unregister: () => void; timer?: NodeJS.Timeout; expiry?: NodeJS.Timeout; controller: AbortController };

function assertSession(session: Session): void {
  if (session.deviceKind !== 'browser' || session.state !== 'running' || !session.capabilities?.includes('webdriver')) throw unavailable();
  if (!session.capabilities.includes('devtools')) throw unavailable(503);
  sessionCommandDeadline(session, 1);
}

function sameSession(left: Session, right: Session): boolean {
  return (['id', 'ownerId', 'hostId', 'deviceKind', 'deviceId', 'containerId', 'profileId'] as const)
    .every(key => left[key] === right[key]);
}

export function devtoolsTargets(value: Record<string, unknown>, driverId: string): DevToolsTarget[] {
  if (value.driverId !== driverId || !Array.isArray(value.targets) || value.targets.length > 64) throw unavailable(502);
  const seen = new Set<string>();
  return value.targets.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw unavailable(502);
    const entry = item as Record<string, unknown>;
    if (!identifier(entry.id) || seen.has(entry.id) || entry.type !== 'page' ||
        typeof entry.title !== 'string' || Buffer.byteLength(entry.title) > 2048 || [...entry.title].length > 512 ||
        /[\x00-\x1f\x7f]/.test(entry.title)) throw unavailable(502);
    seen.add(entry.id);
    // Neither debugger URLs nor agent-provided additional fields cross this boundary.
    return { id: entry.id, type: entry.type, title: entry.title };
  });
}

/** Private CDP relay authority. Tickets contain no upstream address and are never persisted. */
export class BrowserDevTools {
  private readonly tickets = new Map<string, Ticket>();
  private readonly channels = new Map<string, Channel>();
  private pendingBytes = 0;
  private readonly removeSession: () => void;
  private readonly removeAgent: () => void;
  private stopped = false;

  constructor(private readonly context: ServerContext) {
    this.removeSession = context.hub.onSessionClosed(id => this.closeSession(id));
    this.removeAgent = context.hub.onDevTools(event => this.agentEvent(event));
  }

  private async authorize(request: IncomingMessage, sessionId: string, userId?: string): Promise<{ auth: AuthContext; session: Session }> {
    if (this.stopped || !this.context.config.devtoolsOrigin) throw unavailable(503);
    let timer: NodeJS.Timeout | undefined;
    const operation = (async () => {
      const auth = await this.context.auth.authenticate(request);
      if (!auth || userId && auth.user.id !== userId) throw unavailable(401);
      for (const permission of DEVTOOLS_PERMISSIONS) assertPermission(auth.user, permission);
      const session = await this.context.ownedSession(sessionId, auth, true);
      assertSession(session);
      return { auth, session };
    })();
    try {
      return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(unavailable(503)), 3000); timer.unref();
      })]);
    } finally { clearTimeout(timer); }
  }

  private async verify(bound: Bound): Promise<Session> {
    const { session } = await this.authorize(bound.request, bound.session.id, bound.userId);
    if (!sameSession(bound.session, session) || this.context.hub.agentGeneration(session.hostId) !== bound.generation) throw unavailable();
    return session;
  }

  private async rpc(bound: Bound, action: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const session = await this.verify(bound);
    signal?.throwIfAborted();
    const { timeoutMs, deadlineAt } = sessionCommandDeadline(session, 10_000);
    try {
      const result = await this.context.hub.command(session.hostId, session.id, action, params, timeoutMs, undefined, signal, deadlineAt);
      await this.verify(bound);
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      if (error instanceof ApiError && ([401, 403, 409].includes(error.status) || error.status === 503 && error.code === 'browser_devtools_unavailable')) throw error;
      throw unavailable(502);
    }
  }

  async targets(request: IncomingMessage, sessionId: string, driverId: unknown): Promise<{ bound: Bound; targets: DevToolsTarget[] }> {
    if (!identifier(driverId)) throw invalid();
    const { auth, session } = await this.authorize(request, sessionId);
    const generation = this.context.hub.agentGeneration(session.hostId);
    if (!generation) throw unavailable(503);
    const captured = { headers: { cookie: request.headers.cookie, authorization: request.headers.authorization } } as IncomingMessage;
    const bound: Bound = { userId: auth.user.id, request: captured, session, generation, driverId };
    const result = await this.rpc(bound, 'devtools-targets', { driverId });
    return { bound, targets: devtoolsTargets(result, driverId) };
  }

  async mint(request: IncomingMessage, sessionId: string, body: unknown): Promise<Record<string, unknown>> {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'driverId,targetId') throw invalid();
    const { driverId, targetId } = body as Record<string, unknown>;
    if (!identifier(targetId)) throw invalid();
    const { bound, targets } = await this.targets(request, sessionId, driverId);
    if (!targets.some(target => target.id === targetId)) throw unavailable(404);
    if (this.tickets.size >= MAX_TICKETS || this.channels.size >= MAX_CHANNELS ||
        [...this.channels.values()].some(channel => channel.session.id === sessionId)) throw unavailable(429);
    // A replacement mint retires older, unopened tickets for this lease.
    for (const [hash, old] of this.tickets) if (old.session.id === sessionId) this.dropTicket(hash);
    const ticket = randomBytes(32).toString('base64url');
    const hash = tokenHash(ticket);
    const expiresAt = Math.min(Date.now() + TICKET_MS, sessionCommandDeadline(bound.session, TICKET_MS).deadlineAt);
    const timer = setTimeout(() => this.dropTicket(hash), Math.max(1, expiresAt - Date.now())); timer.unref();
    const unregister = registerAccessResource(bound.userId, () => this.dropTicket(hash));
    this.tickets.set(hash, { ...bound, targetId, expiresAt, unregister, timer });
    return { ticket, expiresAt: new Date(expiresAt).toISOString(), wsPath: `/api/sessions/${sessionId}/devtools`,
      devtoolsOrigin: this.context.config.devtoolsOrigin };
  }

  private dropTicket(hash: string): void {
    const ticket = this.tickets.get(hash);
    if (!ticket) return;
    this.tickets.delete(hash); clearTimeout(ticket.timer); ticket.unregister();
  }

  async claim(request: IncomingMessage, sessionId: string): Promise<Ticket> {
    if (request.headers.origin !== this.context.config.devtoolsOrigin) throw unavailable(403);
    const url = new URL(request.url || '/', 'http://broker');
    const entries = [...url.searchParams];
    if (entries.length !== 1 || entries[0]?.[0] !== 'ticket' || !/^[A-Za-z0-9_-]{43}$/.test(entries[0][1])) throw invalid();
    const hash = tokenHash(entries[0][1]);
    const ticket = this.tickets.get(hash);
    if (!ticket) throw unavailable(401);
    // Consume synchronously before any authorization await: two upgrades cannot replay it.
    this.dropTicket(hash);
    if (ticket.session.id !== sessionId || Date.now() >= ticket.expiresAt) throw unavailable(401);
    await this.verify(ticket);
    return ticket;
  }

  attach(ws: WebSocket, ticket: Ticket): void {
    if (this.stopped || this.channels.size >= MAX_CHANNELS || [...this.channels.values()].some(value => value.session.id === ticket.session.id)) {
      ws.close(1008, 'DevTools unavailable'); return;
    }
    const channel: Channel = { ...ticket, channelId: randomUUID(), ws, closed: false, opened: false,
      unregister: () => {}, controller: new AbortController() };
    this.channels.set(channel.channelId, channel);
    channel.unregister = registerAccessResource(channel.userId, () => this.close(channel));
    ws.on('error', () => this.close(channel));
    ws.once('close', () => this.close(channel));
    let checking = false;
    channel.timer = setInterval(() => {
      if (checking || channel.closed) return;
      checking = true;
      void this.verify(channel).catch(() => this.close(channel)).finally(() => { checking = false; });
    }, 1000); channel.timer.unref();
    let deadline: number;
    try { deadline = sessionCommandDeadline(channel.session, 2 ** 31 - 1).deadlineAt; }
    catch { this.close(channel); return; }
    channel.expiry = setTimeout(() => this.close(channel), Math.max(1, deadline - Date.now())); channel.expiry.unref();
    const ready = this.rpc(channel, 'devtools-open', { driverId: channel.driverId, targetId: channel.targetId, channelId: channel.channelId }, channel.controller.signal)
      .then(result => { if (result.opened !== true) throw unavailable(); channel.opened = true; if (channel.closed) this.closeUpstream(channel); })
      .catch(() => this.close(channel));
    let pendingBytes = 0, pendingCount = 0;
    let tail: Promise<unknown> = ready;
    ws.on('message', (raw, binary) => {
      const length = Array.isArray(raw) ? raw.reduce((sum, buffer) => sum + buffer.length, 0) : raw.byteLength;
      if (binary || length > DEVTOOLS_MAX_MESSAGE || pendingBytes + length > DEVTOOLS_MAX_BUFFER ||
          this.pendingBytes + length > DEVTOOLS_MAX_BUFFER || ++pendingCount > 128) {
        this.close(channel); return;
      }
      let data: string;
      try {
        const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        data = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const command = JSON.parse(data);
        if (!command || typeof command !== 'object' || Array.isArray(command) || !Number.isSafeInteger(command.id) || command.id < 0 ||
            typeof command.method !== 'string' || !/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(command.method)) throw invalid();
      } catch { this.close(channel); return; }
      pendingBytes += length;
      this.pendingBytes += length;
      tail = tail.then(async () => {
        if (channel.closed || !channel.opened) return;
        if (ws.bufferedAmount > DEVTOOLS_MAX_BUFFER) throw unavailable();
        const result = await this.rpc(channel, 'devtools-send', { channelId: channel.channelId, data }, channel.controller.signal);
        if (result.accepted !== true) throw unavailable();
        this.context.activity.touch(channel.session.id);
      }).catch(() => this.close(channel)).finally(() => { pendingBytes -= length; this.pendingBytes -= length; pendingCount--; });
    });
  }

  private closeUpstream(channel: Channel): void {
    if (this.context.hub.agentGeneration(channel.session.hostId) !== channel.generation) return;
    void this.context.hub.command(channel.session.hostId, channel.session.id, 'devtools-close', { channelId: channel.channelId }, 1000)
      .catch(() => {});
  }

  private close(channel: Channel): void {
    if (channel.closed) return;
    channel.closed = true; channel.controller.abort(); this.channels.delete(channel.channelId);
    channel.unregister(); clearInterval(channel.timer); clearTimeout(channel.expiry);
    this.closeUpstream(channel);
    if (channel.ws.readyState < WebSocket.CLOSING) channel.ws.close(4003, 'DevTools closed');
  }

  private agentEvent(event: DevToolsAgentEvent): void {
    if (event.type === 'devtools-agent-closed') {
      for (const [hash, ticket] of this.tickets) if (ticket.generation === event.generation && ticket.session.hostId === event.hostId) this.dropTicket(hash);
      for (const channel of [...this.channels.values()]) if (channel.generation === event.generation && channel.session.hostId === event.hostId) this.close(channel);
      return;
    }
    const channel = event.channelId ? this.channels.get(event.channelId) : undefined;
    if (!channel || channel.closed || channel.generation !== event.generation || channel.session.hostId !== event.hostId || channel.session.id !== event.sessionId) return;
    if (this.context.hub.agentGeneration(channel.session.hostId) !== channel.generation) { this.close(channel); return; }
    if (event.type === 'devtools-closed') { this.closeSession(channel.session.id); return; }
    if (typeof event.data !== 'string' || Buffer.byteLength(event.data) > DEVTOOLS_MAX_MESSAGE ||
        channel.ws.readyState !== WebSocket.OPEN || channel.ws.bufferedAmount + Buffer.byteLength(event.data) > DEVTOOLS_MAX_BUFFER) { this.close(channel); return; }
    // Only the already authorized, exact agent generation can deliver raw CDP events.
    channel.ws.send(event.data, error => { if (error) this.close(channel); });
  }

  private closeSession(id: string): void {
    for (const [hash, ticket] of this.tickets) if (ticket.session.id === id) this.dropTicket(hash);
    for (const channel of [...this.channels.values()]) if (channel.session.id === id) this.close(channel);
  }

  dispose(): void {
    this.stopped = true;
    for (const hash of this.tickets.keys()) this.dropTicket(hash);
    for (const channel of [...this.channels.values()]) this.close(channel);
    this.removeSession(); this.removeAgent();
  }
}

const brokers = new WeakMap<ServerContext, BrowserDevTools>();
export function browserDevTools(context: ServerContext): BrowserDevTools {
  let broker = brokers.get(context);
  if (!broker) { broker = new BrowserDevTools(context); brokers.set(context, broker); }
  return broker;
}
