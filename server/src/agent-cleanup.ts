import type { Pool } from 'pg';
import type { AgentHub } from './agent.js';
import type { AgentRequests } from './agent-requests.js';
import { uiMessage } from './messages.js';
import { sessionLog } from './service-log.js';
import { START_CANCEL_TIMEOUT_MS } from './startup-progress.js';

const MAX_CLEANUPS_PER_HOST = 4;
const STOP_TIMEOUT_MS = 150_000;
type Queue = { active: number; waiting: Array<() => void> };
type Broker = Pick<AgentHub, 'command' | 'hasAgent' | 'releaseSession'>;

/** Revoke access immediately, then bound all stop/kill work for each host. */
export class AgentCleanup {
  private readonly scheduled = new Set<string>();
  private readonly queues = new Map<string, Queue>();
  private stopped = false;

  constructor(
    private readonly pool: Pool,
    private readonly pending: Pick<AgentRequests, 'hasAction'>,
    private readonly broker: Broker,
    private readonly revoke: (hostId: string, sessionId: string) => void,
    private readonly track: (task: Promise<void>) => void,
  ) {}

  has(sessionId: string) { return this.scheduled.has(sessionId); }
  dispose() { this.stopped = true; }

  // The caller has durably marked the lease stopping. Cleanup belongs to the
  // hub, not the HTTP request; reconciliation uses this same in-flight guard.
  stopSession(hostId: string, sessionId: string, force = false): void {
    this.schedule(hostId, sessionId, async () => {
      try {
        await sessionLog(this.pool, hostId, sessionId, 'session.stop_requested', force ? uiMessage('ui.f9f9df12b783') : uiMessage('ui.e676012adeb0'));
        await this.broker.command(hostId, sessionId, force ? 'kill' : 'stop', {}, force ? START_CANCEL_TIMEOUT_MS : STOP_TIMEOUT_MS);
      } catch (error) {
        await sessionLog(this.pool, hostId, sessionId, 'session.stop_failed', String(error instanceof Error ? error.message : error), 'error');
        if (force || this.stopped || !this.broker.hasAgent(hostId)) throw error;
        await sessionLog(this.pool, hostId, sessionId, 'session.kill_requested', uiMessage('ui.cec74000fe62'), 'warning');
        await this.broker.command(hostId, sessionId, 'kill', {}, START_CANCEL_TIMEOUT_MS);
      }
      await this.broker.releaseSession(sessionId);
    });
  }

  schedule(hostId: string, sessionId: string, cleanup: () => Promise<void>): Promise<void> | undefined {
    if (this.stopped || this.has(sessionId) || this.pending.hasAction(sessionId, 'stop', 'kill')) return;
    this.scheduled.add(sessionId);
    try {
      this.revoke(hostId, sessionId);
    } catch (error) {
      this.scheduled.delete(sessionId);
      throw error;
    }
    const task = this.run(hostId, sessionId, cleanup);
    this.track(task);
    return task;
  }

  private async run(hostId: string, sessionId: string, cleanup: () => Promise<void>) {
    const queue: Queue = this.queues.get(hostId) ?? { active: 0, waiting: [] };
    this.queues.set(hostId, queue);
    if (queue.active < MAX_CLEANUPS_PER_HOST) queue.active++;
    else await new Promise<void>(resume => queue.waiting.push(resume));
    try {
      if (!this.stopped) await cleanup();
    } catch (error) {
      // Retain the durable stopping row and reserved slot for reconciliation.
      const detail = error instanceof Error ? error.message : String(error);
      await sessionLog(this.pool, hostId, sessionId, 'session.cleanup_deferred', uiMessage('ui.09da2443a162') + detail, 'error');
    } finally {
      this.scheduled.delete(sessionId);
      const resume = queue.waiting.shift();
      if (resume) resume();
      else if (--queue.active === 0) this.queues.delete(hostId);
    }
  }
}
