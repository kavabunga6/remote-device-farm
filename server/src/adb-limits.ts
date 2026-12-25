import { diagnostic } from './diagnostics.js';

export const DEFAULT_ADB_LIMITS = { perHost: 32, total: 64, connectionsPerIp: 8 };
export type AdbLimits = typeof DEFAULT_ADB_LIMITS;

export function loadAdbLimits(env: NodeJS.ProcessEnv): AdbLimits {
  const perHost = Number(env.ADB_TUNNELS_PER_HOST ?? DEFAULT_ADB_LIMITS.perHost);
  const total = Number(env.ADB_TUNNELS_TOTAL ?? DEFAULT_ADB_LIMITS.total);
  const connectionsPerIp = Number(env.ADB_CONNECTIONS_PER_IP ?? DEFAULT_ADB_LIMITS.connectionsPerIp);
  if (!Number.isInteger(perHost) || perHost < 1 || perHost > 256) throw new Error(diagnostic('config.adbTunnelsPerHost'));
  if (!Number.isInteger(total) || total < 1 || total > 512) throw new Error(diagnostic('config.adbTunnelsTotal'));
  if (!Number.isInteger(connectionsPerIp) || connectionsPerIp < 1 || connectionsPerIp > 128) {
    throw new Error(diagnostic('config.adbConnectionsPerIp'));
  }
  return { perHost, total, connectionsPerIp };
}

export function negotiatedTunnelLimit(server: AdbLimits, agent: unknown): number {
  const reported = typeof agent === 'number' && Number.isInteger(agent) && agent >= 1 && agent <= 256
    ? agent : DEFAULT_ADB_LIMITS.perHost;
  return Math.min(server.perHost, reported);
}
