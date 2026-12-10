import { getLocale, t } from './i18n';

const kinds = { video: 'artifacts.kind.video', screenshot: 'ui.77a2f659d70e', log: 'artifacts.kind.log',
  report: 'artifacts.kind.report', trace: 'artifacts.kind.trace', har: 'artifacts.kind.har' } as const;

export function artifactKindLabel(kind: string): string {
  return t(Object.hasOwn(kinds, kind) ? kinds[kind as keyof typeof kinds] : 'ui.6d8e839d9f67');
}

export function artifactDate(value: string): { label: string; iso?: string } {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? { label: new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(date), iso: value }
    : { label: t('ui.6d8e839d9f67') };
}
