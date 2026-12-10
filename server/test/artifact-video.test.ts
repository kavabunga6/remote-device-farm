import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { artifactFixture } from './support/artifact-fixture.js';
import { ArtifactVideo, muxArtifact } from '../src/artifact-video.js';
import { AgentStreams, type MediaConsumer } from '../src/agent-streams.js';
import { parseWebDriverCapabilities } from '../src/webdriver-capabilities.js';

test('explicit rdf recording option requires video and is never forwarded to the driver', () => {
  const [alternative] = parseWebDriverCapabilities({ capabilities: { alwaysMatch: { browserName: 'chrome', 'rdf:options': { recordVideo: true } } } });
  assert.equal(alternative!.recordVideo, true);
  assert.deepEqual(alternative!.selector.capabilities, ['video', 'webdriver']);
  assert.equal(Object.hasOwn(alternative!.capabilities, 'rdf:options'), false);
  assert.throws(() => parseWebDriverCapabilities({ capabilities: { alwaysMatch: { browserName: 'chrome', 'rdf:options': { recordVideo: 'yes' } } } }));
});

test('media consumers maintain demand without fake viewers, isolate failures and finish on disposal', async () => {
  const commands: Array<{ action: string; params: Record<string, unknown> }> = [];
  const streams = new AgentStreams({ hasAgent: () => true, command: async (_host, _session, action, params) => { commands.push({ action, params }); return {}; } });
  const messages: string[] = [];
  const stop = streams.registerMediaConsumer('session', 'host', packet => { messages.push(String(packet.type)); });
  streams.registerMediaConsumer('session', 'host', () => { throw new Error('isolated'); });
  assert.deepEqual(commands[0], { action: 'stream-start', params: { relayMedia: true } });
  streams.relay('session', 'wrong-host', { type: 'video-frame' }); assert.deepEqual(messages, []);
  streams.relay('session', 'host', { type: 'video-frame' }); assert.deepEqual(messages, ['video-frame']);
  streams.dispose(); assert.deepEqual(messages, ['video-frame', 'media-end']); stop();
});

test('recording HTTP endpoints enforce permissions and deadlines, reuse demand and stop explicitly', async () => {
  const f = await artifactFixture();
  try {
    const base = `/api/sessions/${f.id}/artifacts/video/`;
    const permissions = (await f.pool.query("SELECT permissions FROM access_roles WHERE builtin='user'")).rows[0].permissions;
    for (const required of ['sessions.view', 'sessions.files', 'sessions.control']) {
      await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions.filter((permission: string) => permission !== required)]);
      const denied = await f.request('POST', base + 'start'); assert.equal(denied.status, 403); await denied.arrayBuffer();
    }
    await f.pool.query("UPDATE access_roles SET permissions=$1 WHERE builtin='user'", [permissions]);
    await f.pool.query("UPDATE sessions SET lease_ttl_seconds=300,lease_expires_at=now()-interval '1 second' WHERE id=$1", [f.id]);
    const expired = await f.request('POST', base + 'start'); assert.equal(expired.status, 409); await expired.arrayBuffer();
    await f.pool.query("UPDATE sessions SET lease_expires_at=now()+interval '5 minutes' WHERE id=$1", [f.id]);
    const started = await f.request('POST', base + 'start'); assert.equal(started.status, 202);
    const { artifactId } = await started.json() as any;
    const again = await f.request('POST', base + 'start', f.admin); assert.equal(again.status, 202);
    assert.equal((await again.json() as any).artifactId, artifactId);
    const pendingDelete = await f.request('DELETE', `/api/artifacts/${artifactId}`);
    assert.equal(pendingDelete.status, 409); await pendingDelete.arrayBuffer();
    const stopped = await f.request('POST', base + 'stop'); assert.equal(stopped.status, 200);
    assert.equal((await stopped.json() as any).artifactId, artifactId);
    const absent = await f.request('POST', base + 'stop'); assert.deepEqual(await absent.json(), { artifactId: null });
    const removed = await f.request('DELETE', `/api/artifacts/${artifactId}`); assert.equal(removed.status, 204);
  } finally { await f.close(); }
});

test('standard WebDriver establishment starts requested recording before the first driver command', async () => {
  const f = await artifactFixture();
  try {
    await f.pool.query('UPDATE hosts SET devices=$1,provider_status=$2,provider_capabilities=$3 WHERE id=$4', [
      JSON.stringify([{ kind: 'browser', id: 'recording-browser', state: 'free', platform: 'web', browserName: 'chrome', capabilities: ['webdriver', 'video'] }]),
      JSON.stringify([{ kind: 'browser', platform: 'web', status: 'ready' }]), JSON.stringify({ browser: ['webdriver', 'video'] }), 'contract-node',
    ]);
    let startedBeforeDriver = false;
    f.hub.command = async (_host, id, action, params) => {
      if (action === 'webdriver') {
        startedBeforeDriver = (await f.pool.query("SELECT id FROM session_artifacts WHERE session_id=$1 AND kind='video' AND state='pending'", [id])).rowCount === 1;
        assert.equal(Object.hasOwn(((params.body as any).capabilities.alwaysMatch), 'rdf:options'), false);
        return { status: 200, body: { value: { sessionId: 'recording-driver', capabilities: {} } } };
      }
      return {};
    };
    const pending = fetch(f.url + '/session', { method: 'POST', headers: { cookie: f.member, origin: f.url, 'content-type': 'application/json' },
      body: JSON.stringify({ capabilities: { alwaysMatch: { browserName: 'chrome', 'rdf:options': { recordVideo: true, queueTimeoutMs: 5000 } } } }) });
    let queuedId: string | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      queuedId = (await f.pool.query("SELECT id FROM queue_entries WHERE state='waiting' LIMIT 1")).rows[0]?.id;
      if (queuedId) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (queuedId) {
      await f.pool.query(`INSERT INTO sessions(id,owner_user_id,host_id,profile_id,state,device_kind,device_id,capabilities,lease_ttl_seconds,lease_expires_at)
        VALUES($1,$2,'contract-node','device-browser','running','browser','recording-browser',ARRAY['webdriver','video'],300,now()+interval '5 minutes')`, [queuedId, f.ownerId]);
      await f.pool.query("UPDATE queue_entries SET state='assigned',session_id=id WHERE id=$1", [queuedId]);
    }
    const response = await pending;
    assert.equal(response.status, 200, await response.text()); assert.ok(queuedId); assert.equal(startedBeforeDriver, true);
    f.hub.closeSessionChannels(queuedId!);
    await f.service.stop();
    const rows = (await f.pool.query('SELECT kind,state FROM session_artifacts WHERE session_id=$1', [queuedId])).rows;
    assert.ok(rows.some(row => row.kind === 'video' && row.state === 'failed'), 'no fake successful recording without frames');
    assert.ok(rows.some(row => row.kind === 'log' && row.state === 'ready'), 'source failure does not prevent the command log');
  } finally { await f.close(); }
});

for (const frameRate of [undefined, 60]) test(`real ffmpeg recording at ${frameRate ?? 20}fps finalizes on release and remains privately downloadable`, async t => {
  const encoded = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `color=c=blue:s=64x64:r=${frameRate ?? 20}`,
    '-frames:v', '8', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-x264-params', 'aud=1:repeat-headers=1', '-f', 'h264', 'pipe:1'], { maxBuffer: 4 * 1024 ** 2 });
  if (encoded.error && (encoded.error as NodeJS.ErrnoException).code === 'ENOENT') { t.skip('ffmpeg not installed'); return; }
  assert.equal(encoded.status, 0, encoded.stderr.toString());
  const f = await artifactFixture();
  try {
    const stream = (f.hub as any).streams as AgentStreams;
    const id = await f.service.startVideo(f.id, 'contract-node', f.ownerId);
    f.service.commandStarted(f.id, f.ownerId, 'POST')(200);
    const generation = randomUUID();
    const { BrowserH264Parser } = await import('../../agent/src/browser-h264.mjs');
    const parser = new BrowserH264Parser({
      onConfig(data: Buffer) { stream.relay(f.id, 'contract-node', { type: 'video-config', generation, data: data.toString('base64'), ...(frameRate === undefined ? {} : { frameRate }) }); },
      onFrame({ data, keyframe }: { data: Buffer; keyframe: boolean }) { stream.relay(f.id, 'contract-node', { type: 'video-frame', generation, keyframe, data: data.toString('base64') }); },
    });
    parser.push(encoded.stdout); parser.end();
    await f.pool.query('DELETE FROM sessions WHERE id=$1', [f.id]);
    f.hub.closeSessionChannels(f.id);
    for (let attempt = 0; attempt < 100; attempt++) {
      const row = (await f.pool.query('SELECT * FROM session_artifacts WHERE id=$1', [id])).rows[0];
      if (row.state !== 'pending') { assert.equal(row.state, 'ready', JSON.stringify(row)); break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const response = await f.request('GET', `/api/artifacts/${id}/download`);
    assert.equal(response.status, 200, await (response.status !== 200 ? response.text() : Promise.resolve('')));
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
    const decoded = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', 'pipe:0', '-f', 'null', '-'], { input: bytes });
    assert.equal(decoded.status, 0, decoded.stderr.toString());
    const probed = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=avg_frame_rate,nb_frames,duration', '-of', 'json', 'pipe:0'], { input: bytes });
    assert.equal(probed.status, 0, probed.stderr?.toString() || probed.error?.message);
    const metadata = JSON.parse(probed.stdout.toString()).streams[0];
    assert.equal(metadata.avg_frame_rate, `${frameRate ?? 20}/1`);
    assert.equal(Number(metadata.nb_frames), 8);
    assert.ok(Math.abs(Number(metadata.duration) - 8 / (frameRate ?? 20)) < 0.001, 'MP4 duration must match source frame cadence');
    await f.service.stop();
    const artifacts = (await f.pool.query('SELECT kind,state FROM session_artifacts WHERE session_id=$1', [f.id])).rows;
    assert.equal(artifacts.length, 2); assert.ok(artifacts.every(row => row.state === 'ready'));
    assert.equal((await readdir(f.dir)).length, 2);
  } finally { await f.close(); }
});

test('recording accepts bounded integer frame rates and fails invalid or changed config without a ready artifact', async () => {
  const f = await artifactFixture();
  try {
    for (const [first, second, expected] of [
      [undefined, undefined, 'video_start_cancelled'], [15, 15, 'video_start_cancelled'],
      [20, undefined, 'video_start_cancelled'], [60, 60, 'video_start_cancelled'],
      [null, undefined, 'video_frame_rate_invalid'], ['60', undefined, 'video_frame_rate_invalid'],
      [14, undefined, 'video_frame_rate_invalid'], [61, undefined, 'video_frame_rate_invalid'],
      [59.5, undefined, 'video_frame_rate_invalid'], [NaN, undefined, 'video_frame_rate_invalid'],
      [Infinity, undefined, 'video_frame_rate_invalid'], [false, undefined, 'video_frame_rate_invalid'],
      [undefined, 60, 'video_frame_rate_changed'], [60, undefined, 'video_frame_rate_changed'],
      [30, 60, 'video_frame_rate_changed'],
    ] as const) {
      let listener!: MediaConsumer;
      let stopped = 0;
      const video = await ArtifactVideo.start(f.service.store, { registerMediaConsumer(_session, _host, receive) { listener = receive; return () => { stopped++; }; } }, f.id, 'contract-node', f.ownerId);
      const generation = randomUUID(), data = 'AAAAAWdkAA==';
      listener({ type: 'video-config', generation, data, frameRate: first });
      listener({ type: 'video-config', generation, data, frameRate: second });
      if (expected === 'video_start_cancelled') await video.cancel();
      else await video.stop();
      const row = (await f.pool.query('SELECT state,failure_code,reserved_bytes FROM session_artifacts WHERE id=$1', [video.id])).rows[0];
      assert.equal(row.state, 'failed');
      assert.equal(row.failure_code, expected, `frame rates ${String(first)} -> ${String(second)}`);
      assert.equal(Number(row.reserved_bytes), 0);
      assert.equal(stopped, 1);
      assert.deepEqual(await readdir(f.dir), []);
    }
  } finally { await f.close(); }
});

test('recording mux rejects a playlist instead of selecting another input format', async t => {
  const encoded = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=20',
    '-frames:v', '8', '-c:v', 'libx264', '-f', 'mpegts', 'pipe:1'], { maxBuffer: 1024 ** 2 });
  if (encoded.error && (encoded.error as NodeJS.ErrnoException).code === 'ENOENT') { t.skip('ffmpeg not installed'); return; }
  assert.equal(encoded.status, 0, encoded.stderr.toString());
  const f = await artifactFixture();
  try {
    const mediaId = randomUUID(), recordingId = randomUUID();
    const media = await f.service.store.files.create(mediaId, '');
    await media.writeFile(encoded.stdout); await media.close();
    const input = await f.service.store.files.create(recordingId, '.h264');
    await input.writeFile(`ffconcat version 1.0\nfile ${mediaId}\n`); await input.close();
    await assert.rejects(muxArtifact(f.service.store, recordingId), /video_mux_failed/);
    const preserved = await f.service.store.files.read(mediaId);
    try { assert.deepEqual(await preserved.readFile(), encoded.stdout); } finally { await preserved.close(); }
  } finally { await f.close(); }
});

test('recording cancels safely on generation change, EOF, source error and bounded backpressure', async () => {
  const f = await artifactFixture();
  try {
    for (const reason of ['generation', 'eof', 'source', 'backpressure']) {
      let listener!: MediaConsumer;
      let stops = 0;
      const video = await ArtifactVideo.start(f.service.store, { registerMediaConsumer(_id, _host, receive) { listener = receive; return () => { stops++; }; } },
        f.id, 'contract-node', f.ownerId);
      const generation = randomUUID();
      listener({ type: 'video-config', generation, data: 'AAAAAWdkAA==' });
      if (reason === 'generation') listener({ type: 'video-frame', generation: randomUUID(), data: 'AAAAAWU=', keyframe: true });
      if (reason === 'eof') listener({ type: 'media-end' });
      if (reason === 'source') listener({ type: 'video-error' });
      if (reason === 'backpressure') for (let i = 0; i < 4; i++) listener({ type: 'video-frame', generation, data: Buffer.alloc(2 * 1024 ** 2, 1).toString('base64'), keyframe: true });
      await video.stop(); assert.equal(stops, 1);
      const row = (await f.pool.query('SELECT state,reserved_bytes FROM session_artifacts WHERE id=$1', [video.id])).rows[0];
      assert.equal(row.state, 'failed'); assert.equal(Number(row.reserved_bytes), 0);
      assert.deepEqual(await readdir(f.dir), []);
    }
  } finally { await f.close(); }
});
