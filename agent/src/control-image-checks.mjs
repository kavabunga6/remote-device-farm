import { setTimeout as delay } from 'node:timers/promises';
import { diagnostic } from './diagnostics.mjs';
import { eligibleImage, readAndroidImage } from './android-readahead.mjs';
import { ImageCheckDeferred, IMAGE_CHECK_VERSION } from './emulator-image-validation.mjs';

async function checkProfiles(control, image, { entry, profiles, signal, onLine }, host) {
  const checkedProfiles = [];
  for (const profile of profiles.length ? profiles : [undefined]) {
    const source = checkedProfiles[0]?.imageId ?? image;
    checkedProfiles.push(await control.imageValidator.run(source, { entry, profile, signal, onLine }));
  }
  const checks = { off: checkedProfiles[0] };
  const imageId = checks.off.imageId;
  const options = { entry, profile: profiles[0], signal, onLine };
  if (host.nvidiaRuntime) checks.nvidia = await control.imageValidator.run(imageId, { ...options, mode: 'nvidia' });
  if (host.driGpu) checks.dri = await control.imageValidator.run(imageId, { ...options, mode: 'dri' });
  return { version: IMAGE_CHECK_VERSION, builderHostId: control.config.agentId, imageId, checks, profiles: checkedProfiles };
}

// Admission shares the start queue. The check yields to real sessions.
export async function verifyArtifact(control, image, { entry, profiles = [], signal, onLine }) {
  while (true) {
    signal?.throwIfAborted();
    const host = await control.hostInfo();
    if (!host.kvm) throw new Error(diagnostic('agent-control.60e2d62b90'));
    const capacity = await control.capacity();
    const requiredMb = Math.max(entry.device === 'wear' ? 6144 : 8192,
      ...profiles.map(profile => Number(profile.resources?.memoryMb || 0) + 2048));
    if (control.preparing.size || capacity.occupied.length || capacity.host.memoryAvailableMb < requiredMb) {
      onLine(diagnostic('agent-control.waitingForIdleBuilder'));
      await delay(5000, undefined, { signal });
      continue;
    }
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    // Share admission serialization with session starts. Return the test promise
    // in a wrapper so the queue protects admission, without blocking a user for
    // the entire Android boot. A new start aborts the test and waits for cleanup.
    const admitted = control.startQueue.catch(() => {}).then(() => {
      if (control.preparing.size || control.imageCheckFlight) throw new ImageCheckDeferred();
      control.imageCheckController = controller;
      const flight = checkProfiles(control, image, { entry, profiles, signal: combined, onLine }, host);
      control.imageCheckFlight = flight;
      return { flight };
    });
    control.startQueue = admitted.catch(() => {});
    try { return await (await admitted).flight; }
    catch (error) {
      if (error.code === 'image_check_cleanup') { control.imageCheckCleanupError = error; throw error; }
      signal?.throwIfAborted();
      if (!(error instanceof ImageCheckDeferred) && !(controller.signal.aborted && controller.signal.reason instanceof ImageCheckDeferred)) throw error;
      onLine(diagnostic('agent-control.checkPaused'));
    } finally {
      if (control.imageCheckController === controller) { control.imageCheckController = null; control.imageCheckFlight = null; }
    }
  }
}

export async function readAhead(control, image, signal) {
  const metadata = await control.docker.request('GET', '/images/' + encodeURIComponent(image) + '/json', undefined, { signal });
  if (!eligibleImage(image, control.config.trustedPrefixes ?? [], metadata)) return;
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  // Serialize admission only. A real launch cancels the I/O via the same
  // path as an image check and waits for confirmed container removal.
  const admitted = control.startQueue.catch(() => {}).then(async () => {
    if (control.preparing.size || control.imageCheckFlight || control.imageCheckCleanupError || control.images.builder.active) return;
    const { occupied, host } = await control.capacity();
    if (control.preparing.size || control.images.builder.active || occupied.length ||
        !(host.memoryAvailableMb >= 6144 + Math.max(2048, host.memoryTotalMb * 0.2))) return;
    combined.throwIfAborted();
    control.imageCheckController = controller;
    control.imageCheckFlight = readAndroidImage(control.docker, control.imageValidator, metadata.Id, combined);
    return { flight: control.imageCheckFlight };
  });
  control.startQueue = admitted.catch(() => {});
  try { await (await admitted)?.flight; }
  catch (error) {
    if (error.code === 'image_check_cleanup') { control.imageCheckCleanupError = error; throw error; }
    // A user launch preempts only the optional read, not the completed pull.
    if (!controller.signal.aborted) throw error;
  } finally {
    if (control.imageCheckController === controller) { control.imageCheckController = null; control.imageCheckFlight = null; }
  }
}
