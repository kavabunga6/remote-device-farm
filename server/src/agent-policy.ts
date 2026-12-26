import { diagnostic } from './diagnostics.js';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import type { Pool } from 'pg';
import { transaction } from './db.js';
import { desiredNodePolicy } from './node-policy.js';
import { liveAgent, type AgentLink } from './agent-link.js';
import type { AgentHub } from './agent.js';

export class AgentPolicy {
  private readonly policyRefreshInFlight = new Map<string, AgentLink>();
  private readonly policyRetryAfter = new Map<string, number>();

  constructor(
    private readonly pool: Pool,
    private readonly agents: ReadonlyMap<string, AgentLink>,
    private readonly hub: Pick<AgentHub, 'command'>,
  ) {}

  reset(hostId: string): void {
    this.policyRefreshInFlight.delete(hostId);
    this.policyRetryAfter.delete(hostId);
  }

  dispose(): void {
    this.policyRefreshInFlight.clear();
    this.policyRetryAfter.clear();
  }

  schedulePolicyApply(link: AgentLink, phase: 'apply' | 'refresh'): void {
    const hostId = link.hostId;
    if (this.policyRefreshInFlight.get(hostId) === link ||
        (this.policyRetryAfter.get(hostId) ?? 0) > Date.now()) return;
    this.policyRefreshInFlight.set(hostId, link);
    void this.applyHostPolicy(hostId).then(() => {
      if (this.agents.get(hostId) === link) this.policyRetryAfter.delete(hostId);
    }).catch(error => {
      if (this.agents.get(hostId) === link) {
        this.policyRetryAfter.set(hostId, Date.now() + 10_000);
        console.warn(diagnostic('agent.44f3937e7d', { p0: phase }), error.message);
      }
    }).finally(() => {
      if (this.policyRefreshInFlight.get(hostId) === link) this.policyRefreshInFlight.delete(hostId);
    });
  }

  supportsNodePolicy(hostId: string): boolean {
    return this.agents.get(hostId)?.policyVersion === 1;
  }

  async applyHostPolicy(hostId: string): Promise<Record<string, unknown>> {
    const link = this.agents.get(hostId);
    if (!liveAgent(link)) throw new ApiError(503, 'agent_offline', uiMessage('api.agent_offline'));
    if (!link.policyVersion) throw new Error(diagnostic('agent.9739cc8dd5'));
    const result = await this.pool.query('SELECT * FROM hosts WHERE id=$1 AND removed_at IS NULL', [hostId]);
    const host = result.rows[0];
    if (!host) throw new Error(diagnostic('agent.a86b3cc602'));
    if (this.agents.get(hostId) !== link) throw new Error(diagnostic('agent.0d0613dbd5'));
    const desired = desiredNodePolicy(host);
    const acknowledged = await this.hub.command(hostId, hostId, 'set-policy', { policy: desired }, 30_000);
    if (this.agents.get(hostId) !== link || acknowledged.revision !== desired.revision || acknowledged.slots !== desired.slots ||
        acknowledged.slotCpu !== desired.slotCpu || acknowledged.slotMemoryMb !== desired.slotMemoryMb) {
      throw new Error(diagnostic('agent.8dc2ec0e2d'));
    }
    await transaction(this.pool, async client => {
      const updated = await client.query('UPDATE hosts SET slots=$2,applied_policy_revision=$3 WHERE id=$1 AND policy_revision=$3 RETURNING id',
        [hostId, desired.slots, desired.revision]);
      if (!updated.rowCount) throw new Error(diagnostic('agent.0d0613dbd5'));
      await client.query('INSERT INTO host_slots(host_id,slot_index) SELECT $1, generate_series(0,$2-1) ON CONFLICT DO NOTHING',
        [hostId, desired.slots]);
    });
    this.policyRetryAfter.delete(hostId);
    return acknowledged;
  }
}
