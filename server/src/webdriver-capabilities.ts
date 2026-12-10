import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import { parseLeaseTtlSeconds } from './session-lease.js';
import { parseResourceSelector, type ResourceSelector } from './resource-selector.js';
import { normalizeWebDriverCreate } from './webdriver-client-metadata.js';

const invalid = () => new ApiError(400, 'invalid_webdriver_capabilities', uiMessage('error.invalid'));
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export type WebDriverAlternative = {
  selector: ResourceSelector; capabilities: Record<string, unknown>; leaseTtlSeconds?: number; label?: string; queueTimeoutMs: number; recordVideo?: boolean;
};

/** W3C merge rejects duplicate keys; the worker remains responsible for launch/binary policy. */
export function parseWebDriverCapabilities(body: unknown): WebDriverAlternative[] {
  body = normalizeWebDriverCreate(body);
  if (!object(body) || Object.keys(body).some(key => key !== 'capabilities') || !object(body.capabilities)) throw invalid();
  const caps = body.capabilities;
  if (Object.keys(caps).some(key => !['alwaysMatch', 'firstMatch'].includes(key))) throw invalid();
  const always = caps.alwaysMatch === undefined ? {} : caps.alwaysMatch;
  const first = caps.firstMatch === undefined ? [{}] : caps.firstMatch;
  if (!object(always) || !Array.isArray(first) || first.length < 1 || first.length > 32) throw invalid();
  return first.map(item => {
    if (!object(item) || Object.keys(item).some(key => Object.hasOwn(always, key))) throw invalid();
    const merged = { ...always, ...item };
    const options = merged['rdf:options'] === undefined ? {} : merged['rdf:options'];
    if (!object(options) || Object.keys(options).some(key => !['hostId', 'deviceId', 'browserProfile', 'leaseTtlSeconds', 'label', 'queueTimeoutMs', 'recordVideo', 'osVersion'].includes(key))) throw invalid();
    if (options.recordVideo !== undefined && typeof options.recordVideo !== 'boolean') throw invalid();
    const safari = typeof merged.browserName === 'string' && merged.browserName.toLowerCase() === 'safari';
    if (options.osVersion !== undefined && (!safari || typeof options.osVersion !== 'string' || !/^\d{1,2}\.\d{1,2}(?:\.\d{1,2})?$/.test(options.osVersion))) throw invalid();
    const browserName = merged.browserName === 'MicrosoftEdge' ? 'edge' : merged.browserName;
    if (!safari && (typeof browserName !== 'string' || !['chrome', 'chromium', 'firefox', 'edge'].includes(browserName))) throw invalid();
    if (merged.browserVersion !== undefined && (typeof merged.browserVersion !== 'string' || !merged.browserVersion.trim() || merged.browserVersion.length > 100)) throw invalid();
    if (safari) {
      if (typeof merged.platformName !== 'string' || merged.platformName.toLowerCase() !== 'ios' ||
          options.browserProfile !== undefined || options.recordVideo === true ||
          Object.keys(merged).some(key => !['browserName','platformName','pageLoadStrategy','appium:automationName','rdf:options'].includes(key)) ||
          (merged.pageLoadStrategy !== undefined && merged.pageLoadStrategy !== 'normal') ||
          (merged['appium:automationName'] !== undefined && merged['appium:automationName'] !== 'XCUITest')) throw invalid();
      merged.browserName = 'Safari';
    } else if (merged.platformName !== undefined && (typeof merged.platformName !== 'string' || !['', 'linux', 'any'].includes(merged.platformName.toLowerCase()))) throw invalid();
    const selector = parseResourceSelector({ ...(safari ? { kind: 'ios-simulator' } : { kind: 'browser', browserName }),
      ...(merged.browserVersion === undefined ? {} : { browserVersion: merged.browserVersion }),
      ...(options.osVersion === undefined ? {} : { osVersion: options.osVersion }),
      ...Object.fromEntries(['hostId', 'deviceId', 'browserProfile'].filter(key => options[key] !== undefined).map(key => [key, options[key]])),
      capabilities: options.recordVideo === true ? ['webdriver', 'video'] : ['webdriver'] });
    const leaseTtlSeconds = parseLeaseTtlSeconds(options.leaseTtlSeconds);
    if (options.label !== undefined && (typeof options.label !== 'string' || options.label.length > 60 || /[\x00-\x1f\x7f]/.test(options.label))) throw invalid();
    const queueTimeoutMs = options.queueTimeoutMs === undefined ? 120_000 : options.queueTimeoutMs;
    if (typeof queueTimeoutMs !== 'number' || !Number.isInteger(queueTimeoutMs) || queueTimeoutMs < 1 ||
        queueTimeoutMs > (safari ? 60 * 60_000 : 300_000)) throw invalid();
    delete merged['rdf:options'];
    // Platform selects the provider. The provider pins the actual worker capabilities.
    delete merged.platformName;
    return { selector, capabilities: merged, leaseTtlSeconds, label: options.label as string | undefined, queueTimeoutMs,
      ...(options.recordVideo === undefined ? {} : { recordVideo: options.recordVideo as boolean }) };
  });
}
