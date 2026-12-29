import type { PoolClient } from 'pg';
import type { LaunchOptions } from './launch-options.js';
import type { ProxyChoice } from './android-proxy.js';
import { ApiError, isUuid } from './http-common.js';
import { uiMessage } from './messages.js';

export type ProfileNetwork = 'direct' | 'offline' | { presetId: string };
export type NetworkSelection = { direct?: boolean; frozen?: boolean; choice?: ProxyChoice };

export function parseProfileNetwork(value: unknown): ProfileNetwork {
  if (value === 'direct' || value === 'offline') return value;
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 &&
      'presetId' in value && typeof value.presetId === 'string' && isUuid(value.presetId)) {
    return { presetId: value.presetId.toLowerCase() };
  }
  throw new ApiError(400, 'invalid_android_proxy', uiMessage('androidProxy.invalid'));
}

export function profileNetwork(row: Record<string, unknown>): ProfileNetwork {
  if (row.default_proxy_id != null) return parseProfileNetwork({ presetId: row.default_proxy_id });
  if (row.default_proxy_only === true) return 'offline';
  if (!Object.hasOwn(row, 'default_proxy_only') || row.default_proxy_only === false) return 'direct';
  throw new ApiError(409, 'invalid_android_proxy', uiMessage('androidProxy.invalid'));
}

export function networkValues(value: ProfileNetwork) {
  return [value !== 'direct', typeof value === 'object' ? value.presetId : null] as const;
}

export function profileNetworkError(error: unknown): never {
  if (error && typeof error === 'object' && 'code' in error && error.code === '23503' &&
      'constraint' in error && error.constraint === 'profiles_default_proxy_id_fkey') {
    throw new ApiError(409, 'android_proxy_missing', uiMessage('androidProxy.missing'));
  }
  throw error;
}

export async function presetExists(client: Pick<PoolClient, 'query'>, value: ProfileNetwork) {
  return typeof value !== 'object' || Boolean((await client.query(
    'SELECT 1 FROM android_proxy_presets WHERE id=$1', [value.presetId])).rowCount);
}

export function requestedNetwork(direct: boolean | undefined, options: LaunchOptions) {
  return direct ? 'direct' : options.proxyOnly ? 'isolated' : 'inherit';
}

// The profile row must be locked by the caller. A queued request or saved
// disk already has its own route. It cannot inherit a later profile edit.
export function selectNetwork(profile: Record<string, unknown>, options: LaunchOptions, selection: NetworkSelection = {}) {
  const value = profileNetwork(profile);
  const { direct, choice, frozen } = selection;
  if ((direct && (choice || options.proxyOnly)) || (choice && !options.proxyOnly)) {
    throw new ApiError(400, 'invalid_android_proxy', uiMessage('androidProxy.invalid'));
  }
  const inherit = !direct && !options.proxyOnly && !frozen;
  const preset = inherit && typeof value === 'object' ? value : undefined;
  const effective = inherit && value !== 'direct' ? { ...options, proxyOnly: true as const } : options;
  // A changed route needs the existing override permission even if the
  // explicit direct flag was stripped by the normal launch parser.
  let override = false;
  if (!inherit) {
    if (!effective.proxyOnly) override = value !== 'direct';
    else if (choice) override = typeof value !== 'object' || !('presetId' in choice) || choice.presetId.toLowerCase() !== value.presetId;
    else override = frozen ? value === 'direct' : value !== 'offline';
  }
  return { effective, preset, override };
}
