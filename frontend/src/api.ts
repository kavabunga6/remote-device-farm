import { accountApi } from './account-api';
import { hostsApi } from './hosts-api';
import { profilesApi } from './profiles-api';
import { adbApi } from './adb-api';
import { sessionsApi } from './sessions-api';

export * from './api-request';
export type * from './account-api';
export type * from './hosts-api';
export type * from './profiles-api';
export type * from './adb-api';
export type * from './sessions-api';

export const api = {
  ...accountApi,
  ...hostsApi,
  ...profilesApi,
  ...adbApi,
  ...sessionsApi,
};
