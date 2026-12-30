import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRequest } from './gateway.mjs';
import { resolveDns } from './resolver.mjs';
import { ProxyNames } from './proxy-names.mjs';
import { validDestination } from './tunnel.mjs';

function query(name, type = 1, opt = false) {
  const wire = [0x12, 0x34, 1, 0x20, 0, 1, 0, 0, 0, 0, 0, Number(opt)];
  for (const label of name.split('.')) wire.push(label.length, ...Buffer.from(label));
  wire.push(0, type >> 8, type & 255, 0, 1);
  if (opt) wire.push(0, 0, 41, 4, 208, 0, 0, 128, 0, 0, 6, 0, 12, 0, 2, 0, 0);
  return Buffer.from(wire);
}

function proxyFlow(protocol) {
  return { signal: new AbortController().signal, proxy: { protocol }, names: new ProxyNames() };
}

for (const protocol of ['http', 'socks5']) {
  test(protocol + ': one local IPv4 answer preserves the question, strips EDNS data and never claims DNSSEC validation', () => {
    const flow = proxyFlow(protocol);
    const maxName = [63, 63, 63, 61].map(n => 'a'.repeat(n)).join('.');
    for (const name of ['A.b', 'WwW.Example', 'xn--e1afmkfd.example', maxName]) {
      for (const opt of [false, true]) {
        const packet = query(name, 1, opt);
        const answer = resolveDns(flow, packet);
        const end = packet.length - (opt ? 17 : 0);
        assert.equal(answer.readUInt32BE(), 0x12348180);
        assert.equal(answer.readUInt16BE(6), 1);
        assert.deepEqual(answer.subarray(12, end), packet.subarray(12, end));
        assert.equal(answer.subarray(end, end + 12).toString('hex'), 'c00c000100010000000f0004');
        const ip = answer.subarray(end + 12, end + 16).join('.');
        assert.equal(validDestination(ip, 443), false);
        assert.equal(flow.names.lookup(ip), name.toLowerCase());
        assert.equal(answer.readUInt16BE(10), +opt);
        assert.equal(answer.length, end + 16 + (opt ? 11 : 0));
        if (opt) assert.equal(answer.subarray(-11).toString('hex'), '0000291000000080000000');
      }
    }
    for (const type of [2, 5, 12, 15, 16, 28, 33, 64, 65, 255, 65535]) {
      const packet = query('api.example', type);
      const answer = resolveDns(flow, packet);
      assert.equal(answer.length, packet.length);
      assert.equal(answer.readUInt32BE(), 0x12348180);
      assert.equal(answer.readUInt16BE(6), 0);
    }
  });

  test(protocol + ': malformed, compressed or revoked queries never consult another resolver', () => {
    const flow = proxyFlow(protocol);
    const source = query('a.b', 1, true);
    const bad = [query('a'.repeat(64) + '.b'), query('a'.repeat(63) + ('.' + 'b'.repeat(63)).repeat(3)),
      query('a!.b'), Buffer.concat([source, Buffer.of(0)]), Buffer.alloc(4097)];
    for (let i = 0; i < source.length; i++) bad.push(source.subarray(0, i));
    for (const [pos, value] of [[2,128], [5,2], [7,1], [9,1], [11,2], [12,192], [13,46], [15,225], [20,2],
      [21,1], [23,1], [27,1], [31,5]]) {
      const packet = Buffer.from(source);
      packet[pos] = value;
      bad.push(packet);
    }
    for (const packet of bad) assert.throws(() => resolveDns(flow, packet), /android_proxy_unavailable/);
    assert.throws(() => resolveDns({ ...flow, signal: AbortSignal.abort() }, source), /android_proxy_unavailable/);
    assert.throws(() => resolveDns({ ...flow, proxy: { protocol: 'invalid' } }, source), /android_proxy_unavailable/);
  });

  test(protocol + ': generated lookups, renewals, expiry and resets never bind a cached IP to another name', t => {
    let now = 0, seed = 0x33b8;
    t.mock.method(performance, 'now', () => now);
    const rand = limit => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % limit);
    const flow = proxyFlow(protocol), seen = new Set(), active = new Map();
    for (let i = 0; i < 1600; i++) {
      const op = rand(19);
      if (op === 0) {
        flow.names.clear();
        for (const { ip } of active.values()) assert.equal(flow.names.lookup(ip), undefined);
        active.clear();
      } else if (op < 5) {
        now += [1, 15_000, 299_999, 300_000][op - 1];
      } else {
        const name = 'host' + rand(12) + '.example';
        const reply = resolveDns(flow, query(rand(2) ? name.toUpperCase() : name));
        const ip = reply.subarray(-4).join('.');
        if (active.has(name)) assert.equal(active.get(name).ip, ip);
        else assert.ok(!seen.has(ip));
        seen.add(ip);
        active.set(name, { ip, until: now + 300_000 });
      }
      for (const [name, { ip, until }] of active) {
        const { host, port } = parseRequest(Buffer.from('CONNECT ' + ip + ':443 HTTP/1.1\r\n\r\n'), flow.names);
        if (now >= until) {
          assert.equal(validDestination(host, port), false);
          active.delete(name);
        } else {
          assert.equal(host, name);
          assert.equal(port, 443);
        }
      }
    }
  });
}

test('capacity pressure returns SERVFAIL without evicting a live name or recycling a stale address', () => {
  const flow = proxyFlow('http');
  const first = flow.names.address('first.example');
  for (let i = 1; i < 8192; i++) assert.ok(flow.names.address(i + '.example'));
  const refused = resolveDns(flow, query('excess.example'));
  assert.equal(refused[3] & 15, 2);
  assert.equal(refused.readUInt16BE(6), 0);
  assert.equal(flow.names.lookup(first), 'first.example');
  assert.equal(flow.names.address('first.example'), first);
  flow.names.clear();
  const fresh = flow.names.address('excess.example');
  assert.ok(fresh);
  assert.notEqual(fresh, first);
  assert.equal(flow.names.lookup(first), undefined);
});

test('exhausting the full address space across resets never wraps or reassigns an address', () => {
  const names = new ProxyNames(), issued = new Set();
  for (let i = 0; i < 2 * 256 * 254; i++) {
    if (i % 4096 === 0) names.clear();
    const ip = names.address(i + '.example');
    assert.ok(ip && !issued.has(ip));
    assert.equal(validDestination(ip, 443), false);
    issued.add(ip);
  }
  names.clear();
  assert.equal(names.address('one-more.example'), undefined);
});
