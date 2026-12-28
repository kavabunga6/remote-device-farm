import { setTimeout as delay } from 'node:timers/promises';
import { diagnostic } from './diagnostics.mjs';
import { protoBytes } from './emulator-rtc-signaling.mjs';
import { readTouchGeometry } from './touch-geometry.mjs';

export function usesMappedEncoder(config, session) {
  return config.emulatorStream === 'nvenc' && session?.gpuBackend === 'cuda' && session.frameMapped === true;
}

// Android applies wm user-rotation asynchronously. InputReader, not the
// requested orientation, tells us how a rotated framebuffer maps to touches.
export async function lockedRotation(adb, serial, orientation) {
  if (!['portrait', 'landscape'].includes(orientation)) throw new Error(diagnostic('adb.558ee42f5d'));
  const signal = AbortSignal.timeout(1800);
  for (let attempt = 0; attempt < 12; attempt++) {
    const { rotation, width, height } = await readTouchGeometry(adb, serial, signal);
    if (!width || !height || width === height) break;
    const landscape = rotation % 2 ? height > width : width > height;
    if (landscape === (orientation === 'landscape')) return rotation;
    await delay(50, undefined, { signal });
  }
  throw new Error(diagnostic('touch-geometry.7e82887c35'));
}

// PhysicalModelValue {target: ROTATION, value: {data: [x,y,z]}, interpolation: STEP}.
// The SDK's screenshot orientation follows this sensor, not Android's user lock.
export function rotationCommand(rotation) {
  if (!Number.isInteger(rotation) || rotation < 0 || rotation > 3) throw new Error(diagnostic('native.rtc.input'));
  const axes = Buffer.alloc(12);
  axes.writeFloatLE([0, 90, 180, -90][rotation], 8);
  return Buffer.concat([Buffer.from([8, 1]), protoBytes(3, protoBytes(1, axes)), Buffer.from([32, 1])]);
}

export function alignedFrame(naturalSize, rotation, frame) {
  if (frame.rotation !== rotation) return false;
  const { width, height } = naturalSize;
  const landscape = rotation % 2 ? height > width : width > height;
  return frame.width !== frame.height && (frame.width > frame.height) === landscape;
}
