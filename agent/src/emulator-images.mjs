import { MAX_IMAGE_JOBS, activeImageBuild, canCancelImageBuild, finishedImageBuild, validImageJobId } from './generated/image-build-state.mjs';
import { proxyEnvironment, proxyFingerprint, proxySecrets, validateOutboundProxy, readProxyTrust } from './outbound-proxy.mjs';
import { diagnostic } from './diagnostics.mjs';
import { agentMessage } from './messages.mjs';
import { redactDiagnostic } from './session-diagnostics.mjs';
import { tarArchive } from './tar-archive.mjs';
import { BoundedImageBuilder } from './bounded-image-builder.mjs';
export { tarArchive } from './tar-archive.mjs';
import { randomUUID } from 'node:crypto';
import { readImageContext } from './emulator-image-context.mjs';
export { CONTEXT_FILES, readImageContext } from './emulator-image-context.mjs';
import { buildManifest, imageTag, parseSdkList, selectEntries, parsePackage } from './emulator-catalog.mjs';
import { registryAuthHeader } from './docker.mjs';
import { ImageJobStore } from './emulator-image-job-store.mjs';
import { IMAGE_CHECK_VERSION } from './emulator-image-validation.mjs';
import { emulatorPushDigest } from './emulator-push-digest.mjs';

// Farm emulator images are built once, on the image builder node, from the fixed context in agent/emulator-image, then
// pushed to the farm or company registry. Every node pulls the same digest. The UI chooses only which Google system
// image goes in; the Dockerfile itself never comes from the network or the server.
export const CONTRACT_LABEL = 'remote-device-farm.contract';
export const SYSTEM_IMAGE_LABEL = 'remote-device-farm.system-image';

const CATALOG_TTL_MS = 60 * 60_000;
const BUILD_TIMEOUT_MS = 2 * 60 * 60_000;
const MAX_LOG_LINES = 80;

/** Host architecture as an Android ABI. */
export const hostAbi = (arch = process.arch) => arch === 'arm64' ? 'arm64-v8a' : arch === 'x64' ? 'x86_64' : arch;

/** Progress of a classic Docker build: "Step 4/12" and sdkmanager's "[===  ] 35% Downloading" lines. */
export function buildProgress(line, previous = { step: 0, steps: 0, percent: null }) {
  const step = /^Step (\d+)\/(\d+) :/.exec(line) ?? /^#\d+ \[[^\]]*? (\d+)\/(\d+)\]/.exec(line);
  if (step) return { step: Number(step[1]), steps: Number(step[2]), percent: null };
  const percent = /\b(\d{1,3})% (?:Downloading|Unzipping|Installing)/.exec(line);
  if (percent) return { ...previous, percent: Math.min(100, Number(percent[1])) };
  return previous;
}

export class EmulatorImages {
  constructor({ docker, readTrust = readProxyTrust, verify = async () => { throw new Error(diagnostic('emulator-images.c5a3271096')); }, abi = hostAbi(), contextDir = new URL('../emulator-image/', import.meta.url), now = Date.now, stateDir, store = stateDir ? new ImageJobStore(stateDir) : null, builder = new BoundedImageBuilder({ docker, agentId: 'standalone', stateDir: stateDir ?? '/var/lib/rdf-image-builds' }) }) {
    Object.assign(this, { docker, verify, abi, contextDir, now, store, builder, readTrust });
    this.cache = null;
    this.catalogLoading = null;
    this.catalogState = { phase: 'idle', startedAt: null, updatedAt: null, progress: null };
    this.jobs = store?.read() ?? [];
    this.running = null;
    this.runningController = null;
    this.storageError = null;
    let interrupted = false;
    for (const job of this.jobs) {
      if (activeImageBuild(job.state)) {
        job.error = job.state === 'cancelling'
          ? diagnostic('emulator-images.cancellationInterrupted')
          : diagnostic('emulator-images.buildInterrupted');
        job.errorCode = job.state === 'cancelling' ? 'build_cancelled' : 'build_interrupted';
        job.state = 'failed';
        job.finishedAt = job.updatedAt = new Date(this.now()).toISOString();
        interrupted = true;
      }
      delete job.auth; delete job.proxy;
      delete job.entry;
    }
    if (interrupted) this.persist();
  }

  async context() {
    return readImageContext(this.contextDir);
  }

  async build(tag, buildArgs, { target, onLine = () => {}, signal, onStage, onHeartbeat, proxy } = {}) {
    const { tar } = await this.context();
    await this.builder.build(tag, buildArgs, { contextTar: tar, target, onLine, signal, onStage, onHeartbeat, proxy });
  }

  /** The tools stage (Java + sdkmanager), rebuilt only when the bundled Dockerfile changes. */
  async toolsImage({ signal, proxy } = {}) {
    this.catalogStage('checking_tools');
    const { hash } = await this.context();
    const tag = `rdf-emulator-tools:${hash}`;
    try { await this.docker.request('GET', `/images/${encodeURIComponent(tag)}/json`); return tag; }
    catch (error) { if (!/No such image|404/.test(String(error.message))) throw error; }
    this.catalogStage('preparing_tools');
    await this.build(tag, {}, { target: 'tools', signal, proxy, onLine: line => {
      this.catalogStage('preparing_tools', buildProgress(line, this.catalogState.progress ?? undefined));
    } });
    return tag;
  }

  /** `sdkmanager --list` in a short-lived tools container; the network is only used to read Google's repository. */
  async sdkList({ signal, proxy } = {}) {
    const image = await this.toolsImage({ signal, proxy });
    this.catalogStage('fetching');
    const trust = await this.readTrust(proxy);
    const created = await this.docker.request('POST', '/containers/create', {
      Image: image, Cmd: ['python3', '/usr/local/lib/rdf-sdk/sdk-proxy.py', 'sdkmanager', '--list', '--channel=0'], Env: [...proxyEnvironment(proxy), ...(trust ? ['SSL_CERT_FILE=/tmp/rdf-proxy-ca.pem'] : [])], Tty: true,
      Labels: { 'remote-device-farm.managed': 'true', 'remote-device-farm.role': 'image-catalog' },
      HostConfig: { AutoRemove: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], Memory: 1024 * 1024 * 1024, NanoCpus: 1000000000, PidsLimit: 128 },
    }, { signal });
    try {
      if (trust) await this.docker.request('PUT', `/containers/${created.Id}/archive?path=/tmp`, undefined, { rawBody: tarArchive([{ name: 'rdf-proxy-ca.pem', mode: 0o600, data: trust }]), contentType: 'application/x-tar', signal });
      await this.docker.request('POST', `/containers/${created.Id}/start`, undefined, { signal });
      const result = await this.docker.request('POST', `/containers/${created.Id}/wait`, undefined, { timeoutMs: 10 * 60_000, signal });
      const output = await this.docker.request('GET', `/containers/${created.Id}/logs?stdout=1&stderr=1`, undefined, { raw: true, maxBytes: 4 * 1024 * 1024, signal });
      const text = Buffer.isBuffer(output) ? output.toString('utf8') : String(output ?? '');
      if (result?.StatusCode !== 0) throw new Error(diagnostic('emulator-images.91b9ab5b57', { p0: redactDiagnostic(text, proxySecrets(proxy), { tail: true }).split('\n').slice(-5).join(' ').slice(-500) }));
      return text;
    } finally {
      await this.docker.request('DELETE', `/containers/${created.Id}?force=1`).catch(() => {});
    }
  }

  catalogStage(phase, progress = null) {
    this.catalogState = { ...this.catalogState, phase, progress, updatedAt: new Date(this.now()).toISOString() };
  }

  catalogStatus() { return { ...this.catalogState, progress: this.catalogState.progress ? { ...this.catalogState.progress } : null }; }

  async catalog({ refresh = false, proxy = null } = {}) {
    proxy = validateOutboundProxy(proxy);
    const key = proxyFingerprint(proxy);
    if (this.catalogLoading) {
      if (this.catalogProxyKey === key) return this.catalogLoading;
      this.catalogController?.abort(new Error('proxy_settings_changed'));
      await this.catalogLoading.catch(() => {});
      return this.catalog({ refresh, proxy });
    }
    if (!refresh && this.cache && (this.cache.proxyKey ?? proxyFingerprint(null)) === key && this.now() - this.cache.at <= CATALOG_TTL_MS) return this.catalogSnapshot();
    const controller = new AbortController();
    this.catalogController = controller; this.catalogProxyKey = key;
    const timeout = setTimeout(() => controller.abort(new Error(agentMessage('agent.catalog.timeout'))), 14 * 60_000);
    this.catalogState = { phase: 'checking_tools', startedAt: new Date(this.now()).toISOString(), updatedAt: new Date(this.now()).toISOString(), progress: null };
    this.catalogLoading = (async () => {
      try {
        const list = await this.sdkList({ signal: controller.signal, proxy });
        this.catalogStage('parsing');
        const entries = selectEntries(parseSdkList(list), { abi: this.abi });
        if (!entries.length) throw new Error(agentMessage('agent.catalog.empty'));
        this.cache = { at: this.now(), entries, proxyKey: key };
        this.catalogStage('ready');
        return this.catalogSnapshot();
      } catch (error) { this.catalogStage('failed'); throw error; }
      finally { clearTimeout(timeout); this.catalogLoading = null; }
    })();
    return this.catalogLoading;
  }

  catalogSnapshot() {
    return {
      abi: this.abi, refreshedAt: new Date(this.cache.at).toISOString(),
      images: this.cache.entries.map((entry) => ({
        package: entry.package, tag: imageTag(entry), api: entry.api, minor: entry.minor,
        androidVersion: entry.androidVersion, device: entry.device, flavor: entry.flavor, abi: entry.abi, systemTag: entry.tag,
        description: entry.description,
      })),
      jobs: this.jobList(),
    };
  }

  /** Queues builds of catalog entries for one registry repository; anything not in the current catalog is refused. */
  enqueue(packages, target, proxy = null) {
    proxy = validateOutboundProxy(proxy);
    if (!target?.repository) throw new Error(diagnostic('emulator-images.2c0ca7311b'));
    if (!Array.isArray(packages) || !packages.length || packages.length > MAX_IMAGE_JOBS) throw new Error(diagnostic('emulator-images.edc4673562'));
    if (!this.cache) throw new Error(diagnostic('emulator-images.aabd70ad39'));
    if (this.storageError) throw this.storageError;
    const entries = [...new Set(packages)].map(name => {
      const entry = this.cache.entries.find(item => item.package === name);
      if (!entry) throw new Error(diagnostic('emulator-images.0b8e63f54c', { p0: String(name).slice(0, 100) }));
      return entry;
    });
    const queued = new Set();
    const next = [...this.jobs];
    for (const entry of entries) {
      const image = `${target.repository}:${imageTag(entry)}`;
      const active = next.find(job => job.package === entry.package && job.image === image && activeImageBuild(job.state));
      if (active) { queued.add(active.id); continue; }
      const job = { id: randomUUID(), package: entry.package, image, state: 'queued', validation: null,
        createdAt: new Date(this.now()).toISOString(), updatedAt: new Date(this.now()).toISOString(), lastLogAt: null, checkedAt: null, stage: null, progress: { step: 0, steps: 0, percent: null }, log: [], error: null,
        digest: null, sizeMb: null, profiles: buildManifest([entry], { registry: target.repository, abi: entry.abi }).profiles, entry,
        auth: target.auth ?? null, proxy };
      next.unshift(job);
      queued.add(job.id);
    }
    // Unacknowledged results must survive until the server imports them, even if the UI is closed.
    const pending = next.filter(job => !job.acknowledged);
    if (pending.length > MAX_IMAGE_JOBS) throw new Error(diagnostic('emulator-images.56ef5ec539'));
    let retained = MAX_IMAGE_JOBS - pending.length;
    const kept = next.filter(job => !job.acknowledged || retained-- > 0);
    this.persist(kept);
    this.jobs = kept;
    void this.drain();
    return { jobs: this.jobList().filter(job => queued.has(job.id)) };
  }

  async check(job, signal) {
    job.state = 'validating'; job.stage = null; this.touch(job);
    this.persist();
    const entry = job.entry ?? parsePackage(job.package);
    const result = await this.verify(job.image, { entry, profiles: job.profiles, signal, onLine: line => {
      this.appendLog(job, line);
    } });
    signal.throwIfAborted();
    const check = result?.checks?.off;
    if (result?.version !== IMAGE_CHECK_VERSION || ['bootCompleted', 'adbSecure', 'unauthorizedAdb', 'rendererVerified', 'deviceVerified', 'resourcesVerified'].some(key => check?.[key] !== true)) {
      const error = new Error(diagnostic('emulator-images.75d044c7be'));
      error.code = 'image_invalid'; throw error;
    }
    job.validation = result;
    this.persist();
  }

  touch(job) { job.updatedAt = new Date(this.now()).toISOString(); }

  cleanLog(job, text) {
    const password = job.auth?.password;
    const secrets = password ? [password, encodeURIComponent(password), Buffer.from(`${job.auth.username}:${password}`).toString('base64')] : [];
    return redactDiagnostic(text, [...secrets, ...proxySecrets(job.proxy)]);
  }

  appendLog(job, line) {
    const text = this.cleanLog(job, line).slice(0, 512);
    if (!text.trim()) return;
    job.log.push(text);
    if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
    this.touch(job); job.lastLogAt = job.updatedAt;
    // Coalesce durable log checkpoints; never fsync on every BuildKit line.
    if (this.now() - (this.lastLogCheckpoint ?? -Infinity) >= 5000) {
      this.persist(); this.lastLogCheckpoint = this.now();
    }
  }

  persist(jobs = this.jobs) {
    this.store?.write(jobs);
  }

  acknowledge(ids = []) {
    if (!Array.isArray(ids) || ids.length > MAX_IMAGE_JOBS || ids.some(id => !validImageJobId(id))) throw new Error(diagnostic('emulator-images.bd727c5d26'));
    if (!ids.length) return { jobs: this.jobList() };
    const received = new Set(ids);
    let changed = false;
    const next = this.jobs.map(job => {
      if (!received.has(job.id) || !finishedImageBuild(job.state) || job.acknowledged) return job;
      changed = true;
      return { ...job, acknowledged: true };
    });
    if (changed) {
      // Only a durable acknowledgement permits eviction. Preserve active job identities.
      this.persist(next);
      this.jobs = next;
    }
    return { jobs: this.jobList() };
  }

  /** Stop only this queued build or its active Docker request, never unrelated containers. */
  cancel(jobId) {
    if (!validImageJobId(jobId)) throw new Error(diagnostic('emulator-images.fbbcc8cdb5'));
    const job = this.jobs.find(item => item.id === jobId);
    if (!job) throw new Error(diagnostic('emulator-images.e568d340e7'));
    if (canCancelImageBuild(job.state)) {
      const previous = { ...job };
      job.cancelRequestedAt = new Date(this.now()).toISOString(); this.touch(job);
      job.error = null;
      if (job.state === 'queued') {
        job.state = 'cancelled';
        job.finishedAt = job.cancelRequestedAt;
        job.auth = null; job.proxy = null;
      } else {
        job.state = 'cancelling';
      }
      // Durably accept the intent before aborting; failures leave the running job unchanged.
      try { this.persist(); }
      catch (error) {
        delete job.cancelRequestedAt;
        delete job.finishedAt;
        Object.assign(job, previous);
        throw error;
      }
      if (this.running === job) this.runningController.abort(new Error(diagnostic('emulator-images.4f6e390011')));
    }
    return { jobs: this.jobList().filter(item => item.id === jobId) };
  }

  async drain() {
    if (this.running || this.storageError) return;
    while (true) {
      const job = [...this.jobs].reverse().find((item) => item.state === 'queued');
      if (!job) return;
      this.running = job;
      const controller = new AbortController();
      this.runningController = controller;
      const { signal } = controller;
      job.state = 'building';
      job.startedAt = new Date(this.now()).toISOString(); this.touch(job);
      try {
        this.persist();
        await this.build(job.image, { SYSTEM_IMAGE: job.package }, {
          signal, proxy: job.proxy,
          onLine: (line) => { job.progress = buildProgress(line, job.progress); this.appendLog(job, line); },
          onStage: stage => { job.stage = stage; job.progress = { step: 0, steps: 0, percent: null }; this.touch(job); this.persist(); },
          onHeartbeat: () => { job.checkedAt = new Date(this.now()).toISOString(); },
        });
        signal.throwIfAborted();
        await this.check(job, signal);
        const validatedImage = job.validation.imageId;
        const currentImage = await this.docker.request('GET',`/images/${encodeURIComponent(job.image)}/json`,undefined,{signal});
        if(typeof validatedImage !== 'string' || currentImage?.Id !== validatedImage)throw new Error(diagnostic('emulator-images.421feec8fd'));
        job.state = 'pushing'; job.stage = null; this.touch(job);
        job.progress = { ...job.progress, percent: null };
        this.persist();
        job.digest = await this.push(job.image, job.auth, (line) => this.appendLog(job, line), { signal });
        signal.throwIfAborted();
        const inspect = await this.docker.request('GET', `/images/${encodeURIComponent(job.image)}/json`, undefined, { signal }).catch(() => null);
        signal.throwIfAborted();
        job.sizeMb = inspect?.Size ? Math.round(inspect.Size / 1048576) : null;
        job.state = 'done';
      } catch (error) {
        const phase = job.state;
        job.state = signal.aborted && !['image_check_cleanup', 'build_cleanup_failed'].includes(error.code) ? 'cancelled' : 'failed';
        job.error = job.state === 'cancelled' ? null : this.cleanLog(job, String(error?.message || error)).slice(0, 2000);
        job.errorCode = job.state === 'cancelled' ? null : error.code ?? (!job.digest && job.validation === null && phase === 'validating' ? 'validation_unavailable' : 'build_failed');
      } finally {
        job.finishedAt = new Date(this.now()).toISOString(); this.touch(job);
        job.auth = null; job.proxy = null;
        this.running = null;
        this.runningController = null;
        try { this.persist(); }
        catch (error) {
          this.storageError = new Error(diagnostic('emulator-images.c1d3330551'));
          console.error(this.storageError.message);
        }
      }
      if (this.storageError) return;
    }
  }

  /** Pushes a built image; returns the registry digest every node will pull. */
  async push(image, auth, onLine = () => {}, { signal } = {}) {
    const colon = image.lastIndexOf(':');
    let digest = null;
    await this.docker.request('POST', `/images/${encodeURIComponent(image.slice(0, colon))}/push?tag=${encodeURIComponent(image.slice(colon + 1))}`, undefined, {
      timeoutMs: BUILD_TIMEOUT_MS, maxBytes: 256 * 1024 * 1024, headers: registryAuthHeader(auth), signal,
      onJsonEvent: (event) => {
        const nextDigest = emulatorPushDigest(event, image.slice(colon + 1));
        if (nextDigest) {
          if (digest && digest !== nextDigest) throw new Error(diagnostic('emulator-images.b13a27fbe4'));
          digest = nextDigest;
        }
        if (typeof event.status === 'string' && !event.progressDetail?.current) onLine(event.status);
      },
    });
    if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? '')) throw new Error(diagnostic('emulator-images.954d1764b1'));
    return digest;
  }

  hasActiveBuild() {
    return this.jobs.some(job => activeImageBuild(job.state));
  }

  jobList({ jobId } = {}) {
    return this.jobs.filter(job => jobId === undefined || job.id === jobId)
      .map(({ entry, auth, proxy, acknowledged, ...job }) => ({ ...job, log: job.log.slice(jobId ? -MAX_LOG_LINES : -8).map(line => redactDiagnostic(line).slice(0, jobId ? 512 : 300)) }));
  }
}
