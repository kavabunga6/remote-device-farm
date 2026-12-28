import { FramebufferTouch } from './framebuffer-touch.mjs';
import { NativeEmulatorStream } from './emulator-native-stream.mjs';
import { usesMappedEncoder } from './nvenc-rotation.mjs';
import { NvencStream } from './nvenc-stream.mjs';
import { ScrcpyStream } from './scrcpy-stream.mjs';

// Each attempt (including scrcpy after rotation or failure) consults the live
// lease. Never turn a prediction into a user setting or a permanent override.
export function emulatorStreamFactories(config, getEmulator) {
  const { emulatorStream, emulatorStreamTier } = config;
  function predictSd(session, options) {
    return options.streamMaxSize === undefined && !!session &&
      (session.gpuBackend === null || emulatorStreamTier === 'low');
  }

  return {
    createScrcpyStream(options) {
      const session = getEmulator(options.sessionId);
      return new ScrcpyStream({ ...options, rawVideo: true, predictSd: predictSd(session, options) });
    },
    createNativeStream: emulatorStream === 'scrcpy' ? null : options => {
      const session = getEmulator(options.sessionId);
      const sd = predictSd(session, options);
      if (usesMappedEncoder(config, session)) {
        const { sessionId, adb, serverPath } = options;
        const createTouch = adb && serverPath
          ? input => new FramebufferTouch({ ...input, sessionId, adb, serverPath }) : undefined;
        return new NvencStream({ createTouch, ...options, predictSd: sd, displayRotation: session.displayRotation });
      }
      // The legacy WebRTC capture cannot downscale. Let the manager use scrcpy.
      if (emulatorStream === 'native' && !sd && !(options.streamMaxSize > 0)) {
        return new NativeEmulatorStream({ ...options, rawVideo: true });
      }
      return null;
    },
  };
}
