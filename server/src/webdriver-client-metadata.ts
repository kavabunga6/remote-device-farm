import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';

const invalid = () => new ApiError(400, 'invalid_webdriver_capabilities', uiMessage('error.invalid'));
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const remoteUrl = 'se:remoteUrl';

function validateRemoteUrl(value: unknown): void {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 2048 || !/^https?:\/\//i.test(value) ||
      /[\p{Cc}\p{Cf}\s\\]/u.test(value) || /%(?:0[0-9a-f]|1[0-9a-f]|20|7f)/i.test(value) || /[?#]/.test(value)) throw invalid();
  try {
    const url = new URL(value);
    const authority = value.slice(value.indexOf('//') + 2).split('/')[0]!;
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || authority.includes('@') ||
        url.search || url.hash || url.port === '0') throw invalid();
  } catch { throw invalid(); }
}

/** Selenium transport metadata has no routing or driver authority. Never forward its value. */
export function normalizeWebDriverCreate(body: unknown): unknown {
  if (!object(body) || Object.keys(body).some(key => key !== 'capabilities') || !object(body.capabilities)) throw invalid();
  const caps = body.capabilities;
  if (Object.keys(caps).some(key => !['alwaysMatch', 'firstMatch'].includes(key))) throw invalid();
  const always = caps.alwaysMatch === undefined ? {} : caps.alwaysMatch;
  const first = caps.firstMatch === undefined ? [{}] : caps.firstMatch;
  if (!object(always) || !Array.isArray(first) || first.length < 1 || first.length > 32) throw invalid();
  for (const alternative of first) {
    if (!object(alternative) || Object.keys(alternative).some(key => Object.hasOwn(always, key))) throw invalid();
  }
  let changed = false;
  const strip = (capabilities: Record<string, unknown>) => {
    if (!Object.hasOwn(capabilities, remoteUrl)) return capabilities;
    validateRemoteUrl(capabilities[remoteUrl]); changed = true;
    return Object.fromEntries(Object.entries(capabilities).filter(([key]) => key !== remoteUrl));
  };
  const normalizedAlways = strip(always);
  const normalizedFirst = first.map(alternative => strip(alternative as Record<string, unknown>));
  return changed ? { ...body, capabilities: { ...caps,
    ...(caps.alwaysMatch === undefined ? {} : { alwaysMatch: normalizedAlways }),
    ...(caps.firstMatch === undefined ? {} : { firstMatch: normalizedFirst }) } } : body;
}
