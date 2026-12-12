import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';
import { DEVICE_KINDS, DEVICE_CAPABILITIES, devicePlatform, type DeviceKind, type DevicePlatform, type DeviceCapability } from './generated/device-contract.js';

export type ResourceSelector = {
  kind: DeviceKind; platform?: DevicePlatform; hostId?: string; deviceId?: string; profileId?: string;
  browserName?: 'chromium' | 'chrome' | 'firefox' | 'edge'; browserVersion?: string; browserProfile?: string;
  osVersion?: string; model?: string; deviceType?: 'mobile' | 'tv' | 'wear' | 'automotive' | 'desktop';
  iosLightweight?: boolean;
  capabilities?: DeviceCapability[];
};
const keys = ['kind', 'platform', 'hostId', 'deviceId', 'profileId', 'browserName', 'browserVersion', 'browserProfile', 'osVersion', 'model', 'deviceType', 'capabilities', 'iosLightweight'];
const invalid = () => new ApiError(400, 'invalid_resource_selector', uiMessage('error.invalid'));

/** Fixed property order and sorted capabilities make semantic retries byte-stable. */
export function parseResourceSelector(value: unknown): ResourceSelector {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !keys.includes(key)) || !(DEVICE_KINDS as readonly unknown[]).includes(input.kind)) throw invalid();
  const result: ResourceSelector = { kind: input.kind as DeviceKind };
  if (input.platform !== undefined && input.platform !== devicePlatform(result.kind)) throw invalid();
  // Platform is implied by kind, including when omitted by the caller.
  result.platform = devicePlatform(result.kind)!;
  for (const key of ['hostId', 'deviceId', 'profileId', 'browserName', 'browserVersion', 'browserProfile', 'osVersion', 'model', 'deviceType'] as const) {
    if (input[key] === undefined) continue;
    const text = input[key];
    if (typeof text !== 'string' || !text.trim() || text.length > 100 || /[\x00-\x1f\x7f]/.test(text)) throw invalid();
    Object.assign(result, { [key]: text.trim() });
  }
  if (result.deviceId && (!result.hostId || result.kind === 'emulator')) throw invalid();
  if (result.profileId && result.kind !== 'emulator') throw invalid();
  if (result.kind !== 'browser' && (result.browserName || result.browserVersion || result.browserProfile)) throw invalid();
  if (result.browserName && !['chromium', 'chrome', 'firefox', 'edge'].includes(result.browserName)) throw invalid();
  if (result.deviceType && !['mobile', 'tv', 'wear', 'automotive', 'desktop'].includes(result.deviceType)) throw invalid();
  if (input.iosLightweight !== undefined) {
    if (result.kind !== 'ios-simulator' || typeof input.iosLightweight !== 'boolean') throw invalid();
    if (input.iosLightweight) result.iosLightweight = true;
  }
  if (input.capabilities !== undefined) {
    if (!Array.isArray(input.capabilities) || input.capabilities.length > DEVICE_CAPABILITIES.length ||
        input.capabilities.some(cap => !(DEVICE_CAPABILITIES as readonly unknown[]).includes(cap)) ||
        new Set(input.capabilities).size !== input.capabilities.length) throw invalid();
    if (input.capabilities.length) result.capabilities = [...input.capabilities].sort() as DeviceCapability[];
  }
  return result;
}

export function matchesResourceSelector(resource: ResourceSelector, selector: ResourceSelector): boolean {
  return Object.entries(selector).every(([key, value]) => key === 'capabilities'
    ? (value as DeviceCapability[]).every(cap => resource.capabilities?.includes(cap))
    : resource[key as keyof ResourceSelector] === value);
}
