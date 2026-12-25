// Generated from shared/android-hardware.ts by scripts/sync-device-contract.mjs.
// Stable identifiers are persisted in launch snapshots. Assign a new id for a different geometry.
export const ANDROID_HARDWARE = [
  { id: 'phone-hd',  form: 'phone', resolution: '720x1600',  density: 320 },
  { id: 'phone-fhd', form: 'phone', resolution: '1080x2400', density: 420 },
  { id: 'phone-qhd', form: 'phone', resolution: '1440x3200', density: 560 },
] as const;

export type HardwareModelId = typeof ANDROID_HARDWARE[number]['id'];

export function hardwareModel(id: unknown) {
  return ANDROID_HARDWARE.find(model => model.id === id);
}

/** Catalog profiles already carry Phone/Tablet. Use the old size rule only for unspecified forms. */
export function mobileForm(deviceModel: unknown, resolution: unknown): 'phone' | 'tablet' {
  const name = String(deviceModel ?? '').trim().toLowerCase();
  if (name === 'tablet' || name === 'phone') return name;
  const model = hardwareModel(name);
  if (model) return model.form;
  const match = /^(\d+)x(\d+)$/.exec(String(resolution ?? ''));
  if (!match) return 'phone';
  const width = Number(match[1]), height = Number(match[2]);
  const portrait = Math.min(width, height) + 'x' + Math.max(width, height);
  return ANDROID_HARDWARE.find(item => item.resolution === portrait)?.form
    ?? (Math.min(width, height) >= 1200 ? 'tablet' : 'phone');
}
