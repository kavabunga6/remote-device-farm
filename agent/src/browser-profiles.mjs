const invalid = name => { throw new Error(`browser_config_${name}`); };
const names = new Set(['chromium', 'chrome', 'firefox', 'edge']);
const component = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const reference = new RegExp(`^(?:[a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]+)?/)?${component}(?:/${component})*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`);

/** Operator configuration only. Never normalize profiles from session parameters. */
export function normalizeBrowserProfiles(raw, { image, slots } = {}) {
  if (raw !== undefined && (image !== undefined || slots !== undefined)) invalid('profiles_legacy_conflict');
  let profiles;
  if (raw === undefined) {
    profiles = [{ id: 'chromium', browserName: 'chromium', image, slots: Number(slots ?? 1) }];
  } else {
    try { profiles = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { invalid('profiles'); }
  }
  if (!Array.isArray(profiles) || profiles.length < 1 || profiles.length > 16) invalid('profiles');
  const ids = new Set();
  let total = 0;
  return Object.freeze(profiles.map(profile => {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile) ||
        Object.keys(profile).some(key => !['id', 'browserName', 'browserVersion', 'image', 'slots'].includes(key))) invalid('profile');
    const { id, browserName, browserVersion, image, slots } = profile;
    if (typeof id !== 'string' || id.length > 40 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || ids.has(id)) invalid('profile_id');
    ids.add(id);
    if (!names.has(browserName)) invalid('profile_browser_name');
    if (browserVersion !== undefined && (typeof browserVersion !== 'string' ||
        !/^[\x21-\x7e]{1,100}$/.test(browserVersion) || /[*?]/.test(browserVersion))) invalid('profile_browser_version');
    if (!Number.isInteger(slots) || slots < 1 || slots > 16 || (total += slots) > 16) invalid('slots');
    if (typeof image !== 'string' || image.length > 300 || !reference.test(image) ||
        (!/@sha256:[a-f0-9]{64}$/.test(image) && !/:[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(image)) || /:latest(?:@|$)/i.test(image)) invalid('pinned_image_required');
    return Object.freeze({ id, browserName, ...(browserVersion === undefined ? {} : { browserVersion }), image, slots });
  }));
}

export function browserProfileSlots(profiles) {
  return Object.freeze(normalizeBrowserProfiles(profiles).flatMap(profile =>
    Array.from({ length: profile.slots }, (_, index) => Object.freeze({
      id: `${profile.id}-${index + 1}`, browserName: profile.browserName,
      ...(profile.browserVersion === undefined ? {} : { browserVersion: profile.browserVersion }),
      image: profile.image, profileId: profile.id,
    }))));
}
