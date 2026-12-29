import { memo } from 'react';
import { TranslatedText } from './TranslatedText';
import { t, type Language } from './i18n';
import { Icon } from './icons';
import { catalogBuild } from './build-jobs';
import { buildError } from './build-labels';
import { catalogDisplay } from './catalog-images';
import { BuildCancelButton, BuildProgress, BuildStatus } from './BuildJobControls';
import { BuildJobDetails } from './BuildJobDetails';
import type { BuildJob, CatalogImage } from './images-api';

type BuildDetails = {
  job: BuildJob;
  builderId: string;
  awaitingCatalog: boolean;
  checking: boolean;
  cancelling: boolean;
  unconfirmed: boolean;
  now: number;
  expanded: boolean;
  queuePosition: number;
  cancel: () => void;
  setExpanded: (jobId: string | null) => void;
};

type Props = {
  image: CatalogImage;
  language: Language;
  address: string | null;
  busy: boolean;
  canBuild: boolean;
  selected: boolean;
  toggle: (name: string) => void;
  apply: (image: CatalogImage) => void;
  copyCatalogValue: (value: string, reference?: boolean) => void;
  build?: BuildDetails;
};

// Rows without jobs stay unchanged as the build clock ticks. Language is an
// explicit input so memoization never retains labels from a previous locale.
export const CatalogImageRow = memo(function CatalogImageRow({
  image, address, busy, canBuild, selected, toggle, apply, copyCatalogValue, build,
}: Props) {
  const { name, tag, device, description } = catalogDisplay(image);
  const job = build?.job;
  const checking = build?.checking ?? false;
  const { state, active, statusJob, historyOnly, needsProfile, disabledProfiles, reference } =
    catalogBuild(image, job, address, checking);
  const cancelling = active && !!build?.cancelling;
  const guidance = !build?.awaitingCatalog && !image.built && historyOnly ? t('catalog.buildHistoryOnly')
    : needsProfile ? t(reference ? 'catalog.noLinkedProfiles' : 'catalog.noLinkedProfilesFallback')
      : disabledProfiles.length ? t('catalog.disabledProfiles') : undefined;

  return <li className="emulator-catalog-item" data-state={cancelling ? 'cancelling' : state}>
    <label className="emulator-catalog-check">
      <input type="checkbox" checked={selected} disabled={!canBuild || busy || !address || active || checking}
        onChange={() => toggle(image.package)} aria-label={t('copy.EmulatorCatalogDialog.8d29790d', { p0: name })}/>
    </label>
    <div className="emulator-catalog-main">
      <strong>{name}</strong>
      <div className="emulator-catalog-badges">
        <span><TranslatedText message="copy.EmulatorCatalogDialog.34d6a376" values={{ p0: image.api, p1: image.minor != null ? '.' + image.minor : '' }} /></span>
        <span>{image.abi}</span><span>{device}</span><span>{tag}</span>
      </div>
      <p className="emulator-catalog-variant">{description}</p>
      <div className="emulator-catalog-package">
        <code>{image.package}</code>
        <button type="button" className="icon-button" aria-label={t('copy.EmulatorCatalogDialog.c50eab14', { p0: image.package })}
          onClick={() => copyCatalogValue(image.package)}><Icon name="copy" size={15}/></button>
      </div>
      {statusJob && !cancelling && <BuildProgress job={statusJob}/>}
      {job?.state === 'failed' && <p className="emulator-catalog-error">{buildError(job)}</p>}
    </div>
    <div className="emulator-catalog-status">
      {checking ? <span className="emulator-catalog-state" role="status">{t('ui.7186985a1acb')}</span>
        : <BuildStatus job={statusJob} pending={cancelling} unconfirmed={!!build?.unconfirmed} built={image.built} validated={image.validated}/>}
      {(job?.state === 'cancelled' || job?.state === 'failed') && image.built && <small>{t('ui.cb6685e38d42')}</small>}
      {build && active && <BuildCancelButton job={build.job} name={name} pending={cancelling} disabled={busy} onCancel={build.cancel}/>}
      {image.built && image.updateAvailable && <button type="button" className="button outline small"
        disabled={busy || !canBuild} onClick={() => apply(image)}>{t('ui.2a8ae5e346cb')}</button>}
      {image.built && <small>
        {image.sizeMb ? t('copy.EmulatorCatalogDialog.7351fbac', { p0: Math.round(image.sizeMb / 102.4) / 10 }) : ''}
        {image.profiles.length ? t('copy.EmulatorCatalogDialog.26cf8465', { p0: image.profiles.length }) : t('ui.b7b19eedd07d')}
      </small>}
    </div>
    {guidance && <div className="emulator-catalog-guidance">
      <p>{guidance}</p>
      {disabledProfiles.map(profile => <p key={profile.id}>{profile.name} <bdi>({profile.id})</bdi></p>)}
      {reference && <div className="emulator-catalog-package">
        <code dir="ltr">{reference}</code>
        <button type="button" className="icon-button" aria-label={t('images.copyFull')} title={t('images.copyFull')}
          onClick={() => void copyCatalogValue(reference, true)}><Icon name="copy" size={15}/></button>
      </div>}
    </div>}
    {build && <BuildJobDetails key={build.job.id} job={build.job} historyOnly={historyOnly} builderId={build.builderId}
      now={build.now} unconfirmed={build.unconfirmed} expanded={build.expanded} queuePosition={build.queuePosition}
      onExpanded={open => build.setExpanded(open ? build.job.id : null)}/>}
  </li>;
});
