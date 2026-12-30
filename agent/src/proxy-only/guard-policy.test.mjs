import assert from 'node:assert/strict';
import test from 'node:test';
import { guardRules, verifyRules } from './guard-policy.mjs';
import { workerSpec } from './guard-worker.mjs';

function example(n) {
  const request = { namespace: 'net:[' + (101 + n) + ']', management: '172.16.' + n + '.3',
    proxy: '172.18.' + n + '.3', gateway: '172.18.' + n + '.2' };
  const names = ['eth' + (n % 2), 'eth' + (1 - n % 2)];
  const host = { namespace: request.namespace, forward: '0', ipv6Disabled: '1',
    interfaces: {
      lo: [{ internal: true, address: '127.0.0.1', family: 'IPv4' }],
      [names[0]]: [{ address: request.management, family: 'IPv4', internal: false }],
      [names[1]]: [{ address: request.proxy, family: 'IPv4', internal: false }],
    }, routes: 'Iface Destination Gateway Flags\neth0 000010AC 00000000 0001\neth1 000012AC 00000000 0001\n' };
  return { request, host, names };
}

test('before boot management must own eth0 even when Docker reverses network attachment order', () => {
  for (let i = 0; i < 128; i++) {
    const { request, host, names } = example(i);
    for (const order of [Object.entries(host.interfaces), Object.entries(host.interfaces).reverse()]) {
      const actual = { ...host, interfaces: Object.fromEntries(order) };
      if (names[0] !== 'eth0') {
        assert.throws(() => guardRules(request, actual, 'install'), /android_proxy_unavailable/);
      } else {
        assert.deepEqual(guardRules(request, actual, 'install'), guardRules(request, actual, 'verify'));
      }
    }
  }
});

test('for every interface order only the three proxy ports and established management replies leave the namespace', () => {
  for (let i = 0; i < 128; i++) {
    const { request, host, names } = example(i);
    const rules = guardRules(request, host);
    const chains = rules.filter(row => row.chain).map(row => row.chain);
    assert.deepEqual(chains.map(c => c.hook), ['input', 'output', 'forward']);
    assert.ok(chains.every(c => c.policy === 'drop' && c.type === 'filter' && c.prio === -190));
    const output = rules.filter(row => row.rule?.chain === 'output').map(row => row.rule.expr);
    assert.equal(output.length, 5);
    assert.deepEqual(output[0].slice(0, -1).map(r => r.match.right), ['lo', '127.0.0.1', '127.0.0.1']);
    assert.deepEqual(output[1].slice(0, -1).map(r => r.match.right), [names[0], request.management, 'reply', 'established']);
    for (const [j, [protocol, port]] of [['tcp', 3128], ['udp', 53], ['tcp', 53]].entries()) {
      const row = output[2 + j];
      assert.deepEqual(row.slice(0, -1).map(r => r.match.right), [names[1], request.proxy, request.gateway, port]);
      assert.deepEqual(row[3].match.left.payload, { protocol, field: 'dport' });
    }
    assert.ok(!rules.some(r => r.rule?.chain === 'forward'));
    const snapshot = () => ({ nftables: [{ metainfo: { json_schema_version: 1 } }, ...structuredClone(rules)] });
    verifyRules(rules, snapshot());
    const corrupt = snapshot();
    const selected = (i % rules.length) + 1;
    if (i % 3 === 0) corrupt.nftables.splice(selected, 1);
    else if (i % 3 === 1) corrupt.nftables.push({ rule: { chain: 'output', expr: [{ accept: null }] } });
    else {
      const entry = corrupt.nftables[selected];
      if (entry.rule) entry.rule.expr.shift();
      else if (entry.chain) entry.chain.policy = 'accept';
      else entry.table.family = 'ip';
    }
    assert.throws(() => verifyRules(rules, corrupt), /android_proxy_unavailable/);
  }
});

test('reject namespace confusion, forwarding, IPv6, extra devices, default routes and bad policy input', () => {
  for (const change of [
    (a, b) => { a.namespace = b.namespace = 'host'; }, (a, b) => { b.namespace = 'net:[9999]'; },
    (a, b) => { b.forward = '1'; }, (a, b) => { b.ipv6Disabled = '0'; },
    (a, b) => { b.routes += 'eth1 00000000 100001AC 0003\n'; },
    (a, b) => { b.routes = b.routes.replace('000010AC', '00000000'); },
    (a, b) => { b.routes = b.routes.replace('00000000', '00000100'); },
    (a, b) => { b.interfaces.eth2 = [{ address: '192.168.10.2', family: 'IPv4' }]; },
    (a, b) => { delete b.interfaces.eth0; }, (a, b) => { b.interfaces.lo[0].address = '127.0.0.11'; },
    (a, b) => { b.interfaces.eth1[0].family = 'IPv6'; },
    a => { a.gateway = a.management; }, a => { a.gateway = '127.0.0.11'; },
    a => { a.gateway = '169.254.169.254'; }, a => { a.gateway = '::1'; },
    a => { a.gateway = 'address"; accept'; },
  ]) {
    const { request, host } = example(3);
    change(request, host);
    assert.throws(() => guardRules(request, host), /android_proxy_unavailable/);
  }
  for (const bad of ['host', '', 'none', 'container:other', 'a'.repeat(63), 'F'.repeat(64)]) {
    assert.throws(() => workerSpec('sha256:' + '7'.repeat(64), bad, 'test'));
  }
});
