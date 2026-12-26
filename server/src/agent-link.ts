import WebSocket from 'ws';

export const AGENT_TIMEOUT_MS = 45_000;

export type AgentLink = {
  ws: WebSocket; hostId: string; lastHeartbeat: number; policyVersion: number;
  /** Only verified sessions on this exact connection may receive traffic. */
  readySessions: Set<string>; recoveringStarts: Set<string>;
  /** Sessions revoked while processing this inventory cannot become ready again from it. */
  revokedInInventory: Set<string>;
  tunnelLimit: number; preparingSessions: Set<string>; missingSessions: Set<string>;
};

export const liveAgent = (link: AgentLink | undefined): link is AgentLink =>
  !!link && link.ws.readyState === WebSocket.OPEN && Date.now() - link.lastHeartbeat <= AGENT_TIMEOUT_MS;
