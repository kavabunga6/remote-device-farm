import type { ReactNode } from 'react';
import { t } from './i18n';
import { imageDisplay, profileImageReference } from './registry-images';
import { Icon } from './icons';
import type { ManagedImage } from './image-management-api';

export function ImageProfileDisclosure({ count, open, children }: { count: number; open?: boolean; children: ReactNode }) {
  return <details className="image-profile-disclosure" open={open}>
    <summary>{t('images.linkedProfiles')} ({count})<Icon name="chevronDown" size={13} /></summary>
    {children}
  </details>;
}

export const imageKey = (item: ManagedImage) => item.digest ?? item.id!;

export function ManagedImageDetails({ item, repository, onCopy }: {
  item: ManagedImage; repository?: string | null; onCopy: (value: string, type: 'reference' | 'identifier') => void;
}) {
  const display = imageDisplay(item), id = imageKey(item);
  const reference = profileImageReference(repository, item);
  return <div className="image-identity">
    <div className="image-name-line"><Icon name="layers" size={17} /><strong className="image-display-name">{display.name}</strong></div>
    <div className="image-build-line"><span className="image-metadata">{display.metadata ?? t('images.metadataMissing')}</span>
    <div className="image-identifier-line"><details className="image-details">
      <summary><code title={id}>{id.slice(0, 19)}…</code><Icon name="chevronDown" size={14} /><span className="sr-only">{t('images.technicalDetails')}</span></summary>
      <dl>
        {item.package && <><dt>{t('images.package')}</dt><dd><code>{item.package}</code></dd></>}
        <dt>{item.digest ? t('images.digest') : t('images.imageId')}</dt>
        <dd><code>{id}</code></dd>
        {reference && <><dt>{t('ui.157705d4fc52')}</dt><dd>
          <code dir="ltr">{reference}</code>
          <button type="button" className="image-reference-copy" onClick={() => onCopy(reference, 'reference')}>
            <Icon name="copy" size={14}/>{t('images.copyFull')}
          </button>
        </dd></>}
        <dt>{t('images.tags')}</dt><dd>{item.tags.length ? item.tags.map(tag => <code key={tag}>{tag}</code>) : t('images.untagged')}</dd>
        {Boolean(item.digests?.length) && <><dt>{t('images.imageReferences')}</dt><dd>{item.digests!.map(value => <code key={value}>{value}</code>)}</dd></>}
      </dl>
    </details><button type="button" className="icon-button image-identifier-copy" title={t('images.copyIdentifier')} aria-label={t('images.copyIdentifier')} onClick={() => onCopy(id, 'identifier')}><Icon name="copy" size={14} /></button></div></div>
  </div>;
}

const referenceKinds = new Set(['catalog', 'profile', 'device', 'session', 'queue', 'prewarm']);
const hints = {
  catalog: 'catalog', profile: 'profile', device: 'device', session: 'session', queue: 'queue',
  prewarm: 'prewarm', index: 'index', build: 'build', transfer: 'prewarm', container: 'container',
  sharedRegistry: 'external', foreignAlias: 'external', reference: 'reference',
} as const;

// Only the node cache sends a generic reference blocker. A registry profile is
// an impact of deleting the image, not by itself a reason to block deletion.
function protectionKinds(item: ManagedImage) {
  const kinds = new Set<keyof typeof hints | 'protected'>();
  for (const blocker of item.blockers) {
    const references = blocker === 'reference' ? item.uses?.map(use => use.kind) ?? [] : [];
    for (const value of references.length ? references : [blocker]) {
      const kind = references.length && !referenceKinds.has(value) ? 'reference' : value;
      kinds.add(Object.hasOwn(hints, kind) ? kind as keyof typeof hints : 'protected');
    }
  }
  return [...kinds];
}

type ProtectionKind = ReturnType<typeof protectionKinds>[number];
const reason = (kind: ProtectionKind) => kind === 'reference' ? t('images.reason.protected') : t(`images.reason.${kind}`);
export const protectionTitle = (item: ManagedImage) => protectionKinds(item).map(reason).join(' · ');

export function ImageProtection({ item }: { item: ManagedImage }) {
  return <ul className="image-protection-list">{protectionKinds(item).map(kind => <li key={kind}>
    <strong>{reason(kind)}</strong>
    <div>{t(`images.help.${kind === 'protected' ? 'refresh' : hints[kind]}`)}</div>
  </li>)}</ul>;
}

export function ManagedImageUsage({ item }: { item: ManagedImage }) {
  const profiles = item.uses.filter(use => use.kind === 'profile');
  const latest = item.uses.some(use => use.kind === 'catalog');
  const protectedImage = Boolean(item.blockers.length);
  const profileLinks = <div className="image-profile-links">{profiles.map(profile => <a href={'#/admin/profiles?profile=' + encodeURIComponent(profile.id)} key={profile.id} title={profile.name}><Icon name="phone" size={13}/><span>{profile.name}</span></a>)}</div>;
  return <div className="image-usage">
    <div className="image-status-line">
      <span className={'image-status ' + (protectedImage ? 'is-protected' : latest ? 'is-current' : item.uses.length ? 'is-linked' : 'is-unused')} title={protectedImage ? protectionTitle(item) : undefined}>
        {protectedImage ? <Icon name="shield" size={13} /> : latest ? <Icon name="check" size={13} /> : null}
        {protectedImage ? t('images.protected') : latest ? t('images.latest') : item.uses.length ? t('images.inUse') : t('images.unused')}
      </span>
      {protectedImage && latest && <span className="image-current-label">{t('images.latest')}</span>}
    </div>
    {profiles.length > 1 ? <ImageProfileDisclosure count={profiles.length}>{profileLinks}</ImageProfileDisclosure> : profiles.length > 0 && profileLinks}
    {protectedImage && <details className="image-protection-details"><summary>{t('images.protectionReasons')}<Icon name="chevronDown" size={13} /></summary><ImageProtection item={item}/></details>}
  </div>;
}
