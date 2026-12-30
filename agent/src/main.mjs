import { MAX_NODE_SLOTS } from './node-policy.mjs';
import { diagnostic } from './diagnostics.mjs';
import { agentMessage } from './messages.mjs';
import { runKeyed } from './keyed-queue.mjs';
import { redactDiagnostic } from './session-diagnostics.mjs';
import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { InputGate, INPUT_MAX_AGE_MS } from './input-gate.mjs';
import { watchBrokerSocket } from './transport-liveness.mjs';
import { WebRtcManager } from './webrtc.mjs';
import { loadRtcConfig } from './rtc-config.mjs';
import { createAdbTunnels } from './adb-tunnels.mjs';
import { loadConfig } from './config.mjs';
import { apkTransferError } from './apk-install.mjs';
import { ControlClient } from './control-ipc.mjs';
import { AdbClient, runProcess } from './adb.mjs';
import { EnvTools } from './env-tools.mjs';
import { AppTransfers, recoverUploadDirectories } from './app-transfer.mjs';
import { tmpdir } from 'node:os';
import { ManagedAppium, assertAppiumAndroid } from './managed-appium.mjs';
import { StreamManager } from './scrcpy.mjs';
import { encodeVideoFrame, legacyVideoJson, VIDEO_PROTOCOL } from './video-wire.mjs';
import { emulatorStreamFactories } from './emulator-streams.mjs';
import { AndroidAudioStream } from './android-audio.mjs';
import { dispatchCommand, dispatchNodeAction } from './command-dispatch.mjs';
import { SlotReservations } from './capacity.mjs';
import { progressReporter } from './startup-progress.mjs';
import { HostMetricsCollector } from './host-metrics.mjs';
import { ProviderRegistry } from './providers/registry.mjs';
import { EmulatorProvider } from './providers/emulator.mjs';
import { UsbAndroidProvider } from './providers/usb-android.mjs';
import { QuarantineStore } from './providers/quarantine-store.mjs';
import { CommandAndroidWipe } from './providers/wipe.mjs';

const config = loadConfig();
const control = new ControlClient();
const hostMetrics = new HostMetricsCollector(control);
const adb = new AdbClient();
const envTools = new EnvTools(adb, { control, emuMode: config.emuConsole });
const appTransfers = new AppTransfers(adb, { tmpRoot: process.env.AGENT_TRANSFER_DIR || tmpdir() });
const managedAppium = new ManagedAppium();
const locks = new Map();
const startups = new Map();
const slotReservations = new SlotReservations();
let socket;
let reconnectDelayMs = 1000;
let heartbeatTimer;
let streamDisconnectTimer;
let maintenanceTask;
const heartbeatTasks = new WeakMap();
let rtc;
const relayMedia = new Map();
const relayNeedsKeyframe = new Set();
let closing = false;

const streams = new StreamManager({
  adb,
  serverPath: config.scrcpyServerPath,
  ...emulatorStreamFactories(config, sessionId => emulator.sessions.get(sessionId)),
  screenshotIntervalMs: config.streamIntervalMs,
  onScreenshots: sessionId => rtc?.invalidateSessionVideo(sessionId),
  createNativeAudioStream: options => new AndroidAudioStream({ ...options, adb, serverPath: config.scrcpyServerPath }),
  canEmitVideo: sessionId => rtc?.hasPeers(sessionId) || (relayMedia.get(sessionId) !== false && socket?.readyState === WebSocket.OPEN && socket.bufferedAmount < 256 * 1024),
  emit: (event) => { rtc?.publish(event); send(event); },
});
const inputGate = new InputGate({ releaseInput: sessionId => streams.releaseInput(sessionId) });
rtc = new WebRtcManager({ streams, config: loadRtcConfig(),
  input: (sessionId, peerId, meta, params) => dispatchInput({ sessionId, action: 'input', params, input: { ...meta, epoch: peerId } }),
  openInput: (sessionId, epoch) => inputGate.open(sessionId, epoch),
  releaseInput: (sessionId, epoch) => inputGate.release(sessionId, epoch),
});

// Alerts for admins (device quarantined, cleanup stuck). Kept until the broker acknowledges them, and re-sent
// after every reconnect, so an outage cannot swallow one.
const alerts = new Map();
function raiseAlert(alert) {
  alerts.set(alert.id, alert);
  console.error(diagnostic('main.32f13d1a2f', { p0: alert.event, p1: alert.kind, p2: alert.deviceId, p3: alert.reason }));
  send({ type: 'device-alert', ...alert });
}
const resendAlerts = () => { for (const alert of alerts.values()) send({ type: 'device-alert', ...alert }); };

const execute = runProcess;
const deviceStore = new QuarantineStore(config.stateDir);
const providers = [new EmulatorProvider({ control, adb, streams, appTransfers, envTools, slotReservations, metrics: () => hostMetrics.collect(), config, alert: raiseAlert })];
if (config.usb.enabled) {
  const wiper = new CommandAndroidWipe(adb, execute, { command: config.usb.wipeCmd });
  providers.push(new UsbAndroidProvider({ adb, streams, appTransfers, execute, allowlist: config.usb.allowlist, store: deviceStore, wiper, alert: raiseAlert }));
}
const registry = new ProviderRegistry(providers);
const emulator = providers[0];
const tunnels = createAdbTunnels({
  registry, adb, send, bufferedAmount: () => socket?.bufferedAmount, maxTunnels: config.adbTunnelsPerHost,
});

function send(message) {
  if (socket?.readyState === WebSocket.OPEN && (message.type === 'hello' || socket.welcomed)) {
    const routedMedia = message.type === 'frame' || message.type === 'video-frame' ||
      (message.type === 'audio-frame' && message.codec === 'opus');
    if ((routedMedia || message.type === 'audio-frame') && emulator.sessions.get(message.sessionId)?.recoveryPending) return;
    if (routedMedia && relayMedia.get(message.sessionId) === false) {
      if (message.type === 'video-frame') relayNeedsKeyframe.add(message.sessionId);
      return;
    }
    if (socket.bufferedAmount > 256 * 1024 && ['frame', 'video-frame', 'audio-frame'].includes(message.type)) {
      if (message.type === 'video-frame') relayNeedsKeyframe.add(message.sessionId);
      return;
    }
    if (message.type === 'video-frame' && relayNeedsKeyframe.has(message.sessionId)) {
      if (!message.keyframe) { streams.streams.get(message.sessionId)?.requestKeyframe?.(); return; }
      relayNeedsKeyframe.delete(message.sessionId);
    }
    if (message.type === 'video-frame') {
      const binary = relayMedia.get(message.sessionId) === VIDEO_PROTOCOL && encodeVideoFrame(message);
      socket.send(binary || legacyVideoJson(message));
    } else socket.send(JSON.stringify(message));
    return true;
  }
  return false;
}

const metrics = () => hostMetrics.collect();


async function announce(type, connection = socket) {
  // Slow probes must not queue heartbeats, nor publish a stale hello on a new socket.
  if (type === 'heartbeat') {
    void runMaintenance();
    const previous = heartbeatTasks.get(connection);
    if (previous) return previous;
  }
  const task = (async () => {
    const host = await metrics();
    const capabilities = await registry.describeProviders();
    if (closing || socket !== connection || connection?.readyState !== WebSocket.OPEN) return;
    const sent = send({ type, hostId: config.agentId, name: config.name, slots: emulator.policy.slots,
      policyVersion: 1, policyRevision: emulator.policy.revision,
      adbTunnelsPerHost: config.adbTunnelsPerHost,
      metrics: { ...host, maxNodeSlots: MAX_NODE_SLOTS, dynamicSlotLimit: config.dynamicSlotLimit },
      activeSessions: registry.activeSessions(),
      ...(type === 'hello' ? { sessionDiagnostics: emulator.recoveryDiagnostics } : {}),
      providers: capabilities });
    if (sent && type === 'hello') emulator.recoveryDiagnostics = [];
  })();
  if (type === 'heartbeat' && connection) heartbeatTasks.set(connection, task);
  try { await task; }
  finally { if (connection && heartbeatTasks.get(connection) === task) heartbeatTasks.delete(connection); }
}

function runMaintenance() {
  if (maintenanceTask) return maintenanceTask;
  maintenanceTask = (async () => {
    await reconcileStoppedSessions();
    await registry.maintainAll({
      onLog: event => send({ type: 'session-log', sessionId: event.sessionId, event }),
    });
  })().catch(error => console.warn(diagnostic('main.8a5781451e', { p0: error.message })))
    .finally(() => { maintenanceTask = undefined; });
  return maintenanceTask;
}

async function reconcileStoppedSessions() {
  for (const provider of providers) {
    const prior = new Map(provider.sessions);
    for (const sessionId of await registry.reconcile(provider.kind)) {
      await withSessionLock(sessionId, async () => {
        const current = provider.sessions.get(sessionId);
        if (!current || current !== prior.get(sessionId)) return;
        console.warn(diagnostic('main.f56dfc76bb', { p0: provider.kind, p1: sessionId }));
        const onLog = event => send({ type: 'session-log', sessionId, event });
        onLog({ code: 'session.unexpected_stop', message: agentMessage('agent.unexpectedStop'), severity: 'error', service: 'agent' });
        try { await stop(sessionId, { onLog }); }
        catch (error) { onLog({ code: 'session.cleanup_deferred', message: error.message, severity: 'error', service: 'agent' }); console.warn(diagnostic('main.de47bde201', { p0: sessionId, p1: error.message })); }
      });
    }
  }
}

async function recoverContainers() {
  if (config.usb.enabled) await deviceStore.load();
  await registry.recoverAll();
}

function validSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9-]{8,64}$/.test(sessionId)) throw new Error(diagnostic('main.2aa56153a9'));
  return sessionId;
}

function withSessionLock(sessionId, fn) {
  return runKeyed(locks, sessionId, fn);
}

async function start(sessionId, params, options) {
  validSessionId(sessionId);
  return registry.start(sessionId, params, options);
}

async function stop(sessionId, options) {
  validSessionId(sessionId);
  await appTransfers.discardSession(sessionId);
  const entry = registry.owner(sessionId)?.sessions.get(sessionId);
  entry?.uiAbort?.abort();
  entry?.automationAbort?.abort();
  entry?.performanceAbort?.abort();
  await managedAppium.stop(sessionId);
  relayMedia.delete(sessionId);
  relayNeedsKeyframe.delete(sessionId);
  await rtc.closeSession(sessionId);
  await inputGate.disposeSession(sessionId);
  await streams.dispose(sessionId);
  tunnels.closeSession(sessionId);
  try { await registry.stop(sessionId, options); }
  catch (error) { registry.cleanupFailed(sessionId, error); throw error; }
  return { stopped: true };
}

async function command(message, options) {
  if (registry.isNodeAction(message.action)) {
    return dispatchNodeAction(message.action, message.params, { registry, announce, signal: options?.signal });
  }
  const sessionId = validSessionId(message.sessionId);
  const params = message.params || {};
  switch (message.action) {
    case 'appium': {
      const { provider, session } = registry.require(sessionId);
      assertAppiumAndroid(provider.describe(session).sdkLevel);
      session.automationAbort ??= new AbortController();
      return managedAppium.request(sessionId, session.serial, params, { signal: session.automationAbort.signal });
    }
    case 'input-open': registry.require(sessionId); return inputGate.open(sessionId, params.epoch);
    case 'input-release': return inputGate.release(sessionId, params.epoch);
    case 'rtc-capabilities': return { ...rtc.capabilities(), canSelectScrcpy: true };
    case 'rtc-offer': { const { session } = registry.require(sessionId); return rtc.offer(sessionId, session.serial, params); }
    case 'rtc-close': return rtc.close(sessionId, params.peerId);
    case 'rtc-renew': return rtc.renew(sessionId, params.peerId);
    case 'stream-start':
      relayMedia.set(sessionId, params.relayMedia === false ? false : params.videoTransport === VIDEO_PROTOCOL ? VIDEO_PROTOCOL : true);
      return registry.execute(message.action, sessionId, params);
    case 'start': return start(sessionId, params, options);
    case 'stop':
    case 'kill': return stop(sessionId, options);
    default: return registry.execute(message.action, sessionId, params, options);
  }
}

async function dispatchInput(message) {
  validSessionId(message.sessionId);
  const ephemeral = !message.input;
  if (ephemeral && message.params?.kind === 'touch') throw new Error(diagnostic('main.467e4fc3ec'));
  const meta = message.input || { epoch: randomUUID(), seq: 1, deadline: Date.now() + INPUT_MAX_AGE_MS };
  if (ephemeral) inputGate.open(message.sessionId, meta.epoch);
  try {
    return await inputGate.dispatch(message.sessionId, meta, message.params, (assertInputFresh, params) => {
      const guarded = { ...message, params: { ...params, inputDeadline: meta.deadline } };
      return dispatchCommand(guarded, {
        command: () => command(guarded), withSessionLock, registry, streams, validateSessionId: validSessionId, assertInputFresh,
      });
    });
  } finally { if (ephemeral) await inputGate.release(message.sessionId, meta.epoch); }
}

async function handleCommand(message, connectionSignal) {
  const id = message.id;
  if (typeof id !== 'string' || id.length > 128) return;
  // A legacy agent must see an unknown action, never an ordinary start
  // with an option its profile parser could silently discard.
  if (message.action === 'start-proxy-guard-v1' || message.action === 'start-proxy-only') {
    if (message.params?.profile?.proxyOnly !== true || (message.params.kind ?? 'emulator') !== 'emulator') {
      return send({ type: 'result', id, ok: false, error: 'android_proxy_unavailable' });
    }
    message = { ...message, action: 'start' };
  }
  const startup = message.action === 'start' ? new AbortController() : null;
  if (startup) {
    if (startups.has(message.sessionId)) { send({ type: 'result', id, ok: false, error: diagnostic('agent-control.60d7a872e9') }); return; }
    startups.set(message.sessionId, startup);
  }
  if (['stop', 'kill'].includes(message.action)) startups.get(message.sessionId)?.abort(new Error(agentMessage('agent.1af461dcc07c')));
  const options = startup ? { signal: AbortSignal.any([startup.signal, AbortSignal.timeout(60 * 60_000)]), onProgress: progressReporter(progress =>
    send({ type: 'startup-progress', requestId: id, sessionId: message.sessionId, progress })) } : {};
  // Reads may also be cancelled individually. Writes belong to this broker connection.
  if (message.action === 'image-cache' || message.action === 'image-cache-remove' || message.action === 'image-cache-untag') {
    options.signal = connectionSignal;
  }
  // Start the budget before dispatch so a waiter on either session lock
  // cannot connect a previously rejected proxy after the broker times out.
  if (message.action === 'android-proxy') {
    options.deadline = Date.now() + 28_000;
    options.signal = AbortSignal.timeout(28_000);
  }
  if (['start', 'stop', 'kill'].includes(message.action)) options.onLog = event => send({ type: 'session-log', requestId: id, sessionId: message.sessionId, event });
  try {
    const data = message.action === 'input' ? await dispatchInput(message) : await dispatchCommand(message, {
      command: () => command(message, options), withSessionLock, registry, streams, validateSessionId: validSessionId,
    });
    send({ type: 'result', id, ok: true, data });
  } catch (error) {
    const transfer = apkTransferError(message.action, error);
    if (transfer) return send({ type: 'result', id, ok: false, ...transfer });
    if (message.action === 'android-snapshots') {
      // Only public operation results cross this boundary, never console text
      // or Docker diagnostics, which may contain local paths and identifiers.
      const code = /^snapshot_(?:invalid|unavailable|exists|limit|missing|space|busy|unconfirmed)$/.test(error.message)
        ? error.message : 'snapshot_unconfirmed';
      return send({ type: 'result', id, ok: false, code, error: code });
    }
    const code = error.code;
    const exposeCode = typeof code === 'string' && (code.startsWith('input_') || code === 'device_capability_unavailable' || code === 'performance_busy');
    const detail = error.message || diagnostic('main.commandFailed');
    const safeDetail = ['start', 'stop', 'kill'].includes(message.action)
      ? redactDiagnostic(detail, [...Object.values(message.params?.profile?.containerEnv || {}), message.params?.profile?.registryAuth?.password]) : detail;
    send({ type: 'result', id, ok: false, error: safeDetail, ...(exposeCode ? { code } : {}) });
  } finally { if (startup && startups.get(message.sessionId) === startup) startups.delete(message.sessionId); }
}

function connect() {
  if (closing) return;
  const reconnecting = Boolean(socket);
  const connection = new WebSocket(config.brokerUrl, { headers: { Authorization: `Bearer ${config.token}` }, maxPayload: 80 * 1024 * 1024 });
  socket = connection;
  let welcomeTimer;
  const disconnected = new AbortController();
  const cacheReads = new Map();
  watchBrokerSocket(connection);
  socket.on('open', async () => {
    if (closing || socket !== connection) return;
    welcomeTimer = setTimeout(() => connection.terminate(), 15_000);
    welcomeTimer?.unref?.();
    clearTimeout(streamDisconnectTimer);
    streamDisconnectTimer = undefined;
    if (reconnecting) emulator.beginReconnect();
    try { await announce('hello', connection); } catch (error) { console.warn(diagnostic('main.478a7b14c6', { p0: error.message })); }
  });
  // WebSocket.OPEN precedes broker registration. No alerts, input results,
  // frames or maintenance messages may overtake the broker's welcome.
  function welcome() {
    if (connection.welcomed) return;
    connection.welcomed = true;
    clearTimeout(welcomeTimer);
    reconnectDelayMs = 1000;
    resendAlerts();
    if ((reconnecting && emulator.sessions.size) ||
        [...emulator.sessions.values()].some(s => s.proxyOnly && s.recoveryPending)) {
      void runMaintenance().then(() => {
        if (socket === connection && connection.readyState === WebSocket.OPEN) return announce('heartbeat', connection);
      }).catch(error => console.warn(diagnostic('main.8a5781451e', { p0: error.message })));
    }
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => announce('heartbeat', connection).catch((error) => console.warn(error.message)), 10000);
    console.log(diagnostic('main.416be1e93a', { p0: config.agentId }));
  }
  socket.on('message', (raw) => {
    if (closing || socket !== connection || connection.readyState !== WebSocket.OPEN) return;
    let message;
    try { message = JSON.parse(raw.toString('utf8')); } catch { return; }
    if (message.type === 'welcome' && message.hostId === config.agentId) return welcome();
    if (!connection.welcomed) return;
    if (message.type === 'cancel-image-cache') {
      cacheReads.get(message.id)?.abort();
      return;
    }
    if (message.type === 'command' && message.action === 'image-cache') {
      const { id } = message;
      if (typeof id !== 'string' || !id || id.length > 128 || cacheReads.has(id)) return;
      const read = new AbortController();
      cacheReads.set(id, read);
      void handleCommand(message, AbortSignal.any([disconnected.signal, read.signal])).finally(() => cacheReads.delete(id));
      return;
    }
    if (message.type === 'command') handleCommand(message, disconnected.signal);
    else if (message.type === 'alert-ack') alerts.delete(String(message.id));
    else if (message.type === 'tunnel-open') void tunnels.open(message);
    else if (message.type === 'tunnel-data') tunnels.data(message);
    else if (message.type === 'tunnel-close') tunnels.close(message.tunnelId);
  });
  socket.on('close', () => {
    disconnected.abort();
    clearTimeout(welcomeTimer);
    if (socket !== connection) return;
    emulator.traceCapture.dispose();
    // A replacement broker connection negotiates its own video format.
    for (const [id, mode] of relayMedia) if (mode === VIDEO_PROTOCOL) relayMedia.set(id, true);
    clearInterval(heartbeatTimer);
    tunnels.closeAll();
    void inputGate.disconnect();
    void rtc.closeAll();
    clearTimeout(streamDisconnectTimer);
    if (!closing) streamDisconnectTimer = setTimeout(() => {
      for (const id of streams.streams.keys()) streams.stop(id).catch(() => {});
    }, 20_000);
    streamDisconnectTimer?.unref?.();
    if (!closing) {
      setTimeout(connect, reconnectDelayMs);
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30000);
    }
  });
  socket.on('error', (error) => console.warn(diagnostic('main.4db48f5b05', { p0: error.message })));
}

async function shutdown() {
  if (closing) return;
  closing = true;
  emulator.traceCapture.dispose();
  clearInterval(heartbeatTimer);
  clearTimeout(streamDisconnectTimer);
  await inputGate.disconnect();
  await rtc.closeAll();
  socket?.close();
  tunnels.closeAll();
  await managedAppium.close();
  await Promise.allSettled([...streams.streams.keys()].map((id) => streams.stop(id)));
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await recoverUploadDirectories(process.env.AGENT_TRANSFER_DIR);
for (let attempt = 0; ; attempt++) {
  try { await recoverContainers(); break; }
  catch (error) {
    if (attempt >= 29) throw error;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
connect();
