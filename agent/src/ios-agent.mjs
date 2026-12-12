import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { agentBrokerUrl, agentIdentity } from './connection-config.mjs';
import { createResourceAgentConnection } from './resource-agent-connection.mjs';
import { createResourceAgentRuntime } from './resource-agent-runtime.mjs';
import { IosSimulatorProvider } from './providers/ios-simulator.mjs';
import { stopIosMedia } from './ios-media.mjs';
import { encodeIosReply } from './ios-video-relay.mjs';
import { iosWebDriver, iosWorkerRequest } from './ios-webdriver.mjs';

export function iosAgentConfig(env = process.env, platform = process.platform) {
  if (platform !== 'darwin') throw new Error('The iOS agent requires macOS');
  if (env.AGENT_IOS_ISOLATION !== 'trusted-lab-only') throw new Error('Configure a dedicated trusted lab Mac');
  const url = new URL(agentBrokerUrl(env));
  if (url.protocol !== 'wss:' || url.pathname !== '/agent/connect' || url.username || url.password || url.search || url.hash ||
      env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('A verified TLS broker is required');
  const agentId = agentIdentity(env);
  const simulator = env.AGENT_IOS_SIMULATOR_UDID;
  if (!/^[\x21-\x7e]{32,4096}$/.test(env.AGENT_TOKEN ?? '') || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(agentId ?? '') ||
      simulator && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(simulator)) throw new Error('Invalid iOS agent identity or simulator UDID');
  function absolute(name) {
    const value = env[name];
    if (!value || value === '/' || !path.posix.isAbsolute(value) || path.posix.normalize(value) !== value || /[\x00-\x1f\x7f\\]/.test(value)) throw new Error('Invalid path: ' + name);
    return value;
  }
  const stateDir = absolute('AGENT_STATE_DIR');
  const tlsPinFile = env.AGENT_IOS_TLS_PIN_FILE === undefined ? undefined : absolute('AGENT_IOS_TLS_PIN_FILE');
  const mediaEnabled = Boolean(env.AGENT_IOS_IDB_PATH || env.AGENT_IOS_FFMPEG_PATH);
  const media = mediaEnabled ? { idbPath: absolute('AGENT_IOS_IDB_PATH'), ffmpegPath: absolute('AGENT_IOS_FFMPEG_PATH') } : {};
  if (env.AGENT_IOS_AUDIO_LOOPBACK && (!mediaEnabled || env.AGENT_IOS_AUDIO_LOOPBACK !== 'BlackHole 2ch'))
    throw new Error('Audio requires a dedicated BlackHole 2ch simulator output');
  const name = env.AGENT_NAME || os.hostname();
  if (name.length > 120 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('Invalid iOS agent name');
  return { ...media, tlsPinFile, audioLoopback: Boolean(env.AGENT_IOS_AUDIO_LOOPBACK), brokerUrl: url.href, agentId, token: env.AGENT_TOKEN, name, stateDir,
    ...(simulator ? { allowlist: [simulator] } : { managed: true }), appiumPath: absolute('AGENT_IOS_APPIUM_PATH'),
    appiumHome: absolute('AGENT_IOS_APPIUM_HOME'), workDir: path.posix.join(stateDir, 'work'),
    heartbeatMs: 10000, maintenanceMs: 5000, disconnectGraceMs: 20000, reconnectMs: 1000,
    registrationTimeoutMs: 10000, shutdownTimeoutMs: 180000, maxPending: 64 };
}

export function createIosRuntime(config, provider) {
  const apps = ['ios-app-list','ios-app-begin','ios-app-chunk','ios-app-install','ios-app-abort','ios-app-launch'];
  const diagnostics = ['ios-inspect', 'ios-crashes'];
  const media = ['ios-media-open','ios-media-read','ios-media-close'];
  const protocol = {
    kind: 'ios-simulator', platform: 'ios', controller: entry => entry.controller,
    actions: ['start', 'stop', 'kill', 'webdriver', 'screenshot', 'ios-logs', 'ios-control', ...apps, ...media, ...diagnostics],
    timed: action => action === 'webdriver' || action === 'ios-control' || apps.includes(action) || diagnostics.includes(action),
    // A native touch never uses WebDriver. The HID writer preserves finger
    // order without waiting behind slow tree snapshots or app uploads.
    // The app list is an in-memory snapshot, available during the cold
    // connection handshake. Installation and launch remain serialized.
    independent: (action, params) => action === 'screenshot' || action === 'ios-logs' || media.includes(action) ||
      action === 'ios-app-list' || (action === 'ios-control' && params?.action === 'touch'),
    cancelOnDisconnect: ['start', 'webdriver', 'ios-control', ...diagnostics, ...apps.filter(action => action !== 'ios-app-list')],
    closeChannels: () => { for (const entry of provider.sessions.values()) stopIosMedia(entry.media); },
    pendingCleanup: source => [...source.sessions].filter(([, entry]) => entry.cleanupPending && !entry.stopping).map(([id]) => id),
    capabilities: () => provider.capabilities,
    metrics: () => ({ iosDependencies: provider.runtime.versions, iosRuntimes: provider.runtime.installedRuntimes,
      ...(provider.managed && provider.runtime.lightweight && { iosLightweight: true }),
      iosStorage: provider.runtime.storage, diskFreeGb: provider.runtime.storage?.runtimeFreeGiB,
      diskTotalGb: provider.runtime.storage?.runtimeTotalGiB }),
    device: (device, session, cleaning) => device.state === 'quarantined' ? device :
      { ...device, state: cleaning ? 'cleaning' : session ? 'busy' : device.state },
    dispatch({ sessionId, action, deadlineAt, message, job }) {
      const entry = provider.sessions.get(sessionId);
      if (!entry || !provider.describe(entry).ready) throw new Error('Simulator unavailable');
      job.entry = entry;
      const maxCommandMs = action === 'ios-control' && message.params?.action === 'connect' ? 240_000 : 180_000;
      const signal = action === 'ios-control' || apps.includes(action) || diagnostics.includes(action)
        ? AbortSignal.any([job.abort.signal, AbortSignal.timeout(Math.max(0, Math.min(maxCommandMs, deadlineAt - Date.now())))])
        : job.abort.signal;
      return provider.ops[action](entry, message.params ?? {}, { sessionId, deadlineAt, signal });
    },
  };
  return createResourceAgentRuntime({ provider, config, protocol });
}

export function createIosAgent(config, provider = new IosSimulatorProvider({ ...config, webdriver: iosWebDriver, workerRequest: iosWorkerRequest })) {
  const runtime = createIosRuntime(config, provider);
  return createResourceAgentConnection({ config, runtime, binaryReply: encodeIosReply,
    commandErrorCode: (action, error) => {
      if (action === 'start') {
        if (error?.code === 'ENOSPC') return 'ios_disk_space';
        return ['ios_disk_space', 'ios_prepare_failed', 'ios_boot_failed', 'ios_appium_start_failed', 'ios_appium_timeout'].includes(error?.code)
          ? error.code : 'ios_start_failed';
      }
      if (action === 'stop' || action === 'kill') return 'ios_cleanup_pending';
      return 'ios_command_failed';
    } });
}

async function main() {
  const agent = createIosAgent(iosAgentConfig());
  // A second service, even with another state directory, must never erase the live slot.
  const lock = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    lock.once('error', reject);
    lock.listen({ host: '127.0.0.1', port: 14722, exclusive: true }, resolve);
  });
  const stop = () => { void agent.stop(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await Promise.race([agent.start(), agent.done]);
    return (await agent.done).exitCode;
  } catch (error) {
    console.error('iOS agent startup failed:', error.message);
    await agent.stop('startup-failed');
    return 1;
  }
  finally { lock.close(); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code; if (code) process.exit(code); }).catch(() => {
    console.error('iOS agent startup failed. Check the Mac configuration and exclusive agent port.');
    process.exitCode = 1;
  });
}
