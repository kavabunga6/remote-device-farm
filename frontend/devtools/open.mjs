export function relayLocation(location) {
  if (location.protocol !== 'https:' || location.search || !location.hash?.startsWith('#')) throw new Error('invalid_devtools_bootstrap');
  let value;
  try { value = decodeURIComponent(location.hash.slice(1)); } catch { throw new Error('invalid_devtools_bootstrap'); }
  if (!/^\/api\/sessions\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/devtools\?ticket=[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('invalid_devtools_bootstrap');
  const target = new URL(value, location.origin);
  if (target.origin !== location.origin) throw new Error('invalid_devtools_bootstrap');
  return location.pathname + '?wss=' + encodeURIComponent(location.host + value);
}

export async function boot(location, history, load, storage) {
  const target = relayLocation(location);
  // Replace, never navigate: the ticket fragment never causes a network request or redirect.
  history.replaceState(null, '', target);
  // Official hosted preference, read by ScreencastApp before its first render.
  // The farm already provides the native screen; do not duplicate it inside DevTools.
  storage.setItem('screencast-enabled', 'false');
  await load();
}

if (typeof window !== 'undefined') {
  boot(window.location, window.history, () => import('./entrypoints/inspector/inspector.js'), window.localStorage).catch(() => {
    document.body.replaceChildren();
  });
}
