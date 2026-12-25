import { ApiError } from './http-common.js';
import { uiMessage } from './messages.js';

// ADB diagnostics may include paths, file names and arbitrary device output.
// Only forward known installation outcomes to the client.
export function agentInstallError(action: string, code: unknown, detail: unknown): ApiError | undefined {
  if (action !== 'file' && action !== 'app-finish') return;
  // Older agents return adb install stderr without a machine-readable code.
  const legacy = !code && typeof detail === 'string' ? detail : '';
  if (code === 'apk_abi_mismatch' || /\bFailure\s*\[INSTALL_FAILED_(?:NO_MATCHING_ABIS|CPU_ABI_INCOMPATIBLE)\b/.test(legacy)) {
    return new ApiError(422, 'apk_abi_mismatch', uiMessage('api.apk_abi_mismatch', {}, 'en'));
  }
  if (code === 'apk_install_failed' || /\bFailure\s*\[INSTALL_(?:FAILED|PARSE_FAILED)_/.test(legacy)) {
    return new ApiError(422, 'apk_install_failed', uiMessage('api.install_failed', {}, 'en'));
  }
}
