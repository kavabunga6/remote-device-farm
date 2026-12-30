import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { ProxyGateway } from './gateway.mjs';
import { proxyError } from './policy.mjs';

const directory = '/run/rdf-proxy/';
const socketPath = directory + 'control.sock';

function handle(gateway, command) {
  if (command === 'status') return gateway.status();
  if (command === 'clear') return { configured: false, epoch: gateway.clear(), remoteDns: true };
  const { epoch, proxy, expiry } = JSON.parse(command);
  if (!Number.isSafeInteger(expiry) || expiry <= Date.now()) throw proxyError();
  return gateway.activate(epoch, proxy);
}

async function apply(epoch, expiry) {
  let payload = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    payload += chunk;
    if (payload.length > 4096) throw proxyError();
    if (payload.endsWith('\n')) return send(JSON.stringify({ epoch, expiry, proxy: JSON.parse(payload) }));
  }
  throw proxyError();
}

async function serve() {
  // At startup only the private bridge exists. Never listen on the external interface.
  const ips = Object.values(networkInterfaces()).flat().filter(a => !a.internal && a.family === 'IPv4');
  if (ips.length !== 1 || readFileSync('/proc/sys/net/ipv4/ip_forward', 'utf8').trim() !== '0') throw proxyError();
  const gateway = new ProxyGateway();
  await gateway.listen(ips[0].address);
  const control = net.createServer({ allowHalfOpen: true }, client => {
    let command = '';
    client.setEncoding('utf8');
    client.setTimeout(3000, () => client.destroy());
    client.on('error', () => {});
    client.on('data', chunk => {
      command += chunk;
      if (command.length > 4096) client.destroy();
    });
    client.once('end', () => {
      try { client.end(JSON.stringify(handle(gateway, command))); }
      catch { client.end('{}'); }
    });
  });
  await once(control.listen(socketPath), 'listening');
}

async function send(command) {
  // A just-created gateway may still be binding its listeners. Only retry
  // before the socket is connected. Never replay a mutation on lost replies.
  for (let i = 0; i < 50; i++) {
    const socket = net.createConnection(socketPath);
    try { await once(socket, 'connect'); }
    catch (error) {
      socket.destroy();
      if (error.code !== 'ENOENT') throw error;
      await delay(50);
      continue;
    }
    socket.setTimeout(3000, () => socket.destroy(proxyError()));
    socket.end(command);
    let response = '';
    for await (const chunk of socket) response += chunk;
    if (typeof JSON.parse(response).configured !== 'boolean') throw proxyError();
    process.stdout.write(response);
    return;
  }
  throw proxyError();
}

const command = process.argv[2];
try {
  if (command === 'serve') await serve();
  else if (command === 'apply') await apply(process.argv[3], Number(process.argv[4]));
  else await send(command);
} catch { process.exit(1); }
