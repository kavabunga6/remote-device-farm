import os from 'node:os';
import path from 'node:path';
import { agentIdentity, agentBrokerUrl } from './connection-config.mjs';
import { normalizeBrowserProfiles } from './browser-profiles.mjs';

const invalid = name => { throw new Error(`browser_config_${name}`); };

export function loadBrowserAgentConfig(env = process.env, { platform = process.platform } = {}) {
  if (platform !== 'linux') invalid('linux_required');
  if (env.AGENT_BROWSER_ISOLATION !== 'trusted-lab-only') invalid('trusted_lab_required');
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') invalid('tls_verification_required');
  const token = env.AGENT_TOKEN;
  if (typeof token !== 'string' || token.length < 32 || token.length > 4096 || !/^[\x21-\x7e]+$/.test(token)) invalid('token');
  const agentId = agentIdentity(env);
  if (typeof agentId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(agentId)) invalid('identity');
  let url;
  try { url = new URL(agentBrokerUrl(env)); } catch { invalid('broker_url'); }
  if (!['wss:', 'ws:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/agent/connect') invalid('broker_url');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'ws:' && !(loopback && env.AGENT_BROWSER_ALLOW_INSECURE_LOCALHOST === '1') &&
      env.AGENT_BROWSER_ALLOW_INSECURE_LAB_WS !== '1') invalid('insecure_ws');
  const tlsPinFile = env.AGENT_BROWSER_TLS_PIN_FILE;
  if (tlsPinFile !== undefined && (url.protocol !== 'wss:' || typeof tlsPinFile !== 'string' ||
      !path.posix.isAbsolute(tlsPinFile) || tlsPinFile === '/' || path.posix.normalize(tlsPinFile) !== tlsPinFile ||
      /[\x00-\x1f\x7f\\]/.test(tlsPinFile))) invalid('tls_pin_file');
  const profiles = normalizeBrowserProfiles(env.AGENT_BROWSER_PROFILES, { image: env.AGENT_BROWSER_IMAGE, slots: env.AGENT_BROWSER_SLOTS });
  const slots = profiles.reduce((total, profile) => total + profile.slots, 0);
  const image = env.AGENT_BROWSER_PROFILES === undefined ? profiles[0].image : undefined;
  const stateDir = env.AGENT_STATE_DIR;
  if (typeof stateDir !== 'string' || !path.posix.isAbsolute(stateDir) || stateDir === '/' ||
      path.posix.normalize(stateDir) !== stateDir || /[\x00-\x1f\x7f\\]/.test(stateDir)) invalid('absolute_stable_state_dir_required');
  const seccompProfile = env.AGENT_BROWSER_SECCOMP_PROFILE;
  if (seccompProfile !== undefined && (typeof seccompProfile !== 'string' || !path.posix.isAbsolute(seccompProfile) ||
      seccompProfile === '/' || path.posix.normalize(seccompProfile) !== seccompProfile ||
      /[\x00-\x1f\x7f\\]/.test(seccompProfile))) invalid('seccomp_profile');
  if (env.AGENT_BROWSER_SANDBOX_VERIFIED !== '1') invalid('sandbox_verification_required');
  const name = env.AGENT_NAME || os.hostname();
  if (typeof name !== 'string' || name.length > 120 || /[\x00-\x1f\x7f]/.test(name)) invalid('name');
  return Object.freeze({ brokerUrl: url.href, token, agentId, name, slots, image, profiles, stateDir, seccompProfile, tlsPinFile,
    owner: agentId, isolationMode: 'trusted-lab-only', heartbeatMs: 10_000, maintenanceMs: 5000,
    disconnectGraceMs: 20_000, reconnectMs: 1000, registrationTimeoutMs: 10_000, shutdownTimeoutMs: 120_000, maxPending: 64 });
}
