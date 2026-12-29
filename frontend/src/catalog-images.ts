import { activeBuild } from './build-jobs';
import { t, type MessageKey } from './i18n';
import type { BuildJob, CatalogImage, ImagePrewarmJob } from './images-api';
import { imageFlavor } from './registry-images';

export const DEVICES: Record<CatalogImage['device'], MessageKey> = {
  phone: 'ui.e5179e680c13', tv: 'ui.8794f1ba68df', automotive: 'ui.8dca2f783130',
  wear: 'ui.7e6da98020ac', desktop: 'device.desktop',
};
export const FLAVORS: Record<CatalogImage['flavor'], MessageKey> = {
  aosp: 'images.flavor.aosp', google_apis: 'images.flavor.google', google_play: 'images.flavor.play',
};
const PREWARM_LABELS: Record<ImagePrewarmJob['state'], MessageKey> = {
  queued: 'ui.b22a2454bd69', pulling: 'ui.a1d278794b00', done: 'ui.d7638391d8f0', failed: 'ui.bd54852c0848',
};

// During a rolling upgrade the node may already send a newer protocol value.
// Never pass such a value to the translator as a message key.
function protocolLabel(labels: Record<string, MessageKey>, value: string) {
  if (typeof value !== 'string' || !value) return t('images.unknown');
  return Object.hasOwn(labels, value) ? t(labels[value]) : value;
}

export function prewarmLabel(state: ImagePrewarmJob['state']) {
  return protocolLabel(PREWARM_LABELS, state);
}

// ATD purpose and rendering limits: https://developer.android.com/studio/test/managed-devices#use-automated-test-devices
export function catalogDisplay(image: CatalogImage) {
  const tag = image.package.split(';')[2] || image.tag;
  const label = imageFlavor(tag);
  const atd = tag === 'aosp_atd' || tag === 'google_atd';
  const variant = atd && label ? t(label) : protocolLabel(FLAVORS, image.flavor) + (label ? '' : ' · ' + tag);
  const device = protocolLabel(DEVICES, image.device);
  const segments = [t('images.androidVersion', { p0: image.androidVersion }), variant];
  if (image.device !== 'phone') segments.push(device);
  if (image.minor != null) segments.push(t('images.apiVersion', { p0: image.api + '.' + image.minor }));
  const description = atd ? t('ui.806d2eeecbf9') : label ? t('ui.0d67bfafc1fe') : image.description || t('ui.3cfe1c13dab7');
  return { name: segments.join(' · '), tag, device, description };
}

export function latestBuilds(jobs: readonly BuildJob[]) {
  // Jobs arrive newest first. An older failure must not mask a later success.
  const byPackage = new Map<string, BuildJob>();
  for (const job of jobs) if (!byPackage.has(job.package)) byPackage.set(job.package, job);
  return byPackage;
}

type Filters = { android: string; device: string; flavor: string; state: string };

export function filterCatalog(images: readonly CatalogImage[], jobs: ReadonlyMap<string, BuildJob>, filters: Filters) {
  return images.filter(image => {
    if (filters.android && image.androidVersion !== filters.android) return false;
    if (filters.device && image.device !== filters.device) return false;
    if (filters.flavor && image.flavor !== filters.flavor) return false;
    const job = jobs.get(image.package);
    switch (filters.state) {
      case '': return true;
      case 'active': return !!job && activeBuild(job);
      case 'failed':
      case 'cancelled': return job?.state === filters.state;
      case 'built': return image.built;
      default: return !image.built;
    }
  });
}
