import { t } from './i18n';

export type BrowserMetadata = { browserName?: string; browserVersion?: string; browserProfile?: string };
export function browserLabel(resource: BrowserMetadata): string {
  const keys = { chromium: 'browser.engine.chromium', chrome: 'browser.engine.chrome', firefox: 'browser.engine.firefox', edge: 'browser.engine.edge' } as const;
  const key = Object.hasOwn(keys, resource.browserName ?? '') ? keys[resource.browserName as keyof typeof keys] : 'devices.kind.browser';
  return [t(key), resource.browserVersion, resource.browserProfile].filter(Boolean).join(' / ');
}
