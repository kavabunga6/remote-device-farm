import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBrowserAgentConfig } from './browser-agent-config.mjs';
import { agentIdentity } from './connection-config.mjs';

const env = () => ({ AGENT_SERVER_URL: 'https://broker.example', AGENT_TOKEN: 'a'.repeat(40),
  AGENT_BROWSER_ISOLATION: 'trusted-lab-only', AGENT_BROWSER_IMAGE: 'registry.example:5000/lab/chromium:v1',
  AGENT_STATE_DIR: '/var/lib/rdf/browser', AGENT_BROWSER_SANDBOX_VERIFIED: '1' });
const load = value => loadBrowserAgentConfig(value, { platform: 'linux' });

test('operator broker certificate pin requires a normalized absolute file and WSS', () => {
  assert.equal(load({ ...env(), AGENT_BROWSER_TLS_PIN_FILE: '/run/rdf-ca.pem' }).tlsPinFile, '/run/rdf-ca.pem');
  assert.equal(load(env()).tlsPinFile, undefined);
  for (const pin of ['', '/', 'relative.pem', '/run/../pin.pem', '/run/pin\\file', '/run/pin\nfile']) {
    assert.throws(() => load({ ...env(), AGENT_BROWSER_TLS_PIN_FILE: pin }), /browser_config_tls_pin_file/);
  }
  assert.throws(() => load({ ...env(), AGENT_SERVER_URL: 'http://localhost:8080',
    AGENT_BROWSER_ALLOW_INSECURE_LOCALHOST: '1', AGENT_BROWSER_TLS_PIN_FILE: '/run/pin.pem' }), /browser_config_tls_pin_file/);
});

test('browser config uses shared identity and broker URL without loading Android config', () => {
  const input = env();
  const config = load(input);
  assert.equal(config.agentId, agentIdentity(input));
  assert.equal(config.owner, config.agentId);
  assert.equal(config.brokerUrl, 'wss://broker.example/agent/connect');
  assert.equal(config.slots, 1);
  assert.deepEqual(config.profiles, [{ id: 'chromium', browserName: 'chromium', image: input.AGENT_BROWSER_IMAGE, slots: 1 }]);
  assert.ok(Object.isFrozen(config));
  assert.equal(load({ ...input, AGENT_ID: 'stable_browser-1', AGENT_BROWSER_SLOTS: '16' }).slots, 16);
  assert.equal(load({ ...input, AGENT_BROWSER_IMAGE: `lab/chromium@sha256:${'a'.repeat(64)}` }).slots, 1);
});

test('operator profile config is exclusive with either legacy setting and keeps total capacity', () => {
  const input = env();
  delete input.AGENT_BROWSER_IMAGE;
  const profiles = [{ id: 'ff-128', browserName: 'firefox', browserVersion: '128.0', image: 'lab/firefox:128', slots: 3 },
    { id: 'edge-130', browserName: 'edge', image: 'lab/edge:130', slots: 2 }];
  input.AGENT_BROWSER_PROFILES = JSON.stringify(profiles);
  const config = load(input);
  assert.deepEqual(config.profiles, profiles);
  assert.equal(config.slots, 5);
  assert.equal(config.image, undefined);
  assert.ok(Object.isFrozen(config.profiles));
  for (const legacy of [{ AGENT_BROWSER_IMAGE: 'lab/chromium:v1' }, { AGENT_BROWSER_SLOTS: '1' }])
    assert.throws(() => load({ ...input, ...legacy }), /profiles_legacy_conflict/);
  for (const raw of ['', '[]', 'null', '{}', 'broken']) assert.throws(() => load({ ...input, AGENT_BROWSER_PROFILES: raw }), /browser_config_/);
});

test('browser config fails closed on platform, token, identity, slots, image, state and sandbox', () => {
  assert.throws(() => loadBrowserAgentConfig(env(), { platform: 'win32' }), /linux_required/);
  const cases = [
    ['AGENT_BROWSER_ISOLATION', undefined], ['AGENT_BROWSER_ISOLATION', 'hostile-tenants'],
    ['AGENT_TOKEN', 'short'], ['AGENT_TOKEN', `a${' '.repeat(40)}`], ['AGENT_TOKEN', `${'a'.repeat(40)}\n`],
    ['AGENT_TOKEN', 'a'.repeat(4097)], ['AGENT_ID', '../other'], ['AGENT_ID', 'a'.repeat(65)],
    ['AGENT_BROWSER_SLOTS', '0'], ['AGENT_BROWSER_SLOTS', '17'], ['AGENT_BROWSER_SLOTS', '1.5'],
    ['AGENT_BROWSER_IMAGE', undefined], ['AGENT_BROWSER_IMAGE', 'chromium'],
    ['AGENT_BROWSER_IMAGE', 'host:5000/chromium'], ['AGENT_BROWSER_IMAGE', 'chromium:latest'],
    ['AGENT_BROWSER_IMAGE', 'chromium:v1 --privileged'], ['AGENT_BROWSER_IMAGE', 'chromium@sha256:abc'],
    ['AGENT_STATE_DIR', undefined], ['AGENT_STATE_DIR', './state'], ['AGENT_STATE_DIR', '/'],
    ['AGENT_STATE_DIR', '/state/../other'], ['AGENT_STATE_DIR', '/state\n'],
    ['AGENT_BROWSER_SANDBOX_VERIFIED', undefined], ['AGENT_BROWSER_SANDBOX_VERIFIED', 'true'],
    ['AGENT_BROWSER_SECCOMP_PROFILE', './browser.json'], ['AGENT_BROWSER_SECCOMP_PROFILE', '/etc/../browser.json'],
    ['AGENT_BROWSER_SECCOMP_PROFILE', '/etc/browser.json\n'], ['AGENT_BROWSER_SECCOMP_PROFILE', '/'],
    ['AGENT_BROWSER_SECCOMP_PROFILE', ''], ['AGENT_BROWSER_SECCOMP_PROFILE', 'C:\\browser.json'],
    ['NODE_TLS_REJECT_UNAUTHORIZED', '0'],
  ];
  for (const [key, value] of cases) assert.throws(() => load({ ...env(), [key]: value }), /browser_config_/, `${key}=${value}`);
});

test('browser config accepts a normalized absolute seccomp path without claiming to verify it', () => {
  assert.equal(load({ ...env(), AGENT_BROWSER_SECCOMP_PROFILE: '/etc/docker/browser.json' }).seccompProfile, '/etc/docker/browser.json');
  assert.equal(load(env()).seccompProfile, undefined);
  assert.throws(() => load({ ...env(), AGENT_BROWSER_SECCOMP_PROFILE: '/etc/docker/browser.json',
    AGENT_BROWSER_SANDBOX_VERIFIED: '0' }), /sandbox_verification_required/);
});

test('browser names honor the broker 120-character boundary', () => {
  assert.equal(load({ ...env(), AGENT_NAME: 'x'.repeat(120) }).name.length, 120);
  for (const length of [121, 200]) assert.throws(() => load({ ...env(), AGENT_NAME: 'x'.repeat(length) }), /config_name/);
});

test('browser config enforces exact broker endpoint and explicit insecure opt-ins', () => {
  for (const url of ['http://x', 'wss://user:pass@x/agent/connect', 'wss://x/other',
    'wss://x/agent/connect?token=secret', 'wss://x/agent/connect#fragment', 'ws://127.0.0.1/agent/connect']) {
    assert.throws(() => load({ ...env(), AGENT_SERVER_URL: undefined, AGENT_BROKER_URL: url }), /browser_config_/);
  }
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.match(load({ ...env(), AGENT_SERVER_URL: `http://${host}`, AGENT_BROWSER_ALLOW_INSECURE_LOCALHOST: '1' }).brokerUrl, /^ws:/);
  }
  assert.throws(() => load({ ...env(), AGENT_SERVER_URL: 'http://localhost.evil', AGENT_BROWSER_ALLOW_INSECURE_LOCALHOST: '1' }), /insecure_ws/);
  assert.match(load({ ...env(), AGENT_SERVER_URL: 'http://lab.example', AGENT_BROWSER_ALLOW_INSECURE_LAB_WS: '1' }).brokerUrl, /^ws:/);
  assert.throws(() => load({ ...env(), AGENT_BROKER_URL: 'wss://other/agent/connect' }));
});
