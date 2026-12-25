import { ANDROID_HARDWARE, hardwareModel, mobileForm, type HardwareModelId } from './generated/android-hardware.js';

type Profile = Record<string, unknown>;

export function profileForm(row: Profile): 'phone' | 'tablet' | null {
  return (row.device_type ?? 'mobile') === 'mobile' ? mobileForm(row.device_model, row.resolution) : null;
}

// Offer only the farm's Android phone images. The agent also checks the actual image contract.
export function profileHardwareModels(row: Profile) {
  return row.device_type === 'mobile' && profileForm(row) === 'phone' && /(^|\/)rdf-emulator[:@]/.test(String(row.image))
    ? ANDROID_HARDWARE : [];
}

export function launchDisplay(row: Profile, id?: HardwareModelId) {
  const model = hardwareModel(id);
  if (model) return { model: model.id, form: model.form, resolution: model.resolution, density: model.density };
  const form = profileForm(row);
  return { ...(form ? { form } : {}), resolution: row.resolution ?? null };
}
