import { randomUUID } from 'node:crypto';
import path from 'node:path';

export const WDA_RUNNER = 'WebDriverAgentRunner-Runner.app';

export function iosCacheDirectory(appiumHome, xcodeReport, driverVersion, arch = process.arch) {
  const build = /^Build version ([a-z0-9]+)$/im.exec(xcodeReport.trim())?.[1];
  if (!build || !/^[\w.-]+$/.test(driverVersion) || !['x64', 'arm64'].includes(arch)) return undefined;
  return path.join(appiumHome, 'rdf-simulator-cache', [build, driverVersion, arch].join('-'));
}

export function cleanTemplate(manifest, resource, devices, runtimeBuild) {
  if (!manifest || !runtimeBuild || manifest.runtimeBuild !== runtimeBuild || manifest.runtimeId !== resource.runtimeId ||
      manifest.deviceType !== resource.deviceType || !/^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/i.test(manifest.udid) ||
      !/^RDF Template [0-9a-f-]{36}$/i.test(manifest.name)) return undefined;
  const device = devices.find(item => item.udid.toUpperCase() === manifest.udid.toUpperCase());
  return device?.isAvailable === true && device.state === 'Shutdown' && device.name === manifest.name &&
    device.deviceTypeIdentifier === resource.deviceType && device.osVersion === resource.version ? device.udid : undefined;
}

export async function prepareTemplate(existing, resource, devices, runtimeBuild, { xcrun, settlePosterBoard, save }) {
  const cached = cleanTemplate(existing, resource, devices, runtimeBuild);
  const checkPosters = Number(resource.version.split('.')[0]) >= 27;
  if (cached && (!checkPosters || existing.posterBoardSettled)) return;

  // Upgrade a matching, shut-down template in place. Replacing its manifest
  // with a new UDID would orphan the old device in CoreSimulator.
  const name = cached ? existing.name : 'RDF Template ' + randomUUID();
  const udid = cached ?? xcrun('simctl', 'create', name, resource.deviceType, resource.runtimeId);
  try {
    try {
      xcrun('simctl', 'bootstatus', udid, '-b');
      if (checkPosters) await settlePosterBoard(udid);
    } finally {
      xcrun('simctl', 'shutdown', udid);
    }
    save({ name, udid, runtimeBuild, runtimeId: resource.runtimeId,
      deviceType: resource.deviceType, posterBoardSettled: checkPosters });
  } catch (error) {
    if (!cached) xcrun('simctl', 'delete', udid);
    throw error;
  }
}
