import assert from 'node:assert/strict';
import test from 'node:test';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { parseRequest, ProxyGateway } from './gateway.mjs';
import { proxyCommand, proxyOptions, validateProxy } from './policy.mjs';
import { readPart, validDestination } from './tunnel.mjs';

const loopback = '127.0.0.1';
const credentials = { username: 'name', password: 'päss:word' };
const http = { protocol: 'http', host: '1.1.1.1', port: 3128 };
const socks = { protocol: 'socks5', host: '8.8.8.8', port: 1080 };
const request = 'CONNECT api.example:443 HTTP/1.1\r\nHost: api.example:443\r\n\r\n';
const packet = Buffer.from('12340100000100000000000003617069076578616d706c650000010001', 'hex');

function random(seed) {
  return limit => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % limit);
}

test('generated changes and lost activation replies cannot reopen a cleared gateway', () => {
  const rand = random(0xb017);
  for (let seq = 0; seq < 48; ++seq) {
    const gateway = new ProxyGateway();
    const stale = [];
    let token, protocol;
    for (let i = 0; i < 80; i++) {
      const op = rand(7);
      if (op < 2) {
        if (token) stale.push(token);
        token = gateway.clear();
        protocol = undefined;
      } else if (op < 4 && token) {
        const proxy = op === 2 ? http : socks;
        gateway.activate(token, { ...proxy, ...credentials });
        stale.push(token);
        token = undefined;
        protocol = proxy.protocol;
      } else if (op === 4 && token) {
        assert.throws(() => gateway.activate(token, { ...http, port: -1 }));
      } else {
        assert.throws(() => gateway.activate(stale[rand(stale.length || 1)], socks));
      }
      assert.deepEqual(gateway.status(), protocol ? { configured: true, protocol } : { configured: false });
    }
    gateway.close();
    gateway.close();
    assert.throws(() => gateway.status(), /android_proxy_unavailable/);
    assert.throws(() => gateway.clear(), /android_proxy_unavailable/);
    for (const epoch of [token, null, stale.at(-1)]) {
      assert.throws(() => gateway.activate(epoch, socks), /android_proxy_unavailable/);
    }
  }
});

test('a failed listener cannot report a working control channel or accept a delayed activation', async t => {
  const blocker = net.createServer();
  await once(blocker.listen(0, loopback), 'listening');
  t.after(() => blocker.close());
  const gateway = new ProxyGateway();
  t.after(() => gateway.close());
  const epoch = gateway.clear();
  await assert.rejects(gateway.listen(loopback, blocker.address().port, 0), { code: 'EADDRINUSE' });
  assert.throws(() => gateway.activate(epoch, http), /android_proxy_unavailable/);
  assert.throws(() => gateway.status(), /android_proxy_unavailable/);
  assert.throws(() => gateway.clear(), /android_proxy_unavailable/);
  await assert.rejects(gateway.listen(loopback, 0, 0), /android_proxy_unavailable/);
});

test('reject invalid targets, credentials, privilege and ambiguous control operations', () => {
  const invalid = ['0.0.0.0','127.0.0.1','10.0.2.2','192.168.0.1','100.64.0.0','169.254.169.254','198.19.1.2',
    '172.16.0.1','172.31.255.255','224.0.0.1','255.255.255.255','192.0.2.1','::1','localhost','01.1.1.1','host.invalid'];
  for (const host of invalid) assert.throws(() => validateProxy({ ...http, host }));
  for (const port of [0, -1, 65536, 1.5, '443', null]) assert.throws(() => validateProxy({ ...http, port }));
  for (const username of ['a:b','a\r\nb','x'.repeat(256),'я'.repeat(128)]) {
    assert.throws(() => validateProxy({ ...http, ...credentials, username }));
  }
  for (const port of [1, 65535]) {
    const p = { ...socks, port, ...credentials, username: 'x'.repeat(255) };
    assert.deepEqual(validateProxy(p), p);
    assert.deepEqual(proxyCommand({ op: 'set', proxy: p }), { op: 'set', proxy: p });
  }
  assert.throws(() => proxyOptions({ proxy: http }));
  for (const flag of ['privileged', 'quickBoot', 'snapshots', 'snapshot']) {
    assert.throws(() => proxyOptions({ proxyOnly: true, [flag]: true }));
  }
  assert.throws(() => proxyCommand({ op: 'clear', proxy: http }));
  assert.throws(() => proxyCommand({ op: 'set', proxy: http, direct: true }));
  assert.throws(() => proxyCommand({ op: 'enable' }));
  assert.equal(validDestination('169.254.169.254', 80), false);
  assert.throws(() => parseRequest(Buffer.from('GET http://a.example/ HTTP/1.0\r\nHost: b.example\r\n\r\n')));
});

async function fixture(t, onConnect) {
  const upstreams = new Set(), dials = [], errors = [];
  const server = net.createServer(socket => {
    upstreams.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => upstreams.delete(socket));
    onConnect(socket).catch(error => { errors.push(error); socket.destroy(); });
  });
  await once(server.listen(0, loopback), 'listening');
  const dial = net.Socket.prototype.connect;
  // Never send a test packet to an actual public IP, even if a dial regresses.
  t.mock.method(net.Socket.prototype, 'connect', function(options, ...args) {
    const target = Array.isArray(options) ? options[0] : options;
    if (target.host === loopback) return dial.call(this, options, ...args);
    dials.push({ host: target.host, port: target.port });
    return dial.call(this, { host: loopback, port: server.address().port });
  });
  const gateway = new ProxyGateway();
  const port = await gateway.listen(loopback, 0, 0);
  const clients = new Set();
  t.after(() => {
    gateway.close();
    for (const socket of [...clients, ...upstreams]) socket.destroy();
    server.close();
    assert.deepEqual(errors, []);
  });
  function client(targetPort = port) {
    const socket = net.createConnection({ host: loopback, port: targetPort });
    socket.on('error', () => {});
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    return socket;
  }
  return { gateway, dials, client };
}

function closed(socket) {
  return new Promise(resolve => socket.once('close', resolve));
}

async function socksHandshake(socket, proxy, port, payload = '', status = 0) {
  const method = proxy.username ? 2 : 0;
  assert.deepEqual(await readPart(socket, 3), Buffer.from([5, 1, method]));
  socket.write(Buffer.from([5, method]));
  if (method) {
    const expected = Buffer.concat([Buffer.from([1, 4]), Buffer.from(credentials.username),
      Buffer.from([Buffer.byteLength(credentials.password)]), Buffer.from(credentials.password)]);
    assert.deepEqual(await readPart(socket, expected.length), expected);
    socket.write(Buffer.from([1, 0]));
  }
  const expected = Buffer.concat([Buffer.from([5, 1, 0, 3, 11]), Buffer.from('api.example'), Buffer.from([port >> 8, port & 255])]);
  assert.deepEqual(await readPart(socket, expected.length), expected);
  socket.write(Buffer.concat([Buffer.from([5, status, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from(payload)]));
}

async function handshake(socket, proxy, port = 443, denied = false) {
  const payload = port === 443 && !denied ? 'ready' : '';
  if (proxy.protocol === 'socks5') return socksHandshake(socket, proxy, port, payload, denied ? 4 : 0);
  const token = Buffer.from(credentials.username + ':' + credentials.password).toString('base64');
  const auth = proxy.username ? 'Proxy-Authorization: Basic ' + token + '\r\n' : '';
  assert.equal((await readPart(socket)).toString(), request.replaceAll(':443', ':' + port).slice(0, -2) + auth + '\r\n');
  if (denied) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  socket.write('HTTP/1.1 200 OK\r\n');
  await setImmediate();
  socket.write('\r\n' + payload);
}

test('real loopback relays switch between HTTP and SOCKS5 with and without auth, closing existing flows',
  { timeout: 8000 }, async t => {
    let current;
    const { gateway, dials, client } = await fixture(t, async socket => {
      await handshake(socket, current);
      socket.pipe(socket);
    });
    const expected = [];
    for (const proxy of [http, { ...socks, ...credentials }, socks, { ...http, ...credentials }]) {
      const blocked = client();
      const revoked = closed(blocked);
      blocked.write(request);
      await revoked;
      assert.deepEqual(dials, expected);
      current = proxy;
      gateway.activate(gateway.clear(), proxy);
      const socket = client();
      socket.write(request + 'hello');
      assert.match((await readPart(socket)).toString(), /^HTTP\/1\.1 200 /);
      assert.equal((await readPart(socket, 10)).toString(), 'readyhello');
      expected.push({ host: proxy.host, port: proxy.port });
      assert.deepEqual(dials, expected);
      const disconnected = closed(socket);
      gateway.clear();
      await disconnected;
    }
  });

test('an unfinished handshake, denied credentials and invalid requests never cause a direct retry',
  { timeout: 5000 }, async t => {
    const pending = Promise.withResolvers();
    const { gateway, dials, client } = await fixture(t, async socket => {
      if (dials.length === 1) {
        await readPart(socket);
        pending.resolve();
      } else {
        assert.deepEqual(await readPart(socket, 3), Buffer.from([5, 1, 2]));
        socket.end(Buffer.from([5, 0])); // no downgrade to anonymous login
      }
    });
    gateway.activate(gateway.clear(), http);
    const socket = client();
    const done = closed(socket);
    socket.write(request);
    await pending.promise;
    gateway.activate(gateway.clear(), { ...socks, ...credentials });
    await done;
    for (const msg of [request, 'CONNECT 127.0.0.1:8000 HTTP/1.1\r\n\r\n', 'X'.repeat(16500)]) {
      const s = client();
      const stopped = closed(s);
      s.write(msg);
      await stopped;
    }
    assert.deepEqual(dials, [http, socks].map(({ host, port }) => ({ host, port })));
  });

test('plain HTTP goes through CONNECT without forwarding proxy headers to the final service',
  { timeout: 5000 }, async t => {
    const { gateway, client } = await fixture(t, async upstream => {
      assert.match((await readPart(upstream)).toString(), /^CONNECT api.example:80 /);
      upstream.write('HTTP/1.0 200 OK\r\n\r\n');
      assert.equal((await readPart(upstream)).toString(), 'GET /a?q=1 HTTP/1.1\r\nHost: api.example\r\nConnection: close\r\n\r\n');
      upstream.write('HTTP/1.1 204 No Content\r\n\r\n');
    });
    gateway.activate(gateway.clear(), http);
    const s = client();
    s.write('GET http://api.example/a?q=1 HTTP/1.1\r\nHost: api.example\r\nProxy-Authorization: Basic dummy\r\n\r\n');
    assert.match((await readPart(s)).toString(), /204 No Content/);
  });

function forbidExternalDns(t) {
  const attempts = [];
  for (const api of [dns, dns.promises]) {
    for (const method of ['lookup', 'resolve', 'resolve4', 'resolve6']) {
      const original = api[method];
      t.mock.method(api, method, function(host, ...args) {
        // Node's datagram sockets can call lookup even for a literal loopback IP.
        if (method === 'lookup' && host === loopback) return original.call(this, host, ...args);
        attempts.push(method);
        throw new Error('Unexpected system DNS request');
      });
    }
  }
  const send = dgram.Socket.prototype.send;
  t.mock.method(dgram.Socket.prototype, 'send', function(...args) {
    if (args[2] === loopback) return send.apply(this, args);
    attempts.push('udp');
    throw new Error('Unexpected UDP destination');
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.deepEqual(attempts, []);
  });
}

async function dnsFixture(t, onConnect) {
  forbidExternalDns(t);
  // Both DNS listeners bind port zero. Read the actual ephemeral ports without
  // reserving fixed ports or changing the production gateway interface.
  const servers = t.mock.method(net, 'createServer');
  const datagrams = t.mock.method(dgram, 'createSocket');
  const result = await fixture(t, onConnect);
  const tcpPort = servers.mock.calls.at(-1).result.address().port;
  const udpPort = datagrams.mock.calls.at(-1).result.address().port;
  const udp = dgram.createSocket('udp4');
  await once(udp.bind(0, loopback), 'listening');
  t.after(() => udp.close());
  async function query(transport) {
    let response;
    if (transport === 'tcp') {
      const socket = result.client(tcpPort);
      socket.write(Buffer.concat([Buffer.from([0, packet.length]), packet]));
      const size = (await readPart(socket, 2)).readUInt16BE();
      response = await readPart(socket, size);
    } else {
      const received = once(udp, 'message');
      udp.send(packet, udpPort, loopback);
      [response] = await received;
    }
    assert.equal(response.readUInt16BE(), packet.readUInt16BE());
    assert.equal(response.readUInt16BE(6), 1);
    const alias = response.subarray(-4).join('.');
    assert.match(alias, /^198\.(18|19)\./);
    return alias;
  }
  return { ...result, query, tcpPort };
}

test('HTTP and SOCKS5 resolve UDP and TCP DNS names on CONNECT and revoke old addresses on proxy changes',
  { timeout: 8000 }, async t => {
    let current, port;
    const { gateway, client, dials, query } = await dnsFixture(t, async upstream => {
      await handshake(upstream, current, port);
      if (port === 443) return;
      assert.equal((await readPart(upstream)).toString(), 'GET /a HTTP/1.1\r\nHost: api.example\r\nConnection: close\r\n\r\n');
      upstream.end('HTTP/1.1 204 No Content\r\n\r\n');
    });
    const expected = [];
    async function blocked(message) {
      const socket = client();
      const done = closed(socket);
      socket.write(message);
      await done;
      assert.deepEqual(dials, expected);
    }
    const connect = ip => request.replaceAll('api.example', ip);
    const plain = (ip, host = 'api.example') => 'GET http://' + ip + '/a HTTP/1.1\r\nHost: ' + host + '\r\n\r\n';
    const stale = new Set();
    for (const proxy of [http, socks, { ...http, ...credentials, port: 3129 }, { ...socks, ...credentials, port: 1081 }]) {
      current = proxy;
      gateway.activate(gateway.clear(), proxy);
      const alias = await query('udp');
      assert.equal(await query('tcp'), alias);
      assert.deepEqual(dials, expected);
      assert.ok(!stale.has(alias));
      for (const old of stale) {
        await blocked(connect(old));
        await blocked(plain(old));
      }
      await blocked(plain(alias, 'wrong.example'));
      await blocked(plain(alias, 'api.example:8080'));
      port = 443;
      const tunnel = client();
      tunnel.write(connect(alias));
      assert.match((await readPart(tunnel)).toString(), /^HTTP\/1\.1 200 /);
      assert.equal((await readPart(tunnel, 5)).toString(), 'ready');
      expected.push({ host: proxy.host, port: proxy.port });
      assert.deepEqual(dials, expected);
      port = 80;
      const socket = client();
      socket.write(plain(alias));
      assert.match((await readPart(socket)).toString(), /204 No Content/);
      expected.push({ host: proxy.host, port: proxy.port });
      assert.deepEqual(dials, expected);
      const stopped = closed(tunnel);
      gateway.clear();
      await stopped;
      await blocked(connect(alias));
      stale.add(alias);
    }
    gateway.activate(gateway.clear(), http);
    for (const old of stale) {
      await blocked(connect(old));
      await blocked(plain(old));
    }
  });

test('HTTP 403 and SOCKS5 host unreachable close the request without local DNS or a fallback dial',
  { timeout: 5000 }, async t => {
    let current;
    const { gateway, client, dials, query } = await dnsFixture(t, socket => handshake(socket, current, 443, true));
    const expected = [];
    for (const proxy of [http, socks]) {
      current = proxy;
      gateway.activate(gateway.clear(), proxy);
      const ip = await query('udp');
      assert.deepEqual(dials, expected);
      const socket = client();
      const stopped = closed(socket);
      socket.write(request.replaceAll('api.example', ip));
      await stopped;
      assert.equal(socket.bytesRead, 0);
      expected.push({ host: proxy.host, port: proxy.port });
      assert.deepEqual(dials, expected);
    }
  });

test('a malformed or oversized TCP DNS message cannot reach an upstream', { timeout: 5000 }, async t => {
  const { gateway, client, dials, tcpPort } = await dnsFixture(t, async () => assert.fail('Unexpected dial'));
  const reply = Buffer.from(packet);
  reply[2] |= 128;
  for (const proxy of [http, socks]) {
    gateway.activate(gateway.clear(), proxy);
    for (const frame of [Buffer.of(0x10, 1), Buffer.concat([Buffer.of(0, reply.length), reply])]) {
      const socket = client(tcpPort);
      const stopped = closed(socket);
      socket.write(frame);
      await stopped;
      assert.equal(socket.bytesRead, 0);
      assert.deepEqual(dials, []);
    }
  }
});
