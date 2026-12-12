import type { IncomingMessage } from 'node:http';
import WebSocket from 'ws';
import { validIosControl } from '../../agent/src/ios-control-input.mjs';
import { registerAccessConnection } from './access-connections.js';
import { streamHeartbeat } from './stream-input.js';
import { hasPermission } from './permissions.js';
import { sessionCommandDeadline, type Session } from './http-common.js';
import type { ServerContext } from './server-context.js';

export function attachIosTouchSocket(ws: WebSocket, context: ServerContext, req: IncomingMessage, userId: string, initial: Session) {
  const lifetime = new AbortController();
  const close = (code = 1008) => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    ws.close(code, 'touch channel closed');
  };
  registerAccessConnection(userId, ws, () => lifetime.abort());
  type Touch = Record<string, unknown> & { action: 'touch'; phase: 'down' | 'move' | 'up'; gestureId: string };
  let contact: Touch | undefined;
  const heartbeat = new URL(req.url ?? '/', 'http://local').searchParams.get('heartbeat') === '1';
  streamHeartbeat(ws);
  const alive = () => {
    if (!lifetime.signal.aborted && ws.readyState === WebSocket.OPEN) ws.send('alive');
  };
  if (heartbeat) ws.on('pong', alive);
  ws.on('error', () => ws.terminate());
  ws.once('close', () => {
    ws.off('pong', alive);
    const finger = contact;
    const disconnected = !lifetime.signal.aborted;
    lifetime.abort();
    // Only lift our own outstanding contact, never send a queued gesture.
    // Permission revocation and expired leases must not issue another command.
    if (!disconnected || !finger) return;
    void authorized().then(({ timeoutMs, deadlineAt }) =>
      context.hub.command(initial.hostId, initial.id, 'ios-control', {
        action: 'touch', phase: 'up', gestureId: finger.gestureId, x: finger.x, y: finger.y,
      },
        timeoutMs, undefined, undefined, deadlineAt)).catch(() => {});
  });
  const pending: Touch[] = [];
  const inFlight = new Set<Promise<void>>();
  let busy = false, windowStart = 0, count = 0;
  async function authorized() {
    const fresh = await context.auth.authenticate(req);
    if (!fresh || fresh.user.id !== userId || !hasPermission(fresh.user, 'sessions.view') || !hasPermission(fresh.user, 'sessions.control')) throw Error('Forbidden');
    const s = await context.ownedSession(initial.id, fresh, true);
    if (s.deviceKind !== 'ios-simulator' || s.state !== 'running' || !s.capabilities?.includes('touch') ||
        s.hostId !== initial.hostId || s.ownerId !== initial.ownerId || s.deviceId !== initial.deviceId) throw Error('Inactive lease');
    return sessionCommandDeadline(s, 1500);
  }
  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (pending.length && !lifetime.signal.aborted) {
        // The agent's HID writer serializes down and moves in wire order.
        // Let moves for this finger follow down without an acknowledgement
        // round trip. A release or a different contact still waits for all.
        const next = pending[0]!;
        if (inFlight.size && (next.phase !== 'move' || next.gestureId !== contact?.gestureId || inFlight.size >= 3)) {
          await Promise.race(inFlight);
          continue;
        }
        const { timeoutMs, deadlineAt } = await authorized();
        lifetime.signal.throwIfAborted();
        const event = pending.shift()!;
        if (event.phase === 'down' || contact?.gestureId === event.gestureId) {
          contact = event.phase === 'up' ? undefined : event;
        }
        context.activity.touch(initial.id);
        const ack = context.hub.command(initial.hostId, initial.id, 'ios-control', event, timeoutMs, undefined, lifetime.signal, deadlineAt)
          .then(result => { if (result.available !== true) throw Error('Touch unavailable'); });
        if (event.phase === 'up') {
          try { await ack; } catch { close(1011); return; }
        }
        else {
          inFlight.add(ack);
          void ack.then(() => inFlight.delete(ack), () => { inFlight.delete(ack); close(1011); });
        }
      }
    } catch { close(); }
    finally { busy = false; }
  }
  ws.on('message', (raw, binary) => {
    if (binary || lifetime.signal.aborted || !Buffer.isBuffer(raw) || raw.length > 512) { close(); return; }
    if (Date.now() - windowStart >= 1000) { windowStart = Date.now(); count = 0; }
    if (++count > 160) { close(); return; }
    try {
      const event = JSON.parse(raw.toString());
      if (!validIosControl(event) || event.action !== 'touch') throw Error('Invalid event');
      const last = pending.at(-1);
      if (event.phase === 'move' && last?.phase === 'move' && last.gestureId === event.gestureId) pending.pop();
      if (pending.length >= 12) throw Error('Input backlog');
      pending.push(event as Touch);
      void drain();
    } catch { close(); }
  });
  void authorized().then(() => { if (!lifetime.signal.aborted) ws.send(heartbeat ? 'ready:heartbeat' : 'ready'); }).catch(() => close());
}
