import {
  ANDROID_HARDWARE, defaultAndroidDisplay, hardwareModel, mobileForm, type AndroidDisplay, type HardwareModelId,
} from './generated/android-hardware.js';

type Profile = Record<string, unknown>;

export function profileForm(row: Profile): 'phone' | 'tablet' | null {
  return (row.device_type ?? 'mobile') === 'mobile' ? mobileForm(row.device_model, row.resolution) : null;
}

// The agent also checks the actual image contract before starting the container.
function isMobileImage(row: Profile) {
  return row.device_type === 'mobile' && /(^|\/)rdf-emulator[:@]/.test(String(row.image));
}

export function profileHardwareModels(row: Profile) {
  return isMobileImage(row) && profileForm(row) === 'phone' ? ANDROID_HARDWARE : [];
}

export function profileDisplayDefaults(row: Profile) {
  const form = profileForm(row);
  return form && isMobileImage(row) ? defaultAndroidDisplay(form, row.resolution) : undefined;
}

export function launchDisplay(row: Profile, id?: HardwareModelId, display?: AndroidDisplay) {
  // Always derive the form from the stored profile, not the override.
  if (display) return {
    customDisplay: true, form: profileForm(row), resolution: display.width + 'x' + display.height, density: display.dpi,
  };
  const model = hardwareModel(id);
  if (model) return { model: model.id, form: model.form, resolution: model.resolution, density: model.density };
  const form = profileForm(row);
  return { ...(form ? { form } : {}), resolution: row.resolution ?? null };
}
