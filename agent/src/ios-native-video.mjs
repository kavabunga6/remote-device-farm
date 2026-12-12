import { once } from 'node:events';
import { keyframeSchedule } from './ios-keyframes.mjs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Resolve the copy used by this node's XCUITest driver, including nested installs.
const requireDriver = createRequire(join(process.env.APPIUM_HOME, 'node_modules', 'appium-xcuitest-driver', 'package.json'));
const manifest = requireDriver.resolve('appium-ios-simulator/package.json');
const { getSimulator } = await import(pathToFileURL(requireDriver.resolve(dirname(manifest))).href);
const sim = await getSimulator(process.argv[2]);
const framed = process.argv[3] === '--framed';
// Keep the native pixels. Use CoreSim's 4 Mbps target for the live relay
// to limit bursts on the shared agent link. Standalone recordings keep 6 Mbps.
const video = await sim.startVideoStream({ codec: 'h264', fps: 60, bitrate: framed ? 4_000_000 : 6_000_000, audio: false });
const units = video.accessUnits();
const keyframes = keyframeSchedule(() => video.requestKeyFrame());
const heartbeat = setInterval(keyframes.tick, 50);
if (framed) process.stdin.on('data', keyframes.update);
try {
  keyframes.tick();
  for await (const unit of units) {
    if (unit.track !== 'video') continue;
    keyframes.frame(unit.isKeyFrame);
    if (framed) {
      const header = Buffer.alloc(12);
      header.writeUInt32BE(unit.data.length + (unit.isKeyFrame ? 0x80000000 : 0));
      header.writeDoubleBE(unit.timestampMicros, 4);
      process.stdout.write(header);
    }
    if (!process.stdout.write(unit.data)) await once(process.stdout, 'drain');
  }
} finally {
  clearInterval(heartbeat);
  if (framed) { process.stdin.off('data', keyframes.update); process.stdin.pause(); }
  await video.stop();
}
