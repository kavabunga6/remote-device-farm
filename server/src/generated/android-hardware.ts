// Generated from shared/android-hardware.ts by scripts/sync-device-contract.mjs.
export type AndroidDisplay = { width: number; height: number; dpi: number };

// Same bounds as the Android size and density controls. Persist literal values,
// not a model inferred from the number of pixels.
export const ANDROID_DISPLAY_LIMITS = {
  width: { min: 320, max: 4096 },
  height: { min: 320, max: 4096 },
  dpi: { min: 120, max: 640 },
} as const;

export function isAndroidDisplay(value: unknown): value is AndroidDisplay {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const display = value as Record<string, unknown>;
  return (['width', 'height', 'dpi'] as const).every(field => {
    const n = display[field];
    const { min, max } = ANDROID_DISPLAY_LIMITS[field];
    return Object.hasOwn(display, field) && typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
  });
}

/** Mirror the emulator image defaults when the profile does not specify a size. */
export function defaultAndroidDisplay(form: 'phone' | 'tablet', resolution: unknown): AndroidDisplay | undefined {
  const size = resolution ?? (form === 'phone' ? '1080x2400' : '2560x1600');
  if (typeof size !== 'string' || !/^[1-9]\d{2,3}x[1-9]\d{2,3}$/.test(size)) return;
  const [width, height] = size.split('x').map(Number);
  const display = { width, height, dpi: form === 'phone' ? 420 : 320 };
  return isAndroidDisplay(display) ? display : undefined;
}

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
