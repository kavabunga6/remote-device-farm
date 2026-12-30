// One-shot command run inside the session's network namespace. The Android
// image and the proxy gateway never receive NET_ADMIN or the Docker socket.
import { readlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { execFileSync } from 'node:child_process';
import { guardRules, verifyRules } from './guard-policy.mjs';

const read = path => readFileSync(path, 'utf8').trim();
const nft = args => execFileSync('/usr/sbin/nft', args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, maxBuffer: 32768,
});

try {
  const [mode, input] = process.argv.slice(2);
  if (mode !== 'install' && mode !== 'verify') throw new Error();
  const rules = guardRules(JSON.parse(input), {
    namespace: readlinkSync('/proc/self/ns/net'), interfaces: networkInterfaces(),
    routes: read('/proc/net/route'), forward: read('/proc/sys/net/ipv4/ip_forward'),
    ipv6Disabled: read('/proc/sys/net/ipv6/conf/all/disable_ipv6'),
  }, mode);
  if (mode === 'install') {
    // One atomic transaction. No flush, replace, host commands or retry.
    const nftables = rules.map(row => row.table ? { create: row } : { add: row });
    writeFileSync('/tmp/guard.json', JSON.stringify({ nftables }), { flag: 'wx', mode: 0o600 });
    nft(['-j', '-f', '/tmp/guard.json']);
  }
  verifyRules(rules, JSON.parse(nft(['-j', '-s', 'list', 'table', 'inet', 'rdf_session'])));
  process.stdout.write('verified');
} catch {
  process.exitCode = 1;
}
