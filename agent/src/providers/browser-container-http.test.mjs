import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fixture, dockerFixture, resource, image, code } from './browser-test-support.mjs';

test('Docker runtime uses bounded shell-free fixed isolation arguments and no client identifiers', async () => {
  const { runtime, calls } = dockerFixture();
  assert.deepEqual(await runtime.create(resource), { endpoint: 'http://127.0.0.1:49152', mediaEndpoint: 'http://127.0.0.1:49153' });
  const network = calls.find(args => args[0] === 'network');
  assert.ok(network.includes('com.docker.network.bridge.enable_icc=false'));
  assert.ok(network.includes('remote-device-farm.browser.owner=test-node'));
  const create = calls.find(args => args[0] === 'container' && args[1] === 'create');
  for (const value of ['127.0.0.1::4444', '127.0.0.1::9000', 'ALL', 'no-new-privileges:true', '1200:1201', '2g', '2', '512', '/dev/shm:rw,nosuid,nodev,size=1073741824', 'never']) assert.ok(create.includes(value), value);
  assert.equal(create[create.indexOf('--ulimit') + 1], 'core=0:0');
  for (const denied of ['--privileged', '--volume', '-v', '--mount', '--no-sandbox', '--pid', '--device', '--cap-add']) assert.equal(create.includes(denied), false, denied);
  assert.equal(create.at(-1), image);
  assert.deepEqual(calls.filter(args => args[1] === 'port').map(args => args.at(-1)), ['4444/tcp', '9000/tcp']);
});

test('only an operator absolute seccomp profile reaches Docker without disabling the sandbox', async () => {
  for (const seccompProfile of ['unconfined', 'relative.json', '/', '/etc/../policy.json', '/etc/policy.json\n', '/etc\\policy.json', null]) {
    assert.throws(() => dockerFixture({ seccompProfile }), code('browser_invalid_seccomp_profile'));
  }
  const { runtime, calls } = dockerFixture({ seccompProfile: '/etc/rdf/chromium-seccomp.json' });
  await runtime.create(resource);
  const create = calls.find(args => args[0] === 'container' && args[1] === 'create');
  assert.ok(create.includes('seccomp=/etc/rdf/chromium-seccomp.json'));
  assert.ok(create.includes('no-new-privileges:true'));
  assert.equal(create.includes('--privileged'), false);
  assert.equal(create.includes('--no-sandbox'), false);
  assert.equal(create.some(arg => arg.startsWith('SE_')), false);
  await runtime.remove(resource);
});

test('Docker endpoint discovery rejects remote, wildcard, multiple and malformed bindings on both ports', async () => {
  for (const port of ['0.0.0.0:49152', '[::]:49152', '127.0.0.1:1\n127.0.0.1:2', '127.0.0.1:0', '127.0.0.1:65536', 'example.com:80']) {
    await assert.rejects(dockerFixture({ port }).runtime.create(resource), code('browser_invalid_endpoint'));
    await assert.rejects(dockerFixture({ mediaPort: port }).runtime.create(resource), code('browser_invalid_endpoint'));
  }
  const { provider } = fixture({ runtime: { create: async () => ({ endpoint: 'http://example.com:4444' }) } });
  await assert.rejects(provider.start('one'), code('browser_invalid_endpoint'));
  const media = fixture({ runtime: { create: async () => ({ endpoint: 'http://127.0.0.1:4444', mediaEndpoint: 'http://host:9000' }) } });
  await assert.rejects(media.provider.start('one'), code('browser_invalid_endpoint'));
});

test('Docker readiness requests only bounded loopback /status without redirects', async () => {
  let calls = 0;
  const { runtime } = dockerFixture({ fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url, 'http://127.0.0.1:49152/status');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Host, 'localhost:4444');
    assert.ok(options.signal instanceof AbortSignal);
    return new Response(JSON.stringify({ value: { ready: true } }));
  } });
  await runtime.waitReady('http://127.0.0.1:49152', { signal: AbortSignal.timeout(1000) });
  assert.equal(calls, 1);
  await assert.rejects(runtime.waitReady('http://127.0.0.1:49152/evil', { signal: AbortSignal.timeout(1000) }), code('browser_invalid_endpoint'));
});

test('oversized, redirected, or unready status cannot mark a worker ready', async () => {
  for (const response of [() => new Response('x'.repeat(65537)), () => new Response('x', { headers: { 'content-length': '65537' } }),
    () => new Response('', { status: 302, headers: { location: 'http://host/' } }), () => new Response('{"value":{"ready":false}}')]) {
    const { runtime } = dockerFixture({ fetchImpl: async () => response() });
    const keepAlive = setTimeout(() => {}, 1000);
    try { await assert.rejects(runtime.waitReady('http://127.0.0.1:49152', { signal: AbortSignal.timeout(30) }), error => error.name === 'TimeoutError'); }
    finally { clearTimeout(keepAlive); }
  }
});

test('rejected status responses cancel unread and oversized bodies', async () => {
  for (const mode of ['header', 'redirect', 'stream']) {
    const abort = new AbortController();
    let cancelled = 0;
    const response = new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(65537)); },
      cancel() { cancelled++; abort.abort(); },
    }), mode === 'header' ? { headers: { 'content-length': '65537' } } : mode === 'redirect' ? { status: 302 } : {});
    const { runtime } = dockerFixture({ fetchImpl: async () => response });
    await assert.rejects(runtime.waitReady('http://127.0.0.1:49152', { signal: abort.signal }), error => error.name === 'AbortError');
    assert.equal(cancelled, 1);
    assert.equal(response.body.locked, false);
  }
});

test('Docker recovery discovers stopped containers/orphan networks by exact ownership labels', async () => {
  const { runtime, calls, records } = dockerFixture();
  const labels = { 'remote-device-farm.browser.owner': 'test-node', 'remote-device-farm.browser.token': resource.token, 'remote-device-farm.browser.slot': resource.slotId };
  records.containers.push({ Id: 'a'.repeat(64), Config: { Labels: labels }, State: { Running: false } });
  records.networks.push({ Id: 'b'.repeat(64), Labels: labels });
  const snapshot = await runtime.discover();
  assert.equal(snapshot.containers[0].running, false);
  assert.equal(snapshot.networks[0].token, resource.token);
  await runtime.remove(resource);
  assert.equal(records.containers.length + records.networks.length, 0);
  assert.ok(calls.some(args => args.includes('--volumes')));
  assert.ok(calls.filter(args => args[0] === 'ps' || args[1] === 'ls').every(args => args.includes('label=remote-device-farm.browser.owner=test-node')));
});

test('Docker discovery fails closed for malformed or mismatched ownership metadata', async () => {
  const { runtime, records } = dockerFixture();
  records.networks.push({ Id: 'b'.repeat(64), Labels: { 'remote-device-farm.browser.owner': 'other' } });
  await assert.rejects(runtime.discover(), code('browser_invalid_discovery'));
});

test('timed-out daemon mutation cannot silently free a possibly late-created worker', async () => {
  let first = true;
  const { runtime } = dockerFixture({ execute: async () => {
    if (first) { first = false; throw Object.assign(new Error('timeout'), { killed: true }); }
    return { stdout: '' };
  } });
  await assert.rejects(runtime.create(resource), code('browser_docker_failed'));
  await assert.rejects(runtime.remove(resource), code('browser_mutation_outcome_unknown'));
});

test('all failed Docker mutation outcomes remain quarantined after visible resources are removed', async () => {
  for (const error of [Object.assign(new Error('output exceeded maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
    Object.assign(new Error('daemon connection lost'), { code: 1 }), new Error('unexpected EOF')]) {
    const labels = { 'remote-device-farm.browser.owner': 'test-node', 'remote-device-farm.browser.token': resource.token, 'remote-device-farm.browser.slot': resource.slotId };
    let networkExists = false;
    const { runtime, calls } = dockerFixture({ execute: async args => {
      if (args[0] === 'network' && args[1] === 'create') networkExists = true;
      if (args[0] === 'container' && args[1] === 'create') throw error;
      if (args[0] === 'network' && args[1] === 'ls') return { stdout: networkExists ? 'b'.repeat(64) : '' };
      if (args[0] === 'network' && args[1] === 'inspect' && args[2] === '--format') return undefined;
      if (args[0] === 'network' && args[1] === 'inspect') return { stdout: JSON.stringify([{ Id: 'b'.repeat(64), Labels: labels }]) };
      if (args[0] === 'network' && args[1] === 'rm') networkExists = false;
      return { stdout: '' };
    } });
    await assert.rejects(runtime.create(resource), code('browser_docker_failed'));
    await assert.rejects(runtime.remove(resource), code('browser_mutation_outcome_unknown'));
    assert.equal(networkExists, false);
    assert.ok(calls.some(args => args[0] === 'network' && args[1] === 'rm'));
  }
});

test('readiness checks the separate media health endpoint and cannot ignore unavailable health', async () => {
  const calls = [];
  let healthy = true;
  const { runtime } = dockerFixture({ fetchImpl: async (url, init) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    if (url.endsWith('/status')) {
      assert.equal(init.headers.Host, 'localhost:4444');
      return Response.json({ value: { ready: true } });
    }
    assert.equal(url, 'http://127.0.0.1:49153/health');
    assert.equal(init.headers.Host, undefined);
    return Response.json({ status: healthy ? 'ready' : 'unavailable' }, { status: healthy ? 200 : 503 });
  } });
  await runtime.waitReady('http://127.0.0.1:49152', { mediaEndpoint: 'http://127.0.0.1:49153', signal: AbortSignal.timeout(1000) });
  assert.deepEqual(calls, ['http://127.0.0.1:49152/status', 'http://127.0.0.1:49153/health']);
  healthy = false;
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(runtime.waitReady('http://127.0.0.1:49152', {
      mediaEndpoint: 'http://127.0.0.1:49153', signal: AbortSignal.timeout(30),
    }), error => error.name === 'TimeoutError');
  } finally { clearTimeout(keepAlive); }
});

test('desktop HTTP posts only fixed loopback /input with bounded JSON and response', async () => {
  let calls = 0;
  const { runtime } = dockerFixture({ fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url, 'http://127.0.0.1:49153/input');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(options.body), { kind: 'text', text: 'hello' });
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json({ ok: true, ignored: 'worker data' });
  } });
  const entry = { mediaEndpoint: 'http://127.0.0.1:49153' };
  assert.deepEqual(await runtime.desktopInput(entry, { kind: 'text', text: 'hello' }), { ok: true });
  await assert.rejects(runtime.desktopInput(entry, { text: 'x'.repeat(16384) }), code('browser_input_too_large'));
  await assert.rejects(runtime.desktopInput(entry, {}, { deadlineAt: Date.now() - 1 }), code('browser_input_deadline'));
  await assert.rejects(runtime.desktopInput({ mediaEndpoint: 'http://host:9000' }, {}), code('browser_invalid_endpoint'));
  assert.equal(calls, 1);
  for (const response of [() => Response.json({ ok: false }), () => new Response('not json'),
    () => Response.json({ ok: true }, { status: 302 }), () => Response.json({ ok: true }, { headers: { 'content-length': '65537' } }),
    () => new Response('x'.repeat(65537), { headers: { 'content-type': 'application/json' } })]) {
    const f = dockerFixture({ fetchImpl: async () => response() });
    await assert.rejects(f.runtime.desktopInput(entry, {}), code('browser_input_outcome_unknown'));
  }
});

test('desktop HTTP deadline bounds stalled fetch and body even when the transport ignores abort', async () => {
  for (const mode of ['fetch', 'body']) {
    let signal, cancelled = false;
    const { runtime } = dockerFixture({ fetchImpl: (_url, options) => {
      signal = options.signal;
      if (mode === 'fetch') return new Promise(() => {});
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-type': 'application/json' } });
    } });
    await assert.rejects(runtime.desktopInput({ mediaEndpoint: 'http://127.0.0.1:49153' }, {}, {
      deadlineAt: Date.now() + 30,
    }), code('browser_input_outcome_unknown'));
    assert.equal(signal.aborted, true);
    if (mode === 'body') assert.equal(cancelled, true);
  }
});

test('default HTTP readiness preserves Firefox Host and input Content-Length at dynamic ports', async t => {
  const calls = [];
  const worker = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ path: request.url, host: request.headers.host, length: request.headers['content-length'],
      deadline: request.headers['x-rdf-deadline-at'], transfer: request.headers['transfer-encoding'], body: Buffer.concat(chunks).toString() });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(request.url === '/status' ? { value: { ready: true } } : request.url === '/health' ? { status: 'ready' } : { ok: true }));
  });
  await new Promise(resolve => worker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { worker.closeAllConnections(); worker.close(resolve); }));
  const endpoint = `http://127.0.0.1:${worker.address().port}`;
  const { runtime } = dockerFixture();
  await runtime.waitReady(endpoint, { mediaEndpoint: endpoint, signal: AbortSignal.timeout(1000) });
  assert.equal(calls[0].host, 'localhost:4444');
  assert.equal(calls[1].host, `127.0.0.1:${worker.address().port}`);
  const deadlineAt = Date.now() + 1000;
  await runtime.desktopInput({ mediaEndpoint: endpoint }, { kind: 'key', key: 'Enter' }, { deadlineAt });
  assert.deepEqual(calls.map(call => call.path), ['/status', '/health', '/input']);
  assert.deepEqual(JSON.parse(calls[2].body), { kind: 'key', key: 'Enter' });
  assert.equal(Number(calls[2].length), Buffer.byteLength(calls[2].body));
  assert.equal(calls[2].transfer, undefined);
  assert.equal(calls[2].host, 'localhost:9000');
  assert.equal(calls[2].deadline, String(deadlineAt));
});
