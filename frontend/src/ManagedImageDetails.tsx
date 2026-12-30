import { useRef, type ReactNode, type Ref } from 'react';
import { farmCacheReference } from '../../shared/image-cache-references.mjs';
import { t } from './i18n';
import { CacheTag, type TagAction } from './CacheTag';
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
  sharedRegistry: 'external', foreignAlias: 'foreignAlias', cacheChild: 'cacheChild', reference: 'reference',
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
const usesSharedXorg = (item: ManagedImage) => item.containerDetails?.some(entry => entry.sharedXorg);
type Container = NonNullable<ManagedImage['containerDetails']>[number];

export function containerTitle(entry: Container) {
  if (entry.sharedXorg) return t('images.reason.sharedXorg');
  if (entry.workload === 'emulator') return t('ui.e6033cd72f50');
  if (entry.workload === 'read-ahead') return t('images.reason.readAhead');
  if (entry.workload === 'image-validation') return t('ui.814d5c2acd76');
  return '';
}

function reason(item: ManagedImage, kind: ProtectionKind) {
  if (kind === 'container' && item.containerDetails?.length) {
    const titles = new Set(item.containerDetails.map(containerTitle));
    if (!titles.has('')) return [...titles].join(' · ');
  }
  return kind === 'reference' ? t('images.reason.protected') : t(`images.reason.${kind}`);
}
export const protectionTitle = (item: ManagedImage) => protectionKinds(item).map(kind => reason(item, kind)).join(' · ');

function protectionHelp(item: ManagedImage, kind: ProtectionKind) {
  if (kind === 'container' && usesSharedXorg(item)) return t('images.help.sharedXorg');
  if (kind === 'foreignAlias' && item.containers?.length) return t('images.help.containerAlias');
  return t(`images.help.${kind === 'protected' ? 'refresh' : hints[kind]}`);
}

// Avoid repeating the same repository's digest next to a named Docker tag.
function foreignAliases(item: ManagedImage) {
  const refs = [...new Set([...item.tags, ...(item.digests ?? [])])];
  const other = refs.filter(ref => !farmCacheReference(ref));
  const aliases = other.length ? other : refs;
  const named = new Set(aliases.filter(ref => !ref.includes('@')).map(tag => tag.slice(0, tag.lastIndexOf(':'))));
  return aliases.filter(ref => !ref.includes('@') || !named.has(ref.split('@')[0]));
}

function BlockerDetails({ item, kind, tagAction }: { item: ManagedImage; kind: ProtectionKind; tagAction?: TagAction }) {
  if (kind === 'cacheChild') return item.dependentIds?.map(id => <code key={id} dir="ltr">{id}</code>);
  if (kind === 'foreignAlias') return foreignAliases(item).map(ref =>
    <CacheTag key={ref} name={ref} action={item.tagRemoval?.tags.includes(ref) ? tagAction : undefined} />);
  if (kind === 'container') {
    const details = new Map(item.containerDetails?.map(entry => [entry.id, entry]));
    return item.containers?.map(id => {
      const entry = details.get(id);
      return <div key={id} className="image-container-ref">
        {entry && details.size > 1 && containerTitle(entry) && <span>{containerTitle(entry)}</span>}
        <code dir="ltr" title={id}>{entry?.name ? entry.name + ' · ' + id.slice(0, 12) : id}</code>
        {entry?.running && <span>{t('ui.0232a305412b')}</span>}
      </div>;
    });
  }
  if (!['session', 'queue', 'device', 'prewarm'].includes(kind)) return null;
  const ids = [...new Set(item.uses.filter(use => use.kind === kind).map(use => use.id))];
  return ids.map(id => <code key={id} dir="ltr">{id}</code>);
}

export function ImageProtection({ item, tagAction }: { item: ManagedImage; tagAction?: TagAction }) {
  return <ul className="image-protection-list">{protectionKinds(item).map(kind => <li key={kind}>
    <strong>{reason(item, kind)}</strong>
    <BlockerDetails item={item} kind={kind} tagAction={tagAction} />
    {!(kind === 'foreignAlias' && tagAction) && <div>{protectionHelp(item, kind)}</div>}
  </li>)}</ul>;
}

export function ImageUsageCells({ item, canDelete, disabled, onDelete, onUntag, children }: {
  item: ManagedImage; canDelete: boolean; disabled: boolean; onDelete: () => void; onUntag?: (tag: string) => void; children?: ReactNode;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const protectedImage = Boolean(item.blockers.length);
  const explain = Boolean(item.id && protectedImage);
  const tagAction = canDelete && onUntag && item.tagRemoval?.tags.length && item.blockers.length === 1
    && item.blockers[0] === 'foreignAlias' && !item.containers?.length && !item.uses.length
    ? { open: onUntag, disabled } : undefined;
  const name = item.package ?? imageKey(item);
  const reveal = () => {
    if (!details.current) return;
    details.current.open = true;
    details.current.querySelector('summary')?.focus();
    details.current.scrollIntoView({ block: 'nearest' });
  };
  return <>
    <td><ManagedImageUsage item={item} details={details} tagAction={tagAction} />{children}</td>
    {canDelete && <td className="image-action-cell">
      <button className={'icon-button ' + (protectedImage ? 'image-protection-button' : 'danger-icon')} type="button"
        title={protectedImage ? protectionTitle(item) : t('images.delete')}
        aria-label={explain ? t('images.protectionReasons') + ' · ' + name : t('images.deleteImage', { p0: name })}
        disabled={!explain && (disabled || protectedImage)} onClick={explain ? reveal : onDelete}>
        <Icon name={protectedImage ? 'shield' : 'trash'} size={17} />
      </button>
    </td>}
  </>;
}

function ManagedImageUsage({ item, details, tagAction }: { item: ManagedImage; details: Ref<HTMLDetailsElement>; tagAction?: TagAction }) {
  const profiles = item.uses.filter(use => use.kind === 'profile');
  const latest = item.uses.some(use => use.kind === 'catalog');
  const protectedImage = Boolean(item.blockers.length);
  const dockerReason = item.id && (item.blockers.includes('foreignAlias') || item.blockers.includes('container'));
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
    {protectedImage && <details ref={details} className="image-protection-details">
      <summary>
        {dockerReason && <span className="image-protection-preview">{protectionTitle(item)}</span>}
        <span className={dockerReason ? 'image-protection-open' : undefined}>{t('images.protectionReasons')}</span>
        <Icon name="chevronDown" size={13} />
      </summary>
      <ImageProtection item={item} tagAction={tagAction}/>
    </details>}
  </div>;
}
