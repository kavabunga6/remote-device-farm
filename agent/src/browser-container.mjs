import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import path from 'node:path';
import { QuarantineStore } from './providers/quarantine-store.mjs';
import { normalizeBrowserProfiles, browserProfileSlots } from './browser-profiles.mjs';
import { browserContainerHttp, loopbackEndpoint } from './browser-container-http.mjs';
import { createLocalDockerBinding } from './browser-docker-binding.mjs';

const OWNER = 'remote-device-farm.browser.owner';
const TOKEN = 'remote-device-farm.browser.token';
const SLOT = 'remote-device-farm.browser.slot';
const tokenPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const slotPattern = /^(?=.{1,43}$)[a-z0-9]+(?:-[a-z0-9]+)*-([1-9]|1[0-6])$/;
const failure = code => Object.assign(new Error(code), { code });
const items = snapshot => [...snapshot.containers, ...snapshot.networks, ...(snapshot.intents ?? [])];

/** Operator-only trusted-lab runtime. One agent exclusively owns owner/store on this daemon.
 * Host firewall policy must isolate worker egress from host/other bridges/LAN on IPv4 AND IPv6;
 * ICC=false alone is insufficient. Agent and Docker must share the loopback namespace.
 * Audited pinned workers run uid 1200/gid 1201 with browser sandbox enabled and disposable home.
 * Never accept image/runtime options from sessions. Keep durable unresolved intents until operator
 * repair establishes daemon work has settled and owned resources are removed; do not delete state.
 */
export function createDockerBrowserRuntime({ owner, profiles, image, isolationMode, stateDir, store, seccompProfile,
  execute = promisify(execFile), fetchImpl, dockerEnv = process.env } = {}) {
  if (isolationMode !== 'trusted-lab-only') throw failure('browser_trusted_lab_opt_in_required');
  if (typeof owner !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(owner)) throw failure('browser_invalid_owner');
  let configured;
  try { configured = normalizeBrowserProfiles(profiles, profiles === undefined ? { image, slots: 16 } : { image }); }
  catch (error) {
    if (profiles === undefined) throw failure('browser_operator_image_required');
    throw error;
  }
  // This private map is never exposed; create uses only its frozen operator DTOs.
  const slots = new Map(browserProfileSlots(configured).map(slot => [slot.id, slot]));
  const verifiedDevtoolsImages = new Set();
  const http = browserContainerHttp(fetchImpl);
  if (seccompProfile !== undefined && (typeof seccompProfile !== 'string' || !path.posix.isAbsolute(seccompProfile) ||
      seccompProfile === '/' || path.posix.normalize(seccompProfile) !== seccompProfile || /[\x00-\x1f\x7f\\]/.test(seccompProfile))) throw failure('browser_invalid_seccomp_profile');
  if (store === undefined) {
    if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir) || stateDir.includes('\0')) throw failure('browser_durable_store_required');
    store = new QuarantineStore(stateDir, `browser-${owner}-mutations.json`);
  } else if (stateDir !== undefined || !store || typeof store.load !== 'function' || typeof store.save !== 'function') {
    throw failure('browser_durable_store_required');
  }
  const daemon = createLocalDockerBinding(execute, dockerEnv);
  let loading;
  const busy = new Set();
  async function persist() {
    if (!store.ready) throw failure('browser_store_unavailable');
    try { await store.save(); } catch (error) { store.ready = false; throw error; }
  }
  async function loadStore() {
    loading ??= (async () => {
      await store.load();
      const state = store.state;
      const object = value => value && typeof value === 'object' && !Array.isArray(value);
      if (!object(state) || !object(state.dirty) || !object(state.clean) || !object(state.quarantined) ||
          Object.keys(state.clean).length || Object.keys(state.quarantined).length || Object.keys(state.dirty).length > 16) throw failure('browser_invalid_store_state');
      for (const [slotId, record] of Object.entries(state.dirty)) {
        checkResource({ slotId, token: record?.token });
        if (!object(record) || (record.pending !== null && !['network create', 'container create', 'container start', 'container rm', 'network rm'].includes(record.pending))) throw failure('browser_invalid_store_state');
      }
      if (state.owner !== owner) {
        if (state.owner !== undefined || Object.keys(state.dirty).length) throw failure('browser_store_owner_mismatch');
        state.owner = owner;
        await persist();
      }
    })();
    await loading;
    if (!store.ready) throw failure('browser_store_unavailable');
  }
  async function exclusive(resource, run) {
    checkResource(resource);
    if (busy.has(resource.slotId)) throw failure('browser_resource_pending');
    busy.add(resource.slotId);
    try { await loadStore(); await daemon.ready(); return await run(); } finally { busy.delete(resource.slotId); }
  }
  async function docker(args) {
    return daemon.execute(args);
  }
  async function mutate(args, resource) {
    const record = store.state.dirty[resource.slotId];
    if (record?.token !== resource.token) throw failure('browser_resource_mismatch');
    // Preserve older uncertain intent even if cleanup of currently visible resources succeeds.
    const previous = record.pending;
    record.pending ??= args.slice(0, 2).join(' ');
    await persist();
    const result = await docker(args);
    record.pending = previous;
    await persist();
    return result;
  }
  const labels = resource => ['--label', `${OWNER}=${owner}`, '--label', `${TOKEN}=${resource.token}`, '--label', `${SLOT}=${resource.slotId}`];
  // Dedicated 15-byte interface namespace for the browser-specific host policy.
  // Android rdfe/rdfm firewall exceptions must never apply to browser workers.
  const bridgeName = resource => `rdfb${createHash('sha256').update(JSON.stringify([owner, resource.slotId, resource.token])).digest('hex').slice(0, 11)}`;
  function networkPolicyVerified(record, resource) {
    return record.Name === `rdf-browser-${resource.token}` && record.Driver === 'bridge' && record.Scope === 'local' && record.Internal === false &&
      record.Options?.['com.docker.network.bridge.enable_icc'] === 'false' && record.Options?.['com.docker.network.bridge.name'] === bridgeName(resource);
  }
  async function verifyNetwork(name, resource, expectedId) {
    const output = await docker(['network', 'inspect', '--format', '{{json .}}', name]);
    let record;
    try { record = JSON.parse(output); } catch { throw failure('browser_network_policy_unverified'); }
    const metadata = record?.Labels;
    if (!/^[a-f0-9]{64}$/.test(record?.Id ?? '') || (expectedId !== undefined && record.Id !== expectedId) ||
        metadata?.[OWNER] !== owner || metadata?.[TOKEN] !== resource.token || metadata?.[SLOT] !== resource.slotId ||
        !networkPolicyVerified(record, resource)) throw failure('browser_network_policy_unverified');
    return record.Id;
  }
  function checkResource(resource) {
    if (typeof resource?.token !== 'string' || typeof resource?.slotId !== 'string' || !tokenPattern.test(resource.token) || !slotPattern.test(resource.slotId)) throw failure('browser_invalid_resource');
  }
  async function verifyCoreLimit(name, image, resource) {
    const output = await docker(['container', 'inspect', '--format', '{{json .}}', name]);
    let record;
    try { record = JSON.parse(output); } catch { throw failure('browser_core_dump_limit_unverified'); }
    const metadata = record?.Config?.Labels;
    const limits = record?.HostConfig?.Ulimits;
    const core = Array.isArray(limits) ? limits.filter(limit => limit?.Name === 'core') : [];
    if (!/^[a-f0-9]{64}$/.test(record?.Id ?? '') || record.Name !== `/${name}` || record.Config?.Image !== image ||
        metadata?.[OWNER] !== owner || metadata?.[TOKEN] !== resource.token || metadata?.[SLOT] !== resource.slotId ||
        record.State?.Running !== false || core.length !== 1 || core[0].Soft !== 0 || core[0].Hard !== 0) {
      throw failure('browser_core_dump_limit_unverified');
    }
  }
  async function discover() {
    await loadStore();
    const snapshot = await discoverDocker();
    snapshot.intents = Object.entries(store.state.dirty).map(([slotId, record]) => ({ slotId, token: record.token, pending: record.pending }));
    return snapshot;
  }
  async function discoverDocker() {
    const snapshot = { containers: [], networks: [] };
    for (const type of ['containers', 'networks']) {
      const output = await docker(type === 'containers'
        ? ['ps', '-aq', '--no-trunc', '--filter', `label=${OWNER}=${owner}`]
        : ['network', 'ls', '-q', '--no-trunc', '--filter', `label=${OWNER}=${owner}`]);
      const ids = output.trim().split(/\s+/).filter(Boolean);
      if (ids.length > 256 || ids.some(id => !/^[a-f0-9]{64}$/.test(id))) throw failure('browser_invalid_discovery');
      if (!ids.length) continue;
      const records = JSON.parse(await docker(type === 'containers' ? ['container', 'inspect', ...ids] : ['network', 'inspect', ...ids]));
      if (!Array.isArray(records) || records.length !== ids.length) throw failure('browser_invalid_discovery');
      for (const record of records) {
        const metadata = type === 'containers' ? record.Config?.Labels : record.Labels;
        const resource = { id: record.Id, token: metadata?.[TOKEN], slotId: metadata?.[SLOT], running: record.State?.Running === true };
        if (metadata?.[OWNER] !== owner || !ids.includes(resource.id)) throw failure('browser_invalid_discovery');
        checkResource(resource);
        // Recovery never resumes discovered workers: it removes owned resources.
        // Report old or altered policies as unverified, retaining cleanup access.
        if (type === 'networks') resource.networkPolicyVerified = networkPolicyVerified(record, resource);
        snapshot[type].push(resource);
      }
    }
    return snapshot;
  }
  return {
    supportsVideo: true,
    supportsDevTools: true,
    supportsDevToolsSlot: slotId => slots.get(slotId)?.browserName === 'chromium' && verifiedDevtoolsImages.has(slots.get(slotId)?.image),
    capabilities: Object.freeze(['webdriver', 'video']),
    ...http,
    async waitReady(endpoint, options) {
      const ready = await http.waitReady(endpoint, options);
      const image = slots.get(options.slotId)?.image;
      if (ready?.devtools === true && /^(?:sha256:[a-f0-9]{64}|.+@sha256:[a-f0-9]{64})$/.test(image ?? '')) verifiedDevtoolsImages.add(image);
      return ready;
    },
    discover,
    create(resource, { signal } = {}) {
      if (!slots.has(resource?.slotId)) return Promise.reject(failure('browser_invalid_slot'));
      const image = slots.get(resource.slotId).image;
      return exclusive(resource, async () => {
        signal?.throwIfAborted();
        const existing = store.state.dirty[resource.slotId];
        if (existing) throw failure(existing.pending ? 'browser_mutation_outcome_unknown' : 'browser_slot_busy');
        store.state.dirty[resource.slotId] = { token: resource.token, pending: null };
        const name = `rdf-browser-${resource.token}`;
        // Await mutations without abort: stop must wait for late daemon work before cleanup.
        await mutate(['network', 'create', '--driver', 'bridge', '--opt', 'com.docker.network.bridge.enable_icc=false',
          '--opt', `com.docker.network.bridge.name=${bridgeName(resource)}`, ...labels(resource), name], resource);
        signal?.throwIfAborted();
        const networkId = await verifyNetwork(name, resource);
        signal?.throwIfAborted();
        await mutate(['container', 'create', '--name', name, '--network', name, ...labels(resource),
          '--publish', '127.0.0.1::4444', '--publish', '127.0.0.1::9000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
          ...(seccompProfile ? ['--security-opt', `seccomp=${seccompProfile}`] : []),
          '--user', '1200:1201', '--memory', '2g', '--memory-swap', '2g', '--cpus', '2', '--pids-limit', '512', '--ulimit', 'core=0:0',
          '--tmpfs', '/dev/shm:rw,nosuid,nodev,size=1073741824', '--restart', 'no', '--pull', 'never', image], resource);
        signal?.throwIfAborted();
        await verifyCoreLimit(name, image, resource);
        signal?.throwIfAborted();
        await verifyNetwork(name, resource, networkId);
        signal?.throwIfAborted();
        await mutate(['container', 'start', name], resource);
        signal?.throwIfAborted();
        const endpoint = loopbackEndpoint(`http://${(await docker(['container', 'port', name, '4444/tcp'])).trim()}`);
        const mediaEndpoint = loopbackEndpoint(`http://${(await docker(['container', 'port', name, '9000/tcp'])).trim()}`);
        if (endpoint === mediaEndpoint) throw failure('browser_invalid_endpoint');
        return { endpoint, mediaEndpoint };
      });
    },
    remove(resource) { return exclusive(resource, async () => {
      const existing = store.state.dirty[resource.slotId];
      if (existing && existing.token !== resource.token) throw failure('browser_resource_mismatch');
      const record = existing ?? (store.state.dirty[resource.slotId] = { token: resource.token, pending: null });
      const snapshot = await discoverDocker();
      for (const container of snapshot.containers.filter(item => item.token === resource.token)) await mutate(['container', 'rm', '--force', '--volumes', container.id], resource);
      for (const network of snapshot.networks.filter(item => item.token === resource.token)) await mutate(['network', 'rm', network.id], resource);
      if (items(await discoverDocker()).some(item => item.token === resource.token)) throw failure('browser_cleanup_unverified');
      if (record.pending) throw failure('browser_mutation_outcome_unknown');
      delete store.state.dirty[resource.slotId];
      await persist();
    }); },
  };
}
