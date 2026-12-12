import { appendFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const maxArchive = 256 * 1024 * 1024;
const transferId = /^[a-f0-9-]{36}$/;

// Mutating calls run on the lease's serial command queue. The private Appium
// directory is removed during verified cleanup, including after an interrupted upload.
export async function iosAppCommand(entry, action, params, signal, runtime) {
  entry.installedApps ??= new Map();
  if (action === 'ios-app-list') return { bundleIds: [...entry.installedApps.keys()] };
  if (entry.driverClient !== 'device' || (!entry.nativeManual && (!entry.backendSession || entry.driverFailed)) || entry.driverEnded)
    throw new Error('Manual device control required');
  if (action === 'ios-app-launch') {
    const app = entry.installedApps.get(params.bundleId);
    if (!app) throw new Error('Unknown application');
    await runtime.launchApp(entry.slot, app.bundleId, signal);
    return { bundleId: app.bundleId };
  }
  if (!transferId.test(params.id)) throw new Error('Invalid upload');
  if (action === 'ios-app-begin') {
    if (entry.appUpload && Date.now() - entry.appUpload.updated > 60000) {
      await rm(entry.appUpload.dir, { recursive: true, force: true });
      entry.appUpload = null;
    }
    if (entry.appUpload || (!params.incident && entry.installedApps.size >= 32)) throw new Error('Application upload unavailable');
    const dir = await mkdtemp(join(entry.handle.dir, 'build-'));
    entry.appUpload = { id: params.id, incident: params.incident, dir, file: join(dir, 'build.zip'), size: 0, updated: Date.now() };
    return {};
  }
  const upload = entry.appUpload;
  if (!upload || params.id !== upload.id) throw new Error('Unknown upload');
  if (action === 'ios-app-chunk') {
    if (params.offset !== upload.size || typeof params.data !== 'string' || params.data.length > 700000)
      throw new Error('Invalid chunk');
    const bytes = Buffer.from(params.data, 'base64');
    if (!bytes.length || bytes.toString('base64') !== params.data || upload.size + bytes.length > maxArchive) throw new Error('Invalid size');
    await appendFile(upload.file, bytes, { mode: 0o600, signal });
    upload.size += bytes.length; upload.updated = Date.now();
    return {};
  }
  try {
    if (action === 'ios-app-abort') return {};
    if (action !== 'ios-app-install' || !upload.size || params.size !== upload.size) throw new Error('Incomplete upload');
    const dest = join(upload.dir, 'unpacked');
    await mkdir(dest, { mode: 0o700 });
    if (upload.incident) {
      return await runtime.crashes(entry, upload.incident, signal, { zip: upload.file, dest });
    }
    const installedAt = Date.now();
    const app = await runtime.installApp(entry.slot, upload.file, dest, signal);
    entry.installedApps.set(app.bundleId, app);
    if (app.containerId) {
      const installs = entry.crashInstalls ??= new Map();
      const previous = installs.get(app.containerId);
      installs.set(app.containerId, { ...app, installedAt: previous?.installedAt ?? installedAt });
      if (installs.size > 128) installs.delete(installs.keys().next().value);
    }
    return { bundleId: app.bundleId };
  } finally { await rm(upload.dir, { recursive: true, force: true }); entry.appUpload = null; }
}
