import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import { listenHttp } from './listen-http.js';

export async function browserVideoWorker() {
  // Deliberately required, not skipped: the server CI job must install ffmpeg/libx264.
  const encoded = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'testsrc=duration=0.4:size=1280x720:rate=20', '-vf', 'format=yuv420p',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-threads', '1', '-x264-params', 'aud=1:repeat-headers=1:keyint=8:min-keyint=8:scenecut=0',
    '-f', 'h264', 'pipe:1'], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  assert.equal(encoded.error, undefined, 'FFmpeg with libx264 is required for browser video integration');
  assert.equal(encoded.status, 0, encoded.stderr?.toString());
  const rawBuffer = encoded.stdout;
  assert.ok(rawBuffer.length > 1000);
  const children = [encoded.pid];
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const readers = new Set<ServerResponse>();
  let videoOpened = 0, videoClosed = 0, navigationBlocked = false, navigationFinished = false;
  let releaseNavigation!: () => void;
  const navigationGate = new Promise<void>(resolve => { releaseNavigation = resolve; });
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      const method = req.method!, path = req.url!;
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/video') {
        videoOpened++;
        readers.add(res);
        res.writeHead(200, { 'content-type': 'video/h264' });
        res.flushHeaders();
        let offset = 0;
        // Split NALs and start codes across real HTTP reads; loop without ending the reader.
        const timer = setInterval(() => {
          if (res.writableNeedDrain) return;
          const end = Math.min(offset + 733, rawBuffer.length);
          res.write(rawBuffer.subarray(offset, end));
          offset = end === rawBuffer.length ? 0 : end;
        }, 5);
        res.once('close', () => { clearInterval(timer); readers.delete(res); videoClosed++; });
        return;
      }
      res.setHeader('content-type', 'application/json');
      const send = (value: unknown) => res.end(JSON.stringify({ value }));
      if (method === 'GET' && path === '/status') send({ ready: true, message: 'Modeled loopback worker' });
      else if (method === 'POST' && path === '/session') {
        send({ sessionId: 'automation-driver', capabilities: { browserName: 'chrome' } });
      } else if (method === 'POST' && path === '/session/automation-driver/url') {
        assert.equal(body.url, 'https://example.test/blocked-navigation');
        navigationBlocked = true;
        await navigationGate;
        navigationFinished = true;
        send(null);
      } else { res.statusCode = 404; send({ error: 'unknown command', message: 'Not modeled', stacktrace: '' }); }
    } catch { res.statusCode = 500; res.end(); }
  });
  const endpoint = await listenHttp(server);
  return { endpoint, rawBuffer, calls, readers, releaseNavigation,
    get videoOpened() { return videoOpened; }, get videoClosed() { return videoClosed; },
    get navigationBlocked() { return navigationBlocked; }, get navigationFinished() { return navigationFinished; },
    decode(data: Buffer) {
      const decoded = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-xerror',
        '-f', 'h264', '-i', 'pipe:0', '-f', 'null', '-'],
      { input: data, timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true });
      children.push(decoded.pid);
      assert.equal(decoded.error, undefined);
      assert.equal(decoded.status, 0, decoded.stderr?.toString());
    },
    assertNoChildren() {
      // spawnSync has reaped every encoder/decoder before returning; verify the PIDs too.
      for (const pid of children) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    },
    async close() {
      releaseNavigation();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      assert.equal(readers.size, 0);
      assert.equal(videoClosed, videoOpened);
    },
  };
}
