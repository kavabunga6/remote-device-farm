import { t, type MessageKey } from './i18n';
import type { ManagedImage, RegistryInventory } from './image-management-api';

// Match the catalog's published API/version data; unknown API levels stay explicit.
const versions: Record<number, string> = { 21: '5.0', 22: '5.1', 23: '6.0', 24: '7.0', 25: '7.1', 26: '8.0', 27: '8.1', 28: '9', 29: '10', 30: '11', 31: '12', 32: '12L', 33: '13', 34: '14', 35: '15', 36: '16', 37: '17' };
const flavors: Record<string, MessageKey> = {
  default: 'images.flavor.aosp', google_apis: 'images.flavor.google', google_apis_playstore: 'images.flavor.play',
  aosp_atd: 'images.flavor.aospAtd', google_atd: 'images.flavor.googleAtd',
  'android-tv': 'images.flavor.tv', 'google-tv': 'images.flavor.googleTv',
  'android-wear': 'images.flavor.wear', 'android-wear-signed': 'images.flavor.wearPlay',
  'android-automotive': 'images.flavor.auto', 'android-automotive-playstore': 'images.flavor.autoPlay',
  'android-desktop': 'images.flavor.desktop',
};
export function imageFlavor(tag: string) {
  return Object.hasOwn(flavors, tag) ? flavors[tag] : undefined;
}

export function imageDisplay(item: Pick<ManagedImage, 'package'>) {
  const match = /^system-images;android-(\d+(?:\.\d+)?)(?:-ext(\d+))?;([^;]+);([^;]+)$/.exec(item.package ?? '');
  if (!match) return { name: item.package ?? t('images.unknown'), metadata: null, versionKey: null, android: null };
  const version = versions[Number(match[1].split('.')[0])];
  const android = version ? t('images.androidVersion', { p0: version }) : t('images.androidApi', { p0: match[1] });
  const label = imageFlavor(match[3]);
  const flavor = label ? t(label) : match[3];
  return {
    name: android + ' · ' + flavor,
    versionKey: match[1].split('.')[0], android,
    metadata: [t('images.apiVersion', { p0: match[1] }), match[2] ? t('images.apiExtension', { p0: match[2] }) : null, match[4]].filter(Boolean).join(' · '),
  };
}

export const profileImageLimit = 255;

// Registry tags can move. Keep the catalog tag for upgrades only when it belongs
// to this exact manifest. A node's local Docker ID is never a pull reference.
export function profileImageReference(repository: string | null | undefined, item: ManagedImage) {
  if (!repository || !item.digest) return null;
  const pinned = repository + '@' + item.digest;
  const current = item.uses.find(use => use.kind === 'catalog' &&
    use.image.startsWith(repository + ':') && use.image.endsWith('@' + item.digest));
  return current && current.image.length <= profileImageLimit ? current.image : pinned;
}

export function profileImageChoices(inventory: RegistryInventory) {
  if (!inventory.supported || !inventory.repository) return [];
  const seen = new Set<string>();
  const choices = [];
  for (const item of inventory.items) {
    if (!item.digest || !/^sha256:[a-f0-9]{64}$/.test(item.digest) || seen.has(item.digest)) continue;
    const reference = profileImageReference(inventory.repository, item);
    if (!reference || reference.length > profileImageLimit) continue;
    seen.add(item.digest);
    const catalogTag = reference.startsWith(inventory.repository + ':')
      ? reference.slice(inventory.repository.length + 1, reference.lastIndexOf('@')) : null;
    const display = imageDisplay(item);
    const name = item.package ? display.name : item.tags[0] || display.name;
    const search = [name, display.metadata, item.package, ...item.tags, reference].join(' ').toLowerCase();
    choices.push({
      reference, name, metadata: display.metadata, digest: item.digest, search,
      tag: catalogTag ?? item.tags[0], current: Boolean(catalogTag),
    });
  }
  // The registry already orders builds by date. Prefer current releases within that list.
  return choices.sort((a, b) => Number(b.current) - Number(a.current));
}

export function matchingImages(choices: ReturnType<typeof profileImageChoices>, query: string) {
  const words = query.toLowerCase().trim().split(/\s+/);
  return choices.filter(choice => words.every(word => choice.search.includes(word)));
}
