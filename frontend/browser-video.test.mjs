import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';

test('browser subscription renders moving H264 across capture generations with restarted timestamps and identical configuration', { timeout: 60_000 }, async t => {
  const encoded = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=60',
    '-frames:v', '8', '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast', '-tune', 'zerolatency', '-threads', '2', '-crf', '18', '-maxrate', '12000000', '-bufsize', '6000000',
    '-x264-params', 'keyint=4:aud=1', '-f', 'h264', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 });
  assert.ifError(encoded.error); assert.equal(encoded.status, 0, encoded.stderr?.toString());
  const bytes = encoded.stdout, starts = [];
  for (let index = 0; index < bytes.length - 4; index++) {
    if (bytes[index] || bytes[index + 1]) continue;
    const size = bytes[index + 2] === 1 ? 3 : bytes[index + 2] === 0 && bytes[index + 3] === 1 ? 4 : 0;
    if (size) { starts.push({ index, size }); index += size - 1; }
  }
  const nals = starts.map((start, index) => ({ type: bytes[start.index + start.size] & 31, bytes: bytes.subarray(start.index, starts[index + 1]?.index ?? bytes.length) }));
  const config = Buffer.concat(nals.filter(nal => [7, 8].includes(nal.type)).slice(0, 2).map(nal => nal.bytes)).toString('base64');
  const units = [];
  for (const nal of nals) {
    if (nal.type === 9) units.push({ parts: [], keyframe: false });
    if ([7, 8].includes(nal.type)) continue;
    assert.ok(units.length); units.at(-1).parts.push(nal.bytes);
    if (nal.type === 5) units.at(-1).keyframe = true;
  }
  assert.equal(units.length, 8);
  const packets = units.map((unit, index) => ({ type: 'video-frame', keyframe: unit.keyframe, timestamp: Math.round(index * 1000000 / 60), data: Buffer.concat(unit.parts).toString('base64') }));
  const bundle = await build({ stdin: { contents: `
    import React from 'react'; import { createRoot } from 'react-dom/client'; import { useBrowserStream } from './src/useBrowserStream';
    function App() { const video = useBrowserStream('bdb00000-1111-2222-3333-444444444444', true, 'owner');
      return React.createElement('main', null, React.createElement('canvas', {ref: video.canvasRef}), React.createElement('output', null, video.status)); }
    createRoot(document.getElementById('root')).render(React.createElement(App));`, resolveDir: process.cwd(), loader: 'js' },
    bundle: true, write: false, format: 'esm', define: { 'process.env.NODE_ENV': '"production"' } });
  const server = createServer((req, res) => { res.setHeader('Content-Type', req.url === '/app.js' ? 'text/javascript' : 'text/html'); res.end(req.url === '/app.js' ? bundle.outputFiles[0].text : '<div id="root"></div><script type="module" src="/app.js"></script>'); });
  let browser, peer;
  const timers = [], firstGeneration = 'abc00000-1111-4222-8333-000000000001', nextGeneration = 'abc00000-1111-4222-8333-000000000002';
  const sendCapture = generation => {
    peer.send(JSON.stringify({ type: 'video-config', codec: 'h264', generation, data: config, width: 1920, height: 1080, frameRate: 60 }));
    packets.forEach((packet, index) => timers.push(setTimeout(() => peer.send(JSON.stringify({ ...packet, generation })), index * 150)));
  };
  t.after(async () => { timers.forEach(clearTimeout); await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  const page = await browser.newPage(), requests = [], sent = [];
  page.on('request', request => requests.push(request.url()));
  await page.addInitScript(() => {
    window.rendered = [];
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (...args) {
      draw.apply(this, args);
      const pixels = this.getImageData(200, 200, 160, 160).data;
      let hash = 0; for (let index = 0; index < pixels.length; index++) hash = (hash * 31 + pixels[index]) | 0;
      window.rendered.push({ timestamp: args[0].timestamp, hash, width: args[0].displayWidth, height: args[0].displayHeight, codedHeight: args[0].codedHeight });
    };
  });
  await page.routeWebSocket('**/api/sessions/*/stream', socket => {
    peer = socket;
    let started = false;
    socket.onMessage(raw => {
      const message = JSON.parse(String(raw)); sent.push(message);
      if (message.type === 'ping') socket.send(JSON.stringify({ type: 'pong', id: message.id, serverTime: Date.now() }));
      if (started || message.type !== 'request-keyframe') return;
      started = true; sendCapture(firstGeneration);
    });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await expect(page.locator('output')).toHaveText('live');
  await expect.poll(() => page.evaluate(() => window.rendered.length)).toBeGreaterThanOrEqual(8);
  sendCapture(nextGeneration);
  peer.send(JSON.stringify({ type: 'video-error', generation: firstGeneration, reason: 'browser_video_unavailable' }));
  peer.send(JSON.stringify({ ...packets[0], generation: firstGeneration, timestamp: 99999999 }));
  await expect.poll(() => page.evaluate(() => window.rendered.length)).toBeGreaterThanOrEqual(16);
  const frames = await page.evaluate(() => window.rendered);
  assert.deepEqual(frames.map(frame => frame.timestamp), [...packets, ...packets].map(packet => packet.timestamp));
  assert.ok(new Set(frames.map(frame => frame.hash)).size >= 2, 'moving encoded pixels, not repeated stills');
  assert.ok(new Set(frames.map(frame => frame.timestamp)).size >= 4, 'microsecond timestamps reach actual VideoFrames');
  assert.equal(await page.locator('canvas').getAttribute('width'), '1920');
  assert.equal(await page.locator('canvas').getAttribute('height'), '1080');
  assert.ok(frames.every(frame => frame.width === 1920 && frame.height === 1080 && frame.codedHeight >= frame.height));
  assert.ok(sent.every(message => ['ping', 'request-keyframe'].includes(message.type)));
  assert.equal(requests.some(url => /webdriver|screenshot|browser\/input/.test(url)), false);
});
