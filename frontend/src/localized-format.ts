import { getLocale, t } from './i18n';

const dateStyles = {
  timestamp: { dateStyle: 'medium', timeStyle: 'short' },
  compact: { dateStyle: 'short', timeStyle: 'short' },
  precise: { dateStyle: 'short', timeStyle: 'medium' },
  date: { dateStyle: 'short' },
  time: { timeStyle: 'short' },
  device: { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' },
  calendar: { day: 'numeric', month: 'short', year: 'numeric' },
  clock: { hour: '2-digit', minute: '2-digit', second: '2-digit' },
} satisfies Record<string, Intl.DateTimeFormatOptions>;
type DateStyle = keyof typeof dateStyles;

const formatters = new Map<DateStyle, Intl.DateTimeFormat>();
let locale: string | undefined;

export function dateFormatter(style: DateStyle) {
  const language = getLocale();
  if (locale !== language) {
    formatters.clear();
    locale = language;
  }
  let formatter = formatters.get(style);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(language, dateStyles[style]);
    formatters.set(style, formatter);
  }
  return formatter;
}

export function dateLabel(value?: string | Date | null, style: DateStyle = 'timestamp'): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : dateFormatter(style).format(date);
}

export function displayLabel(resolution: string, dpi?: number): string {
  return dpi ? t('display.summary', { resolution, dpi }) : resolution;
}
