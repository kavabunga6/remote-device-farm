import { agentMessage } from './messages.mjs';
import { diagnostic } from './diagnostics.mjs';
import { isStorageFailure, storageFull } from './android-upload.mjs';

const abiFailure = /\bINSTALL_FAILED_(?:NO_MATCHING_ABIS|CPU_ABI_INCOMPATIBLE)\b/;
const installStatus = /\bINSTALL_(?:PARSE_)?FAILED_[A-Z0-9_]{1,80}\b/;

function installFailure(text) {
  const abi = text.match(abiFailure)?.[0];
  // Never include adb's command line, temporary filenames or free-form device output.
  return Object.assign(new Error(abi ?? text.match(installStatus)?.[0] ?? diagnostic('app-transfer.33b4717bdc')), {
    code: abi ? 'apk_abi_mismatch' : 'apk_install_failed',
  });
}

// Both a direct upload and a chunked transfer can contain a single APK or a set.
export async function installApkFiles(adb, serial, paths, options) {
  let result;
  try {
    result = await adb.run(serial, [paths.length === 1 ? 'install' : 'install-multiple', '-r', ...paths], options);
  } catch (error) {
    if (isStorageFailure(error)) throw storageFull();
    throw installFailure([error?.stderr, error?.stdout, error?.message].join('\n'));
  }
  const text = [result.stderr, result.stdout].join('\n');
  if (result.exitCode !== 0 || abiFailure.test(text) || /^\s*Failure\s*\[/im.test(text)) {
    if (isStorageFailure(result)) throw storageFull();
    throw installFailure(text);
  }
  return { installed: true, output: /^Success\s*$/m.test(result.stdout) ? 'Success' : '' };
}

const safeTransferMessages = new Set([
  agentMessage('apps.invalidSet'), agentMessage('apps.incompatibleSet'), agentMessage('apps.deviceSpecFailed'),
  agentMessage('apps.bundletoolMissing'), diagnostic('adb.3b2aa8195d'), diagnostic('adb.39c988b77a'),
  diagnostic('adb.844fd7de9e'), diagnostic('adb.88973c34b0'), diagnostic('app-transfer.e67d3d5cd9'),
  diagnostic('app-transfer.379bbc435e'), diagnostic('app-transfer.9761875bcc'), diagnostic('app-transfer.e3a1ad2b99'),
  diagnostic('app-transfer.17eba61e97'), diagnostic('app-transfer.2332d75d69'), diagnostic('app-transfer.3964773ef3'),
  diagnostic('app-transfer.69b13e9989'), diagnostic('app-transfer.6dd790ed18'), diagnostic('app-transfer.6e5a95024e'),
  diagnostic('app-transfer.a77e2b8168'), diagnostic('app-transfer.a84f14d1d6'), diagnostic('app-transfer.b0f30aeea9'),
]);

// Restrict both the public error codes and the text at the broker boundary.
// Filesystem failures can also carry absolute paths, e.g. when the disk is full.
export function apkTransferError(action, error) {
  if (!['file', 'app-begin', 'app-chunk', 'app-finish', 'app-abort'].includes(action)) return null;
  if (isStorageFailure(error)) return { code: 'upload_storage_full', error: 'upload_storage_full' };
  if (action === 'file' || action === 'app-finish') {
    if (error.code === 'apk_abi_mismatch' || error.code === 'apk_install_failed') {
      return { code: error.code, error: diagnostic('app-transfer.33b4717bdc') };
    }
  }
  if (error.code === 'device_capability_unavailable') return null;
  return { error: safeTransferMessages.has(error.message) ? error.message : diagnostic('adb.27f9d627f4') };
}
