import assert from 'node:assert/strict';
import test from 'node:test';
import { createDockerBrowserRuntime } from './browser-container.mjs';
import { mutationStore, resource, image, deferred, tick, createdContainerRecord, createdNetworkRecord, fixture as providerFixture } from './providers/browser-test-support.mjs';

const rootful = 'unix:///var/run/docker.sock';
const rootless = 'unix:///run/user/1001/docker.sock';

function fixture({ host = rootful, env = {}, inspect, command } = {}) {
  const queries = [], commands = [], store = mutationStore();
  let created;
  let createdNetwork;
  const runtime = createDockerBrowserRuntime({ owner: 'test-node', image, isolationMode: 'trusted-lab-only', store, dockerEnv: env,
    execute: async (file, args, options) => {
      assert.equal(file, 'docker');
      assert.equal(options.shell, undefined);
      if (args[0] === 'context' && args[1] === 'inspect') {
        queries.push({ args, env: options.env });
        return inspect ? inspect() : { stdout: JSON.stringify(host) };
      }
      commands.push({ args, env: options.env });
      if (command) return command(args, options);
      if (args[0] === 'container' && args[1] === 'create') created = args;
      if (args[0] === 'network' && args[1] === 'create') createdNetwork = args;
      if (args[0] === 'network' && args[1] === 'inspect' && args[2] === '--format') {
        return { stdout: JSON.stringify(createdNetworkRecord(createdNetwork)) };
      }
      if (args[0] === 'container' && args[1] === 'inspect' && args[2] === '--format') {
        return { stdout: JSON.stringify(createdContainerRecord(created)) };
      }
      return { stdout: args[1] === 'port' ? `127.0.0.1:${args[3] === '9000/tcp' ? 49153 : 49152}` : '' };
    } });
  return { runtime, store, queries, commands };
}

test('unsupported Docker contexts cannot discover, create or clean up workers', async () => {
  for (const host of ['tcp://daemon.example.invalid:2376', 'tcp://127.0.0.1:2375', 'ssh://operator@daemon.example.invalid',
    'npipe:////./pipe/docker_engine', 'http://user:secret@daemon.example.invalid', 'unix://user:secret@/var/run/docker.sock', 'unix://localhost/var/run/docker.sock',
    'unix://relative/docker.sock', 'unix:///', 'unix:///run/../var/run/docker.sock', 'unix:////var/run/docker.sock',
    'unix:///run/docker.sock?secret=x', 'unix:///run/docker.sock#fragment', 'unix:///run/%64ocker.sock',
    'unix:///run/docker.sock\n', 'unix:///run/docker.sock\r', 'unix:///run/\0docker.sock', 'unix:///run/docker.sock/',
    'unix:///run\\docker.sock', null, {}, 42]) {
    const h = fixture({ host, inspect: async () => ({ stdout: JSON.stringify(host) }) });
    for (const call of [() => h.runtime.discover(), () => h.runtime.create(resource), () => h.runtime.remove(resource)])
      await assert.rejects(call(), error => error.code === 'browser_docker_local_socket_required');
    assert.equal(h.queries.length, 1);
    assert.deepEqual(h.commands, []);
    assert.deepEqual(h.store.state.dirty, {});
  }
});

test('provider recovery never discovers or deletes resources on a remote daemon', async () => {
  const h = fixture({ host: 'ssh://operator@daemon.example.invalid' });
  const { provider } = providerFixture({ runtime: h.runtime });
  await assert.rejects(provider.recover(), error => error.code === 'browser_docker_local_socket_required');
  assert.equal(provider.recovered, false);
  assert.deepEqual(h.commands, []);
});

test('lookup failure is redacted and never leaves a daemon mutation intent', async () => {
  for (const inspect of [
    async () => { throw new Error('private daemon endpoint and context path'); },
    async () => ({ exitCode: 1, stdout: 'private daemon endpoint and context path' }),
    async () => ({ stdout: '' }), async () => ({ stdout: 'not JSON' }),
    async () => ({ stdout: `${JSON.stringify(rootful)}\nprivate extra output` }),
    async () => ({ stdout: `${JSON.stringify(rootful)}\n${JSON.stringify(rootless)}` }),
  ]) {
    const h = fixture({ inspect });
    for (const call of [() => h.runtime.create(resource), () => h.runtime.remove(resource), () => h.runtime.discover()])
      await assert.rejects(call(), error => error.code === 'browser_docker_context_unavailable' && error.message === error.code && !error.cause);
    assert.equal(h.queries.length, 1);
    assert.deepEqual(h.commands, []);
    assert.deepEqual(h.store.state.dirty, {});
  }
});

test('effective CLI context is inspected with its original precedence and then pinned to a local socket', async () => {
  // The actual CLI resolves DOCKER_CONTEXT before DOCKER_HOST, then currentContext.
  // The runtime delegates this lookup rather than reimplementing Docker's config loader.
  for (const [env, host] of [
    [{ DOCKER_CONTEXT: 'rootless', DOCKER_HOST: 'ssh://daemon.example.invalid' }, rootless],
    [{ DOCKER_HOST: rootful }, rootful],
    [{}, rootless],
  ]) {
    const h = fixture({ env: { ...env, DOCKER_TLS_VERIFY: '1', DOCKER_TLS: '1', DOCKER_CERT_PATH: '/private/docker-tls', KEEP_ME: 'kept' }, host });
    await h.runtime.discover();
    await h.runtime.create(resource);
    await h.runtime.remove(resource);
    assert.deepEqual(h.queries[0].args, ['context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}']);
    assert.equal(h.queries[0].env.DOCKER_CONTEXT, env.DOCKER_CONTEXT);
    assert.equal(h.queries[0].env.DOCKER_HOST, env.DOCKER_HOST);
    assert.equal(h.queries.length, 1);
    assert.ok(h.commands.length > 0);
    for (const command of h.commands) {
      assert.equal(command.env.DOCKER_HOST, host);
      assert.equal(command.env.KEEP_ME, 'kept');
      for (const name of ['DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']) assert.equal(Object.hasOwn(command.env, name), false);
    }
  }
  const remote = fixture({ env: { DOCKER_CONTEXT: 'remote', DOCKER_HOST: rootful }, host: 'ssh://daemon.example.invalid' });
  await assert.rejects(remote.runtime.discover(), error => error.code === 'browser_docker_local_socket_required');
  assert.deepEqual(remote.commands, []);
});

test('runtime snapshots its environment and later CLI context changes cannot redirect commands', async () => {
  const env = { DOCKER_CONTEXT: 'rootless', DOCKER_HOST: rootful, KEEP_ME: 'initial' };
  let host = rootless;
  const h = fixture({ env, inspect: async () => ({ stdout: JSON.stringify(host) }) });
  env.DOCKER_CONTEXT = 'different-before-discovery';
  env.KEEP_ME = 'changed';
  await h.runtime.discover();
  host = 'ssh://daemon.example.invalid';
  env.DOCKER_HOST = host;
  await h.runtime.create(resource);
  // Even an injected executor mutating one options object cannot affect the next command.
  h.commands[0].env.DOCKER_HOST = host;
  await h.runtime.remove(resource);
  assert.equal(h.queries.length, 1);
  assert.equal(h.queries[0].env.DOCKER_CONTEXT, 'rootless');
  for (const command of h.commands.slice(1)) {
    assert.equal(command.env.DOCKER_HOST, rootless);
    assert.equal(command.env.KEEP_ME, 'initial');
  }
});

test('daemon failures redact endpoint details while keeping uncertain mutation intents', async () => {
  for (const command of [async () => { throw new Error('private daemon endpoint and context path'); },
    async () => ({ exitCode: 1, stdout: 'private daemon endpoint and context path' })]) {
    const h = fixture({ command });
    await assert.rejects(h.runtime.create(resource), error => error.code === 'browser_docker_failed' && error.message === error.code && !error.cause);
    assert.equal(h.commands.length, 1);
    assert.equal(h.store.state.dirty[resource.slotId].pending, 'network create');
    assert.equal(h.store.state.dirty[resource.slotId].token, resource.token);
  }
});

test('concurrent discovery shares one completed local-daemon lookup before any daemon command', async () => {
  const lookup = deferred();
  const h = fixture({ inspect: () => lookup.promise });
  const first = h.runtime.discover(), second = h.runtime.discover();
  await tick();
  assert.equal(h.queries.length, 1);
  assert.deepEqual(h.commands, []);
  lookup.resolve({ stdout: JSON.stringify(rootless) });
  await Promise.all([first, second]);
  assert.equal(h.queries.length, 1);
  assert.ok(h.commands.every(command => command.env.DOCKER_HOST === rootless));
});
