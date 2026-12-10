import assert from 'node:assert/strict';
import { BrowserProvider, createDockerBrowserRuntime } from './browser.mjs';

export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
export const code = expected => error => error.code === expected;
export const tick = () => new Promise(resolve => setImmediate(resolve));

export function fixture(options = {}) {
  const containers = new Map(), networks = new Map(), calls = [];
  const runtime = {
    async discover() { return { containers: [...containers.values()], networks: [...networks.values()] }; },
    async create(entry) {
      calls.push(['create', entry.token]);
      networks.set(entry.token, { token: entry.token, slotId: entry.slotId });
      containers.set(entry.token, { token: entry.token, slotId: entry.slotId, running: true });
      return { endpoint: 'http://127.0.0.1:49152' };
    },
    async waitReady() {},
    async remove(entry) {
      calls.push(['remove', entry.token]);
      containers.delete(entry.token);
      networks.delete(entry.token);
    },
    ...options.runtime,
  };
  const request = options.request ?? (async () => ({ value: null }));
  const provider = new BrowserProvider({ slots: options.slots ?? (options.profiles ? undefined : 2),
    profiles: options.profiles, runtime, request, readyTimeoutMs: options.readyTimeoutMs ?? 1000 });
  return { provider, runtime, containers, networks, calls };
}

export const resource = { token: '12345678-1234-4123-8123-123456789abc', slotId: 'chromium-1' };
export const image = 'rdf-browser-worker:operator-audited';
export function mutationStore(disk = { state: { dirty: {}, clean: {}, quarantined: {} } }) {
  return {
    ready: false,
    async load() { this.state = structuredClone(disk.state); this.ready = true; },
    async save() { disk.state = structuredClone(this.state); },
  };
}
export const localDockerExecute = execute => async (file, args, options) => args[0] === 'context' && args[1] === 'inspect'
  ? { stdout: JSON.stringify('unix:///var/run/docker.sock') } : execute(file, args, options);
export function createdContainerRecord(command) {
  const labels = Object.fromEntries(command.flatMap((value, index) => value === '--label' ? [command[index + 1].split('=')] : []));
  return { Id: 'a'.repeat(64), Name: `/${command[command.indexOf('--name') + 1]}`,
    Config: { Image: command.at(-1), Labels: labels }, HostConfig: { Ulimits: [{ Name: 'core', Soft: 0, Hard: 0 }] },
    State: { Running: false } };
}
export function createdNetworkRecord(command) {
  const values = flag => Object.fromEntries(command.flatMap((value, index) => value === flag ? [command[index + 1].split('=')] : []));
  return { Id: 'b'.repeat(64), Name: command.at(-1), Driver: 'bridge', Scope: 'local', Internal: false,
    Labels: values('--label'), Options: values('--opt') };
}
export function dockerFixture(options = {}) {
  const calls = [];
  const created = new Map();
  const networks = new Map();
  const records = options.records ?? { containers: [], networks: [] };
  const store = options.store ?? mutationStore();
  const execute = localDockerExecute(async (file, args, execOptions) => {
    assert.equal(file, 'docker');
    assert.equal(execOptions.timeout, 30_000);
    assert.equal(execOptions.maxBuffer, 2 * 1024 * 1024);
    assert.equal(execOptions.shell, undefined);
    calls.push(args);
    if (args[0] === 'container' && args[1] === 'create') created.set(args[args.indexOf('--name') + 1], args);
    if (args[0] === 'network' && args[1] === 'create') networks.set(args.at(-1), args);
    if (options.execute) {
      const result = await options.execute(args, execOptions);
      if (result !== undefined) return result;
    }
    let stdout = '';
    if (args[0] === 'network' && args[1] === 'inspect' && args[2] === '--format') {
      const command = networks.get(args.at(-1));
      assert.ok(command, 'only a freshly created network may be inspected for admission');
      const record = createdNetworkRecord(command);
      return { stdout: JSON.stringify(options.createdNetworkRecord ? options.createdNetworkRecord(record) : record) };
    }
    if (args[0] === 'container' && args[1] === 'inspect' && args[2] === '--format') {
      const name = args.at(-1), command = created.get(name);
      assert.ok(command, 'only a freshly created container may be inspected for readiness');
      const record = createdContainerRecord(command);
      if (Object.hasOwn(options, 'coreLimits')) record.HostConfig.Ulimits = options.coreLimits;
      return { stdout: JSON.stringify(options.createdRecord ? options.createdRecord(record) : record) };
    }
    if (args[0] === 'ps') stdout = records.containers.map(item => item.Id).join('\n');
    if (args[0] === 'network' && args[1] === 'ls') stdout = records.networks.map(item => item.Id).join('\n');
    if (args[1] === 'inspect') stdout = JSON.stringify(args[0] === 'container' ? records.containers : records.networks);
    if (args[1] === 'port') stdout = args[3] === '9000/tcp' ? options.mediaPort ?? '127.0.0.1:49153\n' : options.port ?? '127.0.0.1:49152\n';
    if (args[1] === 'rm') records[args[0] === 'container' ? 'containers' : 'networks'] = [];
    return { stdout };
  });
  const runtime = createDockerBrowserRuntime({ owner: options.owner ?? 'test-node', ...(options.profiles ? { profiles: options.profiles } : { image }),
    isolationMode: 'trusted-lab-only', execute, fetchImpl: options.fetchImpl, store, seccompProfile: options.seccompProfile });
  return { runtime, calls, records, store };
}
