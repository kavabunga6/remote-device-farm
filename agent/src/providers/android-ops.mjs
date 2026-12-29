import { agentMessage } from '../messages.mjs';
import { WebViews } from '../webviews.mjs';
import { UiHierarchy } from '../ui-hierarchy.mjs';
import { isStreamMaxSize } from '../stream-resolution.mjs';

export function checkedStreamMaxSize(value) {
  if (value !== undefined && !isStreamMaxSize(value)) throw new Error('invalid_stream_max_size');
  return value;
}

// A fresh lease already owns its limit (including Auto). Only the first broker
// command after process recovery re-establishes the missing in-memory setting.
export function bindSessionVideo(session, params) {
  const size = checkedStreamMaxSize(params?.streamMaxSize);
  if (!Object.hasOwn(session, 'streamMaxSize')) session.streamMaxSize = size;
  else if (size !== undefined && session.streamMaxSize !== size) {
    throw Object.assign(new Error(agentMessage('agent.5c9e04a77662')), { code: 'device_session_conflict' });
  }
}

function startVideo(streams, sessionId, session) {
  return streams.start(sessionId, session.serial, { captureDisplay: session.captureDisplay, streamMaxSize: session.streamMaxSize });
}

// Android actions that only need an adb serial. Emulators and USB phones both speak adb, so both providers
// reuse this table instead of duplicating it behind `if (kind === ...)`.
export function androidOps({ adb, streams, appTransfers, emulator = false }) {
  const ui = new UiHierarchy(adb);
  const webviews = new WebViews(adb);
  return {
    webviews: (s, p) => { s.uiAbort ??= new AbortController(); return webviews.command(s.serial, p, { signal: s.uiAbort.signal }); },
    'ui-tree': s => { s.uiAbort ??= new AbortController(); return ui.read(s.serial, { signal: s.uiAbort.signal }); },
    'ui-tap': (s, p) => { s.uiAbort ??= new AbortController(); return ui.tap(s.serial, p.selector, { signal: s.uiAbort.signal }); },
    adb: (s, p) => adb.command(s.serial, p.argv),
    logcat: (s, p) => adb.logcat(s.serial, p),
    'logcat-apps': (s) => adb.logcatApps(s.serial),
    'logcat-clear': (s) => adb.clearLogcat(s.serial),
    'device-info': (s) => adb.deviceInfo(s.serial, { emulator }),
    screenshot: (s) => adb.screenshot(s.serial),
    input: (s, p, { sessionId }) => streams.input(sessionId, s.serial, p),
    rotate: (s, p) => adb.rotate(s.serial, p.orientation),
    file: (s, p) => adb.file(s.serial, p),
    audio: async (s, p, { sessionId }) => {
      if (typeof p.enabled !== 'boolean') throw new Error(agentMessage('agent.1fa0375b158e'));
      if (p.enabled) bindSessionVideo(s, p);
      const newlyStarted = p.enabled && !streams.streams.has(sessionId);
      if (newlyStarted) await startVideo(streams, sessionId, s);
      try { return await streams.setAudio(sessionId, p.enabled); }
      catch (error) {
        if (newlyStarted) await streams.stop(sessionId);
        throw error;
      }
    },
    'app-begin': (s, p, { sessionId }) => appTransfers.begin(sessionId, p),
    'app-chunk': (s, p, { sessionId }) => appTransfers.chunk(sessionId, p),
    'app-finish': (s, p, { sessionId }) => appTransfers.finish(sessionId, s.serial, p),
    'app-abort': async (s, p, { sessionId }) => { await appTransfers.abort(sessionId, p?.transferId); return { aborted: true }; },
    'stream-start': (s, p, { sessionId }) => {
      // The session lock serializes viewer joins, rotation and stop. A
      // reconnect or an additional viewer must not undo the owner's choice.
      bindSessionVideo(s, p);
      if (p?.source === 'scrcpy') s.captureDisplay = true;
      return startVideo(streams, sessionId, s);
    },
    'video-keyframe': (s, p, { sessionId }) => streams.requestKeyframe(sessionId, s.serial),
    'stream-stop': async (s, p, { sessionId }) => { await streams.stop(sessionId); return { stopped: true }; },
  };
}
