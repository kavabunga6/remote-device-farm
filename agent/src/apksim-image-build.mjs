import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tarArchive } from './tar-archive.mjs';

export const APKSIM_FILES = ['.dockerignore', 'Dockerfile', 'service.py', 'viewer.html', 'proxy-env.sh', 'apt-proxy.sh'];
export const APKSIM_RECIPE = 'd914b69d18ded3f1c317093312ad2dae985f1cd72bfb6eb711c9b9ef31d97b37';
export const APKSIM_LOCAL_IMAGE = 'rdf-apksim:37.0-preview-' + APKSIM_RECIPE.slice(0, 12);
const RECIPE_LABEL = 'remote-device-farm.apksim-recipe';
const simpleErrors = new Set(['build_busy', 'build_disk_reserve', 'build_memory_reserve', 'build_host_pressure', 'build_metrics_unavailable', 'build_worker_unavailable', 'build_cache_ownership', 'build_cleanup_failed']);

export async function readApksimContext(dir = new URL('../apksim-image/', import.meta.url)) {
  const files = await Promise.all(APKSIM_FILES.map(async name => ({ name, mode: 0o644, data: Buffer.from((await readFile(new URL(name, dir), 'utf8')).replace(/\r\n/g, '\n')) })));
  const hash = createHash('sha256');
  for (const { name, data } of files) hash.update(name).update('\0').update(data);
  if (hash.digest('hex') !== APKSIM_RECIPE) throw new Error('apksim_recipe_mismatch');
  return tarArchive(files);
}

export class ApksimImageBuild {
  constructor({ docker, builder, architecture = process.arch, platform = process.platform, context = readApksimContext, blocked = () => false }) {
    Object.assign(this, { docker, builder, architecture, platform, context, blocked });
    this.task = null;
    this.stage = null;
    this.failure = null;
  }

  get supported() { return this.platform === 'linux' && this.architecture === 'x64'; }

  async installed() {
    let details;
    try { details = await this.docker.request('GET', '/images/' + encodeURIComponent(APKSIM_LOCAL_IMAGE) + '/json'); }
    catch (error) {
      if (error?.status === 404 || error?.statusCode === 404 || /^No such image\b/i.test(String(error?.message))) return null;
      throw error;
    }
    if (details.Architecture !== 'amd64' || details.Os !== 'linux' || details.Config?.Labels?.[RECIPE_LABEL] !== APKSIM_RECIPE ||
        !/^sha256:[a-f0-9]{64}$/.test(details.Id)) throw new Error('apksim_unverified_image');
    return details.Id;
  }

  snapshot(phase, detail = {}) { return { phase, image: APKSIM_LOCAL_IMAGE, ...detail }; }

  async status() {
    if (!this.supported) return this.snapshot('unsupported');
    if (this.task) return this.snapshot('building', { stage: this.stage });
    let imageId;
    try { imageId = await this.installed(); }
    catch (error) { return this.snapshot('failed', { errorCode: error.message === 'apksim_unverified_image' ? error.message : 'apksim_inspection_failed' }); }
    if (this.task) return this.snapshot('building', { stage: this.stage });
    if (imageId) return this.snapshot('ready', { imageId });
    if (this.builder.active || this.blocked()) return this.snapshot('busy');
    if (this.failure) return this.snapshot('failed', { errorCode: this.failure });
    return this.snapshot('idle');
  }

  async enqueue(acceptedTerms, proxy) {
    if (acceptedTerms !== true) throw new Error('apksim_terms_required');
    const before = await this.status();
    if (this.task) return this.snapshot('building', { stage: this.stage });
    if (!this.supported || before.phase === 'ready' || this.builder.active || this.blocked() || before.phase === 'busy' ||
        ['apksim_unverified_image', 'apksim_inspection_failed'].includes(before.errorCode)) return before;
    this.failure = null;
    this.stage = 'preparing';
    this.task = (async () => {
      try {
        const contextTar = await this.context();
        await this.builder.build(APKSIM_LOCAL_IMAGE, { ACCEPT_ANDROID_TERMS: 'yes', RDF_APKSIM_RECIPE: APKSIM_RECIPE }, {
          contextTar, proxy, onStage: stage => { this.stage = stage; },
        });
        if (!await this.installed()) throw new Error('apksim_unverified_image');
      } catch (error) {
        this.failure = simpleErrors.has(error.code) ? error.code : ['apksim_recipe_mismatch','apksim_unverified_image'].includes(error.message) ? error.message : 'apksim_build_failed';
      } finally { this.task = null; this.stage = null; }
    })();
    return this.snapshot('building', { stage: this.stage });
  }
}
