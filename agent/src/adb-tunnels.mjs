import net from 'node:net';
import { runProcess } from './adb.mjs';
import { AdbServerFilter, adbFailure } from './adb-proxy.mjs';
import { AdbDeviceAuth } from './adb-device-auth.mjs';
import { diagnostic } from './diagnostics.mjs';
import { redactDiagnostic } from './session-diagnostics.mjs';

const MAX_TUNNELS_PER_SESSION = 8;
const MAX_PENDING_BYTES = 1024 * 1024;
const MAX_TCP_QUEUE = 4 * 1024 * 1024;
const MAX_BROKER_QUEUE = 8 * 1024 * 1024;

async function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const port = listener.address().port;
      listener.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

export function createAdbTunnels({ registry, adb, send, bufferedAmount, maxTunnels, connect = net.connect }) {
  const tunnels = new Map();

  function sendData(tunnelId, bytes) {
    send({ type: 'tunnel-data', tunnelId, data: bytes.toString('base64') });
  }

  function authFailure(sessionId, message) {
    send({ type: 'session-log', sessionId, event: { service: 'agent', severity: 'error',
      code: 'session.adb_device_auth_failed', message } });
  }

  function close(tunnelId, notify = false) {
    const tunnel = tunnels.get(tunnelId);
    if (!tunnel) return;
    tunnels.delete(tunnelId);
    clearTimeout(tunnel.authTimer);
    tunnel.socket?.destroy();
    if (tunnel.adbPort) runProcess('adb', ['-P', String(tunnel.adbPort), 'kill-server'], { timeoutMs: 5000 }).catch(() => {});
    if (notify) send({ type: 'tunnel-close', tunnelId });
  }

  function closeSession(sessionId) {
    for (const [id, tunnel] of tunnels) {
      if (tunnel.sessionId === sessionId) close(id, true);
    }
  }

  function closeAll() {
    for (const id of [...tunnels.keys()]) close(id);
  }

  function processClientData(tunnelId, tunnel, bytes) {
    const device = tunnel.mode === 'device';
    try {
      const chunks = device ? tunnel.auth.fromClient(bytes) : tunnel.filter.transform(bytes);
      for (const chunk of chunks) {
        if (!tunnel.socket || tunnel.socket.destroyed || tunnel.socket.writableLength + chunk.length > MAX_TCP_QUEUE) {
          throw new Error(device ? diagnostic('main.dc635f2bd1') : diagnostic('main.bc283d8723'));
        }
        tunnel.socket.write(chunk);
      }
      if (!device && tunnel.filter.syntheticResponse) {
        sendData(tunnelId, tunnel.filter.syntheticResponse);
        close(tunnelId, true);
      }
    } catch (error) {
      if (!device) sendData(tunnelId, adbFailure(error.message));
      close(tunnelId, true);
    }
  }

  async function connectIsolatedAdb(tunnelId, tunnel, port, serial) {
    tunnel.adbPort = port;
    const started = await runProcess('adb', ['-P', String(port), 'start-server'], { timeoutMs: 10000 });
    if (started.exitCode !== 0) throw new Error(started.stderr || diagnostic('main.a9fdf936fa'));
    let connected = false;
    for (let attempt = 0; attempt < 15 && tunnels.get(tunnelId) === tunnel; attempt++) {
      const result = await runProcess('adb', ['-P', String(port), 'connect', serial], { timeoutMs: 5000 }).catch(() => null);
      if (result?.exitCode === 0 && !/failed|unable|cannot/i.test(result.stdout)) { connected = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (tunnels.get(tunnelId) !== tunnel) {
      await runProcess('adb', ['-P', String(port), 'kill-server'], { timeoutMs: 5000 }).catch(() => {});
      return;
    }
    if (!connected) throw new Error(diagnostic('main.3b2aa8195d'));
  }

  function fail(tunnelId, tunnel, error) {
    if (tunnels.get(tunnelId) !== tunnel) return;
    if (tunnel.mode === 'device') authFailure(tunnel.sessionId, redactDiagnostic(error.message));
    else sendData(tunnelId, adbFailure(error.message));
    close(tunnelId, true);
  }

  function attachSocket(tunnelId, tunnel, tcp) {
    tunnel.socket = tcp;
    // A disconnected socket can still deliver callbacks after its ID is reused.
    const current = () => tunnels.get(tunnelId) === tunnel;
    const finish = () => { if (current()) close(tunnelId, true); };
    tcp.on('connect', () => {
      for (const bytes of tunnel.queue) {
        if (!current()) break;
        processClientData(tunnelId, tunnel, bytes);
      }
      tunnel.queue = [];
      tunnel.queueSize = 0;
    });
    tcp.on('data', buffer => {
      if (!current()) return;
      if (bufferedAmount() > MAX_BROKER_QUEUE) return finish();
      try {
        if (tunnel.mode === 'device') {
          const { toClient, toDevice } = tunnel.auth.fromDevice(buffer);
          for (const chunk of toDevice) tcp.write(chunk);
          for (const chunk of toClient) sendData(tunnelId, chunk);
          if (tunnel.auth.ready) clearTimeout(tunnel.authTimer);
        } else {
          const { toClient, toServer } = tunnel.filter.fromServer(buffer);
          for (const chunk of toClient) sendData(tunnelId, chunk);
          for (const chunk of toServer) tcp.write(chunk);
        }
      } catch (error) {
        fail(tunnelId, tunnel, error);
      }
    });
    tcp.on('error', finish);
    tcp.on('close', finish);
  }

  async function open({ tunnelId, sessionId, mode: requestedMode }) {
    if (typeof tunnelId !== 'string' || tunnelId.length > 128 || tunnels.has(tunnelId)) return;
    const mode = requestedMode === 'device' ? 'device' : requestedMode === undefined ? 'server' : null;
    if (!mode) { send({ type: 'tunnel-close', tunnelId }); return; }
    let target;
    try {
      const { provider, session } = registry.require(sessionId);
      target = provider.tunnelTarget(session);
      if (!target || (mode === 'device' && !target.deviceTcp)) throw new Error(diagnostic('main.d09ed996af'));
    } catch {
      send({ type: 'tunnel-close', tunnelId });
      return;
    }
    if (tunnels.size >= maxTunnels ||
        [...tunnels.values()].filter(entry => entry.sessionId === sessionId).length >= MAX_TUNNELS_PER_SESSION) {
      sendData(tunnelId, adbFailure(diagnostic('adb.tunnelLimit')));
      send({ type: 'tunnel-close', tunnelId });
      return;
    }
    const tunnel = { sessionId, mode, filter: mode === 'server' ? new AdbServerFilter(target.serial) : null,
      socket: null, adbPort: null, queue: [], queueSize: 0 };
    tunnels.set(tunnelId, tunnel);
    try {
      if (mode === 'device') {
        tunnel.auth = new AdbDeviceAuth(await adb.authSigner());
        if (tunnels.get(tunnelId) !== tunnel) return;
        tunnel.authTimer = setTimeout(() => {
          authFailure(sessionId, diagnostic('main.ff44989e5d'));
          close(tunnelId, true);
        }, 12_000);
        tunnel.authTimer.unref();
        const tcp = connect(target.deviceTcp);
        tcp.setNoDelay(true);
        attachSocket(tunnelId, tunnel, tcp);
        return;
      }

      // Each emulator gets a private ADB server. USB leases share the agent's
      // server, with AdbServerFilter pinning commands to the leased serial.
      const shared = target.adbServer === 'shared';
      const port = shared ? 5037 : await freeLoopbackPort();
      if (tunnels.get(tunnelId) !== tunnel) return;
      if (!shared) await connectIsolatedAdb(tunnelId, tunnel, port, target.serial);
      if (tunnels.get(tunnelId) !== tunnel) return;
      attachSocket(tunnelId, tunnel, connect({ host: '127.0.0.1', port }));
    } catch (error) {
      fail(tunnelId, tunnel, error);
    }
  }

  function data(message) {
    const tunnel = tunnels.get(message.tunnelId);
    if (!tunnel || typeof message.data !== 'string' || message.data.length > 180000 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(message.data)) return close(message.tunnelId, true);
    const bytes = Buffer.from(message.data, 'base64');
    if (!tunnel.socket?.readyState || tunnel.socket.connecting) {
      tunnel.queueSize += bytes.length;
      if (tunnel.queueSize > MAX_PENDING_BYTES) return close(message.tunnelId, true);
      tunnel.queue.push(bytes);
    } else processClientData(message.tunnelId, tunnel, bytes);
  }

  return { open, data, close, closeSession, closeAll };
}
