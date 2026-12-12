import { DEVICE_CAPABILITIES, type DeviceCapability, type DeviceDescriptor } from './generated/device-contract';
import { t } from './i18n';
import { withRequestDeadline } from './request-deadline';
import { ApiError } from './api';

export type ResourceKind = 'emulator' | 'usb-android' | 'browser' | 'ios-simulator';
type Requirements = { platform?: 'android' | 'web' | 'ios'; hostId?: string; deviceId?: string;
  osVersion?: string; model?: string; deviceType?: string; capabilities?: DeviceCapability[] };
export type ResourceSelector = Requirements & (
  { kind: 'emulator'; profileId?: string } |
  { kind: 'browser'; browserName?: string; browserVersion?: string; browserProfile?: string } |
  { kind: 'usb-android' } | { kind: 'ios-simulator'; iosLightweight?: boolean });
export interface Resource {
  id: string; kind: ResourceKind; platform: 'android' | 'web' | 'ios'; hostId: string;
  deviceId?: string; profileId?: string; name: string; state: string; capabilities: DeviceCapability[];
  model?: string; osVersion?: string; deviceType?: string; browserName?: string;
  browserVersion?: string; browserProfile?: string; selector: ResourceSelector;
  runtimeStatus?: DeviceDescriptor['runtimeStatus'];
  runtimeInstallGiB?: number;
  supportsLightweight?: boolean;
  diskSpaceBlocked?: boolean;
}
export interface ResourceRequest {
  id: string; state: 'waiting' | 'assigning' | 'assigned' | 'cancelled' | 'expired';
  selector: ResourceSelector; resourceKind: ResourceKind; sessionId?: string | null; sessionState?: string | null;
  label?: string; createdAt: string; expiresAt: string; position?: number; error?: unknown;
}
export type ResourceRequestInput = { selector: ResourceSelector; label?: string; leaseTtlSeconds?: number };
const kinds: ResourceKind[] = ['emulator', 'usb-android', 'browser', 'ios-simulator'];
const common = ['kind', 'platform', 'hostId', 'deviceId', 'osVersion', 'model', 'deviceType', 'capabilities'];

// Do not forward arbitrary catalogue/provider properties into the strict selector API.
export function parseSelector(value: unknown): ResourceSelector {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(t('resources.failed'));
  const data = value as Record<string, unknown>;
  if (!kinds.includes(data.kind as ResourceKind)) throw new Error(t('resources.failed'));
  const allowed = [...common, ...(data.kind === 'browser' ? ['browserName', 'browserVersion', 'browserProfile'] : data.kind === 'emulator' ? ['profileId'] : [])];
  for (const [key, item] of Object.entries(data)) {
    if (key === 'iosLightweight' && data.kind === 'ios-simulator' && typeof item === 'boolean') continue;
    if (!allowed.includes(key) || (key === 'capabilities' ? !Array.isArray(item) || item.some(cap => !(DEVICE_CAPABILITIES as readonly unknown[]).includes(cap)) : typeof item !== 'string' || !item)) throw new Error(t('resources.failed'));
  }
  if (data.deviceId && !data.hostId || data.platform && data.platform !== (data.kind === 'browser' ? 'web' : data.kind === 'ios-simulator' ? 'ios' : 'android')) throw new Error(t('resources.failed'));
  return data as ResourceSelector;
}

export function parseRequest(value: unknown): ResourceRequest {
  const request = value as ResourceRequest;
  if (!request || typeof request.id !== 'string' || !request.id || !['waiting', 'assigning', 'assigned', 'cancelled', 'expired'].includes(request.state)
    || !kinds.includes(request.resourceKind) || typeof request.createdAt !== 'string' || typeof request.expiresAt !== 'string'
    || request.sessionId != null && typeof request.sessionId !== 'string') throw new Error(t('resources.failed'));
  const selector = parseSelector(request.selector);
  if (selector.kind !== request.resourceKind) throw new Error(t('resources.failed'));
  return { ...request, selector, error: undefined };
}

async function call(path: string, options: RequestInit = {}): Promise<unknown> {
  return withRequestDeadline(async signal => {
    const response = await fetch('/api' + path, { credentials: 'include', cache: 'no-store', ...options, signal });
    if (response.status === 401) window.dispatchEvent(new Event('rdf:unauthorized'));
    const body = await response.json().catch(() => null);
    signal.throwIfAborted();
    // An assignment winning DELETE is a successful recovery, never a lost session.
    if (!response.ok && !(options.method === 'DELETE' && response.status === 409 && ['assigned', 'assigning'].includes(body?.request?.state))) throw new ApiError(t('resources.failed'), response.status);
    return body;
  }, { signal: options.signal, timeoutMs: 20_000 });
}
const requestReply = (body: unknown) => parseRequest((body as { request?: unknown } | null)?.request);
export const resourceApi = {
  async catalogue(signal: AbortSignal): Promise<Resource[]> {
    const resources = new Map<string, Resource>(), cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      signal.throwIfAborted();
      const body = await call('/resources' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), { signal }) as {
        resources?: Resource[]; nextCursor?: string | null; truncated?: boolean;
      } | null;
      if (!Array.isArray(body?.resources) || body.truncated !== undefined && typeof body.truncated !== 'boolean'
        || body.nextCursor != null && (typeof body.nextCursor !== 'string' || !body.nextCursor.trim())
        || body.truncated && !body.nextCursor) throw new Error(t('resources.failed'));
      for (const resource of body.resources.filter(resource => kinds.includes(resource.kind))) {
        const selector = parseSelector(resource.selector);
        if (!resource.id || typeof resource.name !== 'string' || !resource.hostId || selector.kind !== resource.kind || typeof resource.state !== 'string') throw new Error(t('resources.failed'));
        resources.set(resource.id, { ...resource, selector });
      }
      cursor = body.nextCursor ?? undefined;
      if (cursor) {
        if (cursors.has(cursor)) throw new Error(t('resources.failed'));
        cursors.add(cursor);
      }
    } while (cursor);
    return [...resources.values()];
  },
  async create(input: ResourceRequestInput, key: string, signal: AbortSignal) {
    return requestReply(await call('/resource-requests', { method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ ...input, selector: parseSelector(input.selector) }) }));
  },
  async list(signal: AbortSignal): Promise<{ requests: ResourceRequest[] }> {
    const body = await call('/resource-requests', { signal }) as { requests: unknown[] };
    if (!Array.isArray(body?.requests)) throw new Error(t('resources.failed'));
    return { requests: body.requests.map(parseRequest) };
  },
  async get(id: string, signal: AbortSignal) { return requestReply(await call('/resource-requests/' + encodeURIComponent(id), { signal })); },
  async cancel(id: string, signal: AbortSignal) { return requestReply(await call('/resource-requests/' + encodeURIComponent(id), { method: 'DELETE', signal })); },
};

export function requestIdentity() {
  let previous = '', key = '';
  return (selector: ResourceSelector) => {
    const next = JSON.stringify(Object.entries(parseSelector(selector)).sort(([a], [b]) => a.localeCompare(b)));
    if (next !== previous) { previous = next; key = crypto.randomUUID(); }
    return key;
  };
}
