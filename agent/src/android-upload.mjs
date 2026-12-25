import { diagnostic } from './diagnostics.mjs';

// Keep the original five-minute allowance for setup and installation, then
// budget one second per MiB. Node overflows larger timeouts to one millisecond.
export function uploadTimeoutMs(size = 0) {
  return Math.min(2_147_483_647, 300_000 + Math.ceil(size / 1_048_576) * 1000);
}

export function storageFull() {
  return Object.assign(new Error('upload_storage_full'), { code: 'upload_storage_full' });
}

const noSpace = /\b(?:INSTALL_FAILED_INSUFFICIENT_STORAGE|ENOSPC|EDQUOT|EFBIG|file too large|no space left on device|disk quota exceeded|not enough (?:free )?(?:disk )?space|insufficient (?:disk )?(?:space|storage))\b/i;
export function isStorageFailure(error) {
  if (['upload_storage_full', 'ENOSPC', 'EDQUOT', 'EFBIG'].includes(error?.code)) return true;
  return [error?.message, error?.stderr, error?.stdout].some(value =>
    typeof value === 'string' ? noSpace.test(value) : Buffer.isBuffer(value) && noSpace.test(value.subarray(0, 4096).toString()));
}

export async function pushAndroidFile(adb, serial, local, name, timeoutMs) {
  const remote = '/sdcard/Download/' + name;
  let result;
  try {
    result = await adb.run(serial, ['push', local, remote], { timeoutMs });
  } catch (error) {
    if (isStorageFailure(error)) throw storageFull();
    throw new Error(diagnostic('adb.27f9d627f4'));
  }
  if (result.exitCode !== 0) {
    if (isStorageFailure(result)) throw storageFull();
    throw new Error(diagnostic('adb.27f9d627f4'));
  }
  // adb's success text can include the private temporary filename on the host.
  return { path: remote, installed: false, output: '' };
}
