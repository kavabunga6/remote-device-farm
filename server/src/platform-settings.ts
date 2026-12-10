import type { Pool } from 'pg';
import { devicePlatform, type DeviceKind, type DevicePlatform } from './generated/device-contract.js';
import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';

export async function enabledPlatforms(db: Pick<Pool, 'query'>, lock = false): Promise<DevicePlatform[]> {
  const { rows } = await db.query('SELECT enabled_platforms FROM launch_settings WHERE id=true' + (lock ? ' FOR SHARE' : ''));
  return rows[0].enabled_platforms;
}

export async function assertPlatformEnabled(db: Pick<Pool, 'query'>, kind: DeviceKind) {
  const platform = devicePlatform(kind);
  if (!platform || !(await enabledPlatforms(db, true)).includes(platform))
    throw new ApiError(409, 'platform_disabled', uiMessage('launch.platformDisabled'));
}
