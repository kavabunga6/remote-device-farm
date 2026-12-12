import WebSocket from 'ws';
import { browserBrokerTlsOptions } from './browser-broker-tls.mjs';
import { watchBrokerSocket } from './transport-liveness.mjs';

export function createResourceAgentConnection({ config, runtime, WebSocketImpl = WebSocket, logger = console, channels, commandErrorCode, binaryReply }) {
  const tlsOptions = browserBrokerTlsOptions(config.tlsPinFile);
  let socket;
  let reconnectTimer;
  let heartbeatTimer;
  let maintenanceTimer;
  let graceTimer;
  let registrationTimer;
  let stopping;
  let starting;
  let closing = false;
  let connected = false;
  let delay = config.reconnectMs;
  let finish;
  const extension = channels?.({ config, runtime, logger, getConnection: () => !closing && connected ? socket : undefined });
  const done = new Promise(resolve => { finish = resolve; });

  function send(connection, message, binary) {
    if (closing || connection !== socket || connection.readyState !== WebSocket.OPEN) return;
    extension?.report(message);
    try { connection.send(binary ?? JSON.stringify(message), error => { if (error) connection.terminate(); }); }
    catch { connection.terminate(); }
  }

  function stop(reason = 'shutdown') {
    if (stopping) return stopping;
    closing = true;
    connected = false;
    extension?.stop();
    clearTimeout(reconnectTimer);
    clearTimeout(graceTimer);
    clearTimeout(registrationTimer);
    clearInterval(heartbeatTimer);
    clearTimeout(maintenanceTimer);
    socket?.terminate();
    stopping = (async () => {
      let timeout;
      let exitCode = reason === 'revoked' || reason === 'startup-failed' ? 1 : 0;
      try {
        await Promise.race([runtime.shutdown(), new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('browser_shutdown_timeout')), config.shutdownTimeoutMs);
        })]);
      } catch { exitCode = 1; logger.error('browser_shutdown_cleanup_pending'); }
      finally { clearTimeout(timeout); }
      const result = { exitCode, reason };
      finish(result);
      return result;
    })();
    return stopping;
  }

  function maintain() {
    if (closing) return;
    Promise.resolve().then(() => runtime.maintain()).catch(() => logger.warn('browser_maintenance_failed')).finally(() => {
      if (!closing) maintenanceTimer = setTimeout(maintain, config.maintenanceMs);
    });
  }

  function connect() {
    if (closing) return;
    const connection = new WebSocketImpl(config.brokerUrl, { ...tlsOptions, headers: { Authorization: `Bearer ${config.token}` },
      maxPayload: 18 * 1024 * 1024, handshakeTimeout: 10_000, perMessageDeflate: false });
    socket = connection;
    watchBrokerSocket(connection);
    const pendingIds = new Set();
    let announced = false;
    let welcomed = false;
    const open = () => !closing && socket === connection && connection.readyState === WebSocket.OPEN;
    const current = () => open() && welcomed;
    connection.on('open', () => {
      if (closing || socket !== connection) return connection.terminate();
      announced = true;
      registrationTimer = setTimeout(() => connection.terminate(), config.registrationTimeoutMs);
      send(connection, runtime.report('hello'));
    });
    connection.on('message', (raw, binary) => {
      if (!open() || binary) return;
      let message;
      try { message = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (message?.type === 'welcome') {
        if (!announced || message.hostId !== config.agentId) { connection.close(1008, 'invalid_welcome'); return; }
        if (welcomed) return;
        welcomed = true;
        connected = true;
        delay = config.reconnectMs;
        clearTimeout(graceTimer);
        graceTimer = undefined;
        clearTimeout(registrationTimer);
        heartbeatTimer = setInterval(() => {
          if (!current()) return;
          send(connection, runtime.report('heartbeat'));
        }, config.heartbeatMs);
        return;
      }
      if (!current()) return;
      if (message?.type !== 'command') return;
      if (typeof message.id !== 'string' || message.id.length > 64) return;
      if (pendingIds.has(message.id)) { connection.close(1008, 'duplicate_command'); return; }
      if (pendingIds.size >= config.maxPending) {
        runtime.cancelCommand(message);
        send(connection, { type: 'result', id: message.id, ok: false, error: 'browser_agent_busy' });
        return;
      }
      pendingIds.add(message.id);
      extension?.command(message);
      Promise.resolve().then(() => runtime.command(message, current)).then(data => {
        try {
          send(connection, { type: 'result', id: message.id, ok: true, data }, binaryReply?.(message, data));
        } catch {
          send(connection, { type: 'result', id: message.id, ok: false, error: 'invalid_reply' });
        }
      }, error => {
        // Never return provider/HTTP error text, which may contain capabilities or credentials.
        const code = extension?.errorCode(message.action, error) ?? commandErrorCode?.(message.action, error);
        send(connection, { type: 'result', id: message.id, ok: false, ...(code ? { code } : {}),
          error: code ?? 'browser_command_failed' });
      }).finally(() => pendingIds.delete(message.id));
    });
    connection.on('error', () => logger.warn('browser_broker_connection_failed'));
    connection.on('close', code => {
      runtime.retireConnection?.(current);
      if (socket !== connection) return;
      announced = false;
      welcomed = false;
      connected = false;
      extension?.stop();
      clearTimeout(registrationTimer);
      clearInterval(heartbeatTimer);
      if (closing) return;
      if (code === 4003) { void stop('revoked'); return; }
      // Do not extend the lease grace on repeated failed connection attempts.
      graceTimer ??= setTimeout(() => {
        runtime.cleanupAll().catch(() => logger.error('browser_disconnect_cleanup_pending'));
      }, config.disconnectGraceMs);
      reconnectTimer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30_000);
    });
  }

  function start() {
    if (closing) return Promise.resolve();
    starting ??= (async () => { await runtime.initialize(); if (!closing) { maintain(); connect(); } })();
    return starting;
  }

  return { start, stop, done,
    get connected() { return connected; } };
}
