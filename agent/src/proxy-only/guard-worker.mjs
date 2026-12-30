import { randomUUID } from 'node:crypto';
import timers from 'node:timers/promises';
import { execInContainer } from '../emu-console.mjs';
import { proxyError } from './policy.mjs';

export const GUARD_LABEL = 'remote-device-farm.session-guard';
const OWNER = 'remote-device-farm.agent';
const TICKET = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ID = /^[a-f0-9]{64}$/;
const networkMode = id => 'container:' + id;

export async function guardImage(docker, self, signal) {
  const image = (await docker.inspect(self, { timeoutMs: 4000, signal })).Image;
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw proxyError();
  const info = await docker.request('GET', '/images/' + encodeURIComponent(image) + '/json', undefined, { timeoutMs: 8000, signal });
  if (info.Id !== image || info.Config?.Labels?.[GUARD_LABEL] !== '1' ||
      info.Config.Labels['remote-device-farm.proxy-gateway'] !== '1' ||
      Object.keys(info.Config.Volumes ?? {}).length) throw proxyError();
  return image;
}

export function workerSpec(image, id, ticket, agent) {
  if (typeof agent !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(agent) || !TICKET.test(ticket) ||
      !ID.test(id) || !/^sha256:[a-f0-9]{64}$/.test(image)) throw proxyError();
  return {
    Image: image, User: '0:0', Entrypoint: ['/bin/sleep'], Cmd: ['20'], Healthcheck: { Test: ['NONE'] },
    Labels: { [GUARD_LABEL]: ticket, [OWNER]: agent },
    HostConfig: {
      NetworkMode: networkMode(id), AutoRemove: true, ReadonlyRootfs: true,
      SecurityOpt: ['no-new-privileges:true'], CapDrop: ['ALL'], CapAdd: ['NET_ADMIN'],
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=1m,mode=0700' },
      Memory: 96 * 1024 ** 2, MemorySwap: 96 * 1024 ** 2, NanoCpus: 500_000_000, PidsLimit: 24,
      LogConfig: { Type: 'none' },
    },
  };
}

function ownedWorker(detail, ticket, agent, id) {
  return TICKET.test(ticket) && detail?.Name === '/rdf-guard-' + ticket && ID.test(detail.Id) && detail.Id !== id &&
    detail.Config?.Labels?.[GUARD_LABEL] === ticket && detail.Config.Labels[OWNER] === agent;
}

function checkWorker(detail, ticket, id, image, agent) {
  const host = detail?.HostConfig;
  if (!ownedWorker(detail, ticket, agent, id) || !ID.test(id) || !/^sha256:[a-f0-9]{64}$/.test(image) ||
      detail.Image !== image || detail.Config.User !== '0:0' || detail.Config.Entrypoint?.join() !== '/bin/sleep' ||
      detail.Config.Cmd?.join() !== '20' ||
      host?.NetworkMode !== networkMode(id) || host.Privileged !== false || host.ReadonlyRootfs !== true ||
      host.AutoRemove !== true || host.CapDrop?.join() !== 'ALL' ||
      !/^(?:CAP_)?NET_ADMIN$/.test(host.CapAdd?.join()) ||
      host.SecurityOpt?.includes('no-new-privileges:true') !== true ||
      host.Binds?.length || host.Mounts?.length || detail.Mounts?.some(m => m.Type !== 'tmpfs')) throw proxyError();
}

// Image inspection and creating a writable layer can both queue behind
// Docker storage I/O. Share the caller's deadline, leaving the session
// offline on expiry. A lost create is reconciled, never replayed.
const CREATE_MS = 21_000;
const REMOVE_MS = 9_000;

// Docker can spend tens of seconds reclaiming layers after the worker
// has exited. "removing" alone is not proof: force removal starts while
// the process can still be running. Pin the ID and check the whole guard.
async function stoppedDuringRemoval(docker, worker, ticket, guest, image, agent) {
  let row;
  try { row = await docker.inspect(worker, { timeoutMs: 1500 }); }
  catch (error) { return error.statusCode === 404; }
  if (row?.Id !== worker) return false;
  try { checkWorker(row, ticket, guest, image, agent); } catch { return false; }
  const state = row.State;
  return row.HostConfig.RestartPolicy?.Name === 'no' && state?.Status === 'removing' &&
    state.Running === false && state.Pid === 0 && state.Restarting === false &&
    state.Paused === false && state.Dead === false &&
    typeof state.FinishedAt === 'string' && Date.parse(state.FinishedAt) > 0;
}

async function removeWorker(docker, worker, ticket, guest, image, agent) {
  // Keep exactly one bounded DELETE in flight. Never retry by container name.
  const pending = docker.request('DELETE', '/containers/' + worker + '?force=true&v=false', undefined,
    { timeoutMs: REMOVE_MS }).then(() => true, error => {
    if (error.statusCode === 404) return true;
    void reconcileCreate(docker, ticket, guest, image, agent, worker);
    return false;
  });
  for (const ms of [750, 1500, 2500]) {
    const removed = await Promise.race([pending, timers.setTimeout(ms, null, { ref: false })]);
    if (removed === true) return;
    if (removed === false) throw proxyError();
    if (await stoppedDuringRemoval(docker, worker, ticket, guest, image, agent)) return;
  }
  if (!await pending) throw proxyError();
}

async function removeDormant(docker, row, ticket, guest, image, agent) {
  if (row?.State?.Status !== 'created' || row.State.Running !== false) return;
  try { checkWorker(row, ticket, guest, image, agent); } catch { return; }
  // A concurrent start wins. Never force-remove or remove any volume.
  try { await docker.request('DELETE', '/containers/' + row.Id + '?force=false&v=false', undefined, { timeoutMs: REMOVE_MS }); }
  catch (error) { if (![404, 409].includes(error.statusCode)) throw error; }
}

// The daemon can commit a create *after* the HTTP request times out. A first
// 404 therefore isn't conclusive. Retry only discovery and safe cleanup,
// never create/start, and don't hold the session lock while Docker settles.
async function reconcileCreate(docker, ticket, id, image, agent, expectedId) {
  const delays = [0, 500, 2000, 8000, 30_000];
  for (const delay of delays) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay).unref?.());
    try {
      const row = await docker.inspect(expectedId ?? 'rdf-guard-' + ticket, { timeoutMs: 3000 });
      if (!ID.test(row?.Id) || (expectedId && row.Id !== expectedId)) return;
      expectedId ??= row.Id;
      await removeDormant(docker, row, ticket, id, image, agent);
      return;
    } catch (error) {
      if (delay === delays.at(-1) && error?.statusCode !== 404) {
        console.warn(JSON.stringify({ event: 'guard.cleanup_deferred', ticket }));
      }
    }
  }
}

// AutoRemove handles workers that reached start. A crash between create
// and start leaves no process to time out. Reap only our exact dormant jobs.
export async function recoverGuardWorkers(docker, agent, createdBeforeSeconds) {
  const filters = encodeURIComponent(JSON.stringify({ label: [GUARD_LABEL, OWNER + '=' + agent], status: ['created'] }));
  const items = await docker.request('GET', '/containers/json?all=1&filters=' + filters, undefined, { timeoutMs: 3000 });
  for (const item of items) {
    if (createdBeforeSeconds !== undefined && (!Number.isSafeInteger(item.Created) || item.Created <= 0 ||
        item.Created >= createdBeforeSeconds)) continue;
    const ticket = item.Labels?.[GUARD_LABEL];
    if (!ID.test(item.Id) || item.State !== 'created' || item.Labels?.[OWNER] !== agent || !TICKET.test(ticket)) continue;
    try {
      const row = await docker.inspect(item.Id, { timeoutMs: 3000 });
      if (row.Id !== item.Id) continue;
      const guest = row.HostConfig?.NetworkMode?.match(/^container:([a-f0-9]{64})$/)?.[1];
      await removeDormant(docker, row, ticket, guest, item.ImageID, agent);
    } catch (error) {
      if (![404, 409].includes(error.statusCode)) throw error;
    }
  }
}

// A disposable instance of the control image. Its init cannot edit rules.
// Issue the single fixed command only after Docker confirms the target.
// No host network, mounts, socket, host tools or persistent capabilities.
export async function checkGuard(docker, image, id, target, mode, agent, signal) {
  const ticket = randomUUID();
  const name = 'rdf-guard-' + ticket;
  signal?.throwIfAborted();
  const spec = workerSpec(image, id, ticket, agent);
  let acknowledged, worker;
  try {
    const created = await docker.request('POST', '/containers/create?name=' + name, spec, { timeoutMs: CREATE_MS, signal });
    if (!ID.test(created?.Id) || created.Id === id) throw proxyError();
    acknowledged = created.Id;
    const detail = await docker.inspect(acknowledged, { timeoutMs: 4000 });
    if (detail.Id !== acknowledged) throw proxyError();
    checkWorker(detail, ticket, id, image, agent);
    worker = detail.Id;
    signal?.throwIfAborted();
    await docker.request('POST', '/containers/' + worker + '/start', undefined, { timeoutMs: 5000 });
    signal?.throwIfAborted();
    const running = await docker.inspect(worker, { timeoutMs: 4000, signal });
    if (running.Id !== worker || running.State?.Running !== true) throw proxyError();
    checkWorker(running, ticket, id, image, agent);
    signal?.throwIfAborted();
    const result = await execInContainer(docker, worker, ['/usr/bin/env', '-i', '/usr/local/bin/node',
      '/app/src/proxy-only/guard-cli.mjs', mode, JSON.stringify(target)], [], 8000, 256);
    if (result.exitCode !== 0 || result.truncated || result.stderr || result.stdout !== 'verified') throw proxyError();
    signal?.throwIfAborted();
  } finally {
    if (!worker) {
      void reconcileCreate(docker, ticket, id, image, agent, acknowledged);
    } else {
      await removeWorker(docker, worker, ticket, id, image, agent);
    }
  }
  signal?.throwIfAborted();
}
