import http from 'node:http';
import { parseDockerStream } from '../emu-console.mjs';
import { proxyError } from './policy.mjs';

// Supply a single JSON record over Docker exec's stdin. In particular, do
// not use an exec environment, a file in the writable layer, or an argv.
export async function sendProxy(docker, id, cli, epoch, proxy, { signal, deadline = Infinity } = {}) {
  const expiry = Math.min(deadline, Date.now() + 9000);
  if (expiry <= Date.now()) throw proxyError();
  signal?.throwIfAborted();
  const exec = await docker.request('POST', '/containers/' + id + '/exec', {
    AttachStdout: true, AttachStdin: true, AttachStderr: true, Tty: false,
    Cmd: [...cli, 'apply', epoch, String(expiry)],
  }, { timeoutMs: 3000, signal });
  signal?.throwIfAborted();
  if (!/^[a-f0-9]{64}$/.test(exec?.Id) || !/^\/v1\.\d+$/.test(docker.apiPrefix)) throw proxyError();
  const data = await new Promise((resolve, reject) => {
    const body = JSON.stringify({ Detach: false, Tty: false });
    const request = http.request({
      socketPath: docker.socketPath, path: docker.apiPrefix + '/exec/' + exec.Id + '/start',
      method: 'POST', agent: false, headers: { Connection: 'Upgrade', Upgrade: 'tcp',
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    });
    let pipe, settled = false;
    const abort = () => finish();
    const finish = result => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      clearTimeout(timeout);
      pipe?.destroy();
      request.destroy();
      if (result) resolve(result);
      else reject(proxyError());
    };
    const timeout = setTimeout(abort, Math.max(0, Math.min(6000, expiry - Date.now())));
    signal?.addEventListener('abort', abort, { once: true });
    request.once('response', res => { res.destroy(); finish(); });
    request.once('error', () => finish());
    request.once('upgrade', (res, socket, head) => {
      if (settled) return socket.destroy();
      pipe = socket;
      if (signal?.aborted || Date.now() >= expiry || res.statusCode !== 101 || res.headers.upgrade?.toLowerCase() !== 'tcp' || head.length > 1024) return finish();
      let bytes = head;
      socket.on('data', chunk => {
        if (bytes.length + chunk.length > 1024) return finish();
        bytes = Buffer.concat([bytes, chunk]);
      });
      socket.on('error', () => finish());
      socket.once('end', () => finish(bytes));
      socket.once('close', () => finish());
      socket.write(JSON.stringify(proxy) + '\n');
    });
    request.end(body);
  });
  const result = parseDockerStream(data, 512);
  if (result.truncated || result.stderr) throw proxyError();
  const status = JSON.parse(result.stdout);
  if (status.configured !== true || status.protocol !== proxy.protocol) throw proxyError();
  return { configured: true, protocol: status.protocol };
}
