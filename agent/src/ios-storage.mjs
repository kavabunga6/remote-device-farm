import { statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path/posix';

const GiB = 1024 ** 3;
export const DEFAULT_IOS_DISK_RESERVE_GIB = 10;

export function iosRuntimeInstallGiB(bytes) {
  // Xcode can keep the downloaded image while staging the installed runtime.
  return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 100 * GiB ? Math.ceil(2 * bytes / GiB) : 20;
}

async function volume(directory, stat) {
  for (;;) {
    try {
      const { bsize, blocks, bavail } = await stat(directory);
      return { freeGiB: Math.floor(bavail * bsize / GiB), totalGiB: Math.floor(blocks * bsize / GiB) };
    } catch (error) {
      const parent = path.dirname(directory);
      if (error.code !== 'ENOENT' || directory === parent) return null;
      directory = parent;
    }
  }
}

export async function readIosStorage(workDir, { stat = statfs, home = homedir() } = {}) {
  const [runtime, devices, work] = await Promise.all([
    volume('/Library/Developer/CoreSimulator', stat),
    volume(path.join(home, 'Library/Developer/CoreSimulator/Devices'), stat),
    volume(workDir, stat),
  ]);
  const sessionVolumes = [devices, work].filter(Boolean);
  return {
    ...(runtime && { runtimeFreeGiB: runtime.freeGiB, runtimeTotalGiB: runtime.totalGiB }),
    ...(sessionVolumes.length && { sessionFreeGiB: Math.min(...sessionVolumes.map(volume => volume.freeGiB)) }),
  };
}

export function assertIosDiskSpace(storage, reserveGiB, installGiB = 0) {
  if ((storage.sessionFreeGiB != null && storage.sessionFreeGiB < reserveGiB) ||
      (storage.runtimeFreeGiB != null && storage.runtimeFreeGiB < reserveGiB + installGiB)) {
    throw Object.assign(new Error('Insufficient disk space for the iOS simulator'), { code: 'ios_disk_space' });
  }
}
