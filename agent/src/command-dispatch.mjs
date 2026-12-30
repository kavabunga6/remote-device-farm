import { diagnostic } from './diagnostics.mjs';
// Image and disk operations do not change reported slots, devices or node policy. Their
// reply must not wait for Android reconciliation and host telemetry collection;
// the ordinary periodic heartbeat continues to refresh that information.
const STORAGE_NODE_ACTIONS = new Set(['virtual-device-status', 'virtual-device-usage', 'virtual-device-delete', 'emulator-catalog-status', 'emulator-catalog', 'emulator-build', 'emulator-cancel', 'emulator-jobs', 'image-prewarm', 'image-cache','image-cache-remove','image-cache-untag']);

export async function dispatchNodeAction(action, params, { registry, announce, signal }) {
  const result = await registry.nodeAction(action, params, { signal });
  if (!STORAGE_NODE_ACTIONS.has(action)) await announce('heartbeat');
  return result;
}

// Keep device-control latency independent of slow session operations. Only a
// captured scrcpy route may bypass the lock for keys/text; adb fallback keeps it.
export function dispatchCommand(message, { command, withSessionLock, registry, streams, validateSessionId, assertInputFresh = () => {} }) {
  if (message.action === 'input') assertInputFresh();
  if (message.action === 'input' && ['key', 'text'].includes(message.params?.kind)) {
    const sessionId = validateSessionId(message.sessionId);
    const { provider, session } = registry.require(sessionId);
    if (!provider.ops.input) throw new Error(diagnostic('command-dispatch.af782a8ec0', { p0: provider.kind }));
    const realtimeInput = streams.realtimeInput(sessionId, session.serial, message.params);
    if (realtimeInput) { assertInputFresh(); return realtimeInput(); }
  }
  const realtime = ['webviews', 'ui-tree', 'ui-tap', 'appium', 'input-open', 'input-release', 'rtc-offer', 'rtc-close', 'rtc-renew', 'rtc-capabilities'].includes(message.action) || message.action === 'video-keyframe' || message.action === 'logcat' || message.action === 'logcat-apps' ||
    message.action === 'device-info' || ['performance-container', 'performance-processes', 'performance-trace-open', 'performance-trace-read', 'performance-trace-release'].includes(message.action) ||
    (message.action === 'input' && message.params?.kind === 'touch');
  return realtime || registry.isNodeAction(message.action)
    ? command() : withSessionLock(message.sessionId, () => {
      if (message.action === 'input') assertInputFresh();
      return command();
    });
}
