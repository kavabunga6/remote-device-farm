import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { supportsAvdImage } from '../src/avd-image.js';
import type { Config } from '../src/config.js';

const sha = (value: string) => 'sha256:' + createHash('sha256').update(value).digest('hex');
const formats = [
  ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.oci.image.config.v1+json'],
  ['application/vnd.docker.distribution.manifest.v2+json', 'application/vnd.docker.container.image.v1+json'],
] as const;
const config = (url: string) => ({ internalRegistryUrl: url, builtinRegistryAddress: 'untrusted.invalid:5000' } as Config);

function fixture(format = 0, contract: unknown = 'emulator-v1', persistence: unknown = 'avd-v1', overrides: object = {}) {
  const [type, mediaType] = formats[format]!;
  const labels = { 'remote-device-farm.contract': contract, 'remote-device-farm.persistence': persistence, note: 'телефон' };
  const blob = JSON.stringify({ config: { Labels: labels } });
  const descriptor = { digest: sha(blob), size: Buffer.byteLength(blob), mediaType, ...overrides };
  const body = JSON.stringify({ schemaVersion: 2, mediaType: type, config: descriptor, layers: [{ urls: ['https://untrusted.invalid'] }] });
  const digest = sha(body);
  const headers = { 'Content-Type': type, 'Docker-Content-Digest': digest, 'Content-Length': String(Buffer.byteLength(body)) };
  return { blob, body, digest, headers };
}

function mockRegistry(t: TestContext) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = fixture();
  const api = {
    calls,
    manifest: () => new Response(f.body, { headers: f.headers }),
    blob: () => new Response(f.blob),
  };
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    calls.push({ url: String(input), init });
    return input.pathname.includes('/manifests/') ? api.manifest() : api.blob();
  });
  return api;
}

test('only both exact labels on a verified Docker or OCI image enable persistence', async t => {
  const mock = mockRegistry(t);
  const url = 'http://registry:5000';
  for (const format of [0, 1]) for (const contract of ['emulator-v1', 'emulator-v2', '', null, ['emulator-v1']]) {
    for (const persistence of ['avd-v1', 'avd-v1 ', null, false, ['avd-v1']]) {
      const f = fixture(format, contract, persistence);
      mock.manifest = () => new Response(f.body, { headers: f.headers });
      mock.blob = () => new Response(f.blob);
      mock.calls.length = 0;
      const supported = await supportsAvdImage(config(url), f.digest);
      assert.equal(supported, contract === 'emulator-v1' && persistence === 'avd-v1');
      assert.deepEqual(mock.calls.map(c => c.url), [
        url + '/v2/rdf-emulator/manifests/' + f.digest, url + '/v2/rdf-emulator/blobs/' + sha(f.blob),
      ]);
      assert.ok(mock.calls.every(c => c.init.redirect === 'error' && (c.init.method ?? 'GET') === 'GET'));
      assert.ok(mock.calls[0]!.init.signal instanceof AbortSignal);
      assert.equal(mock.calls[0]!.init.signal, mock.calls[1]!.init.signal);
    }
  }
});

test('positive persistence cache entries cannot opt a legacy image into snapshots', async t => {
  const mock = mockRegistry(t);
  const old = fixture();
  const registry = config('http://registry:5051');
  assert.equal(await supportsAvdImage(registry, old.digest), true);
  assert.equal(await supportsAvdImage(registry, old.digest, true), false);
  assert.equal(await supportsAvdImage(registry, old.digest), true);
  assert.equal(mock.calls.length, 4);
});

test('rejects invalid identifiers, URLs and config descriptors before requesting a blob', async t => {
  const mock = mockRegistry(t);
  const url = 'https://descriptor.invalid';
  const { digest } = fixture();
  for (const invalid of ['', digest.slice(1), digest + 'a', digest.toUpperCase(), digest + '/../../blobs', 'https://other.invalid']) {
    assert.equal(await supportsAvdImage(config(url), invalid), false);
  }
  for (const base of ['file:///tmp', url + '/v2', 'https://user:pass@registry', url + '?a=2', url + '#x']) {
    assert.equal(await supportsAvdImage(config(base), digest), false);
  }
  assert.equal(mock.calls.length, 0);
  for (const overrides of [{ digest: 'https://other.invalid' }, { digest: sha('') + '/' }, { mediaType: 'application/octet-stream' },
    ...[-1, 0, 0.1, '12', 1024 * 1024 + 1, Number.MAX_SAFE_INTEGER].map(size => ({ size }))]) {
    const f = fixture(0, 'emulator-v1', 'avd-v1', overrides);
    mock.manifest = () => new Response(f.body, { headers: f.headers });
    assert.equal(await supportsAvdImage(config(url), f.digest), false);
  }
  assert.ok(mock.calls.every(c => c.url.startsWith(url + '/v2/rdf-emulator/manifests/')));
});

test('tampering, transport errors and oversized responses fail closed without poisoning retries', async t => {
  const mock = mockRegistry(t);
  const c = config('https://retry.invalid');
  const f = fixture();
  const { manifest, blob } = mock;
  for (const bad of [
    () => { throw new Error('offline'); }, () => Response.redirect('https://other.invalid'),
    () => new Response(null, { status: 404 }),
    () => new Response(f.body.replace('layers', 'broken'), { headers: f.headers }),
    () => new Response(f.body, { headers: { ...f.headers, 'Docker-Content-Digest': sha('bad') } }),
    () => new Response(f.body, { headers: { ...f.headers, 'Content-Length': '1048577' } }),
    () => new Response(new Uint8Array(1048577), { headers: { 'Content-Type': f.headers['Content-Type'], 'Docker-Content-Digest': f.digest } }),
  ]) {
    mock.manifest = bad;
    assert.equal(await supportsAvdImage(c, f.digest), false);
  }
  assert.ok(mock.calls.every(c => c.url.includes('/manifests/')));
  mock.manifest = manifest;
  for (const bad of [() => new Response(f.blob.slice(1)), () => new Response(f.blob + ' '),
    () => new Response(f.blob.replace('телефон', 'планшет')), () => new Response(f.blob, { headers: { 'Docker-Content-Digest': sha('bad') } })]) {
    mock.blob = bad;
    assert.equal(await supportsAvdImage(c, f.digest), false);
  }
  mock.blob = blob;
  const wrongSize = fixture(0, 'emulator-v1', 'avd-v1', { size: Buffer.byteLength(f.blob) + 1 });
  mock.manifest = () => new Response(wrongSize.body, { headers: wrongSize.headers });
  assert.equal(await supportsAvdImage(c, wrongSize.digest), false);
  mock.manifest = manifest;
  assert.equal(await supportsAvdImage(c, f.digest), true);
});

test('one request pair per concurrent batch, bounded successful cache isolated by registry origin', async t => {
  const mock = mockRegistry(t);
  const { digest } = fixture();
  for (let i = 0; i <= 128; i++) {
    const c = config('http://registry-' + i + '.invalid:5000');
    const results = await Promise.all(Array.from({ length: 1 + (i % 7) }, () => supportsAvdImage(c, digest)));
    assert.ok(results.every(Boolean));
    assert.equal(await supportsAvdImage(c, digest), true);
    assert.equal(mock.calls.length, (i + 1) * 2);
  }
  mock.manifest = () => { throw new Error('offline'); };
  assert.equal(await supportsAvdImage(config('http://registry-0.invalid:5000'), digest), false);
});
