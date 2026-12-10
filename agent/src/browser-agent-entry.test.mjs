import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBrowserAgent, runBrowserAgent } from './browser-agent.mjs';
import { deferred, FakeBrowserProvider } from './browser-agent-test-support.mjs';

const config = { agentId: 'browser-test', name: 'test', slots: 1, owner: 'browser-test', image: 'chromium:v1',
  stateDir: '/var/lib/rdf/browser', isolationMode: 'trusted-lab-only', shutdownTimeoutMs: 30, maxPending: 64 };
const logger = { warn() {}, error() {} };

test('entry point forwards the operator seccomp profile to the Docker runtime factory', async () => {
  let supplied;
  const agent = await createBrowserAgent({ config: { ...config, seccompProfile: '/etc/docker/browser.json' }, logger,
    request: async () => ({}), dockerRuntimeFactory: options => {
      supplied = options;
      return { async discover() { return { containers: [], networks: [] }; }, async create() {}, async waitReady() {}, async remove() {} };
    } });
  assert.equal(supplied.seccompProfile, '/etc/docker/browser.json');
  assert.equal(supplied.owner, config.agentId);
  assert.equal((await agent.stop()).exitCode, 0);
});

test('entry point passes complete operator profiles to runtime and provider without legacy image conflicts', async () => {
  let supplied;
  const profiles = [
    { id: 'chrome-stable', browserName: 'chrome', browserVersion: '130', image: 'chrome:130', slots: 8 },
    { id: 'firefox-esr', browserName: 'firefox', browserVersion: '128', image: 'firefox:128', slots: 8 },
  ];
  const agent = await createBrowserAgent({ config: { ...config, slots: 16, profiles, image: undefined }, logger,
    request: async () => ({}), dockerRuntimeFactory: options => {
      supplied = options;
      return { async discover() { return { containers: [], networks: [] }; }, async create() {}, async waitReady() {}, async remove() {} };
    } });
  assert.equal(supplied.profiles, profiles);
  assert.equal(Object.hasOwn(supplied, 'image'), false);
  assert.equal((await agent.stop()).exitCode, 0);
});

test('SIGTERM during blocked recovery returns nonzero by the shutdown bound without releasing recovery or clearing markers', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'rdf-browser-startup-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const marker = path.join(stateDir, 'unresolved-intent.json');
  const contents = JSON.stringify({ pending: 'container create', owner: config.agentId });
  await writeFile(marker, contents);
  const entered = deferred();
  const provider = new FakeBrowserProvider();
  provider.recover = async () => { entered.resolve(); await new Promise(() => {}); };
  const before = { int: process.listenerCount('SIGINT'), term: process.listenerCount('SIGTERM') };
  const result = runBrowserAgent({ config, provider, logger });
  await entered.promise;
  process.emit('SIGTERM');
  assert.equal(await result, 1);
  assert.equal(await readFile(marker, 'utf8'), contents);
  assert.equal(process.listenerCount('SIGINT'), before.int);
  assert.equal(process.listenerCount('SIGTERM'), before.term);
});

test('failed startup returns nonzero and removes signal listeners', async () => {
  const provider = new FakeBrowserProvider();
  provider.recover = async () => { throw new Error('private startup detail'); };
  const before = process.listenerCount('SIGTERM');
  assert.equal(await runBrowserAgent({ config, provider, logger }), 1);
  assert.equal(process.listenerCount('SIGTERM'), before);
});
