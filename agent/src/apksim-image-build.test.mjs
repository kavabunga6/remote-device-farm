import assert from 'node:assert/strict';
import test from 'node:test';
import { ApksimImageBuild, APKSIM_LOCAL_IMAGE, APKSIM_RECIPE, readApksimContext } from './apksim-image-build.mjs';
import { validateControlRequest } from './control-ipc.mjs';

const imageId = 'sha256:' + 'b'.repeat(64);
const artifact = { Id: imageId, Architecture: 'amd64', Os: 'linux', Config: { Labels: { 'remote-device-farm.apksim-recipe': APKSIM_RECIPE } } };
const missing = () => Object.assign(new Error('No such image'), { statusCode: 404 });

function harness() {
  let installed = null, calls = 0, finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const docker = { request: async (method, path) => {
    assert.equal(method, 'GET');
    assert.equal(path, '/images/' + encodeURIComponent(APKSIM_LOCAL_IMAGE) + '/json');
    if (!installed) throw missing();
    return installed;
  } };
  const builder = { active: null, async build(image, options, { contextTar, onStage }) {
    calls++;
    assert.equal(image, APKSIM_LOCAL_IMAGE);
    assert.deepEqual(options, { ACCEPT_ANDROID_TERMS: 'yes', RDF_APKSIM_RECIPE: APKSIM_RECIPE });
    assert.ok(contextTar.includes(Buffer.from('sha256sum')));
    onStage('building');
    await gate;
    installed = artifact;
  }};
  return { docker, builder, finish, calls: () => calls, install: value => { installed = value; } };
}

test('fixed context is pinned and contains only source files', async () => {
  const tar = await readApksimContext();
  for (const name of ['Dockerfile', 'service.py', 'viewer.html', 'proxy-env.sh', 'apt-proxy.sh']) assert.ok(tar.includes(Buffer.from(name)));
  assert.doesNotMatch(tar.toString(), /PRIVATE KEY|smoke\.apk|test_service\.py/);
});

test('one accepted build uses the shared builder, verifies local image and does not re-run it', async () => {
  const h = harness();
  const work = new ApksimImageBuild({ ...h, architecture: 'x64', platform: 'linux' });
  assert.equal((await work.status()).phase, 'idle');
  await assert.rejects(work.enqueue(false), /apksim_terms_required/);
  const a = await Promise.all([work.enqueue(true), work.enqueue(true)]);
  for (const reply of a) assert.equal(reply.phase, 'building');
  const job = work.task;
  h.finish();
  await job;
  assert.equal(h.calls(), 1);
  assert.deepEqual(await work.status(), { phase: 'ready', image: APKSIM_LOCAL_IMAGE, imageId });
  assert.equal((await work.enqueue(true)).phase, 'ready');
  assert.equal(h.calls(), 1);
});

test('unsupported nodes, another image build and an unverified local tag never start a build', async () => {
  const h = harness();
  const arm = new ApksimImageBuild({ ...h, architecture: 'arm64', platform: 'linux' });
  assert.equal((await arm.enqueue(true)).phase, 'unsupported');
  const work = new ApksimImageBuild({ ...h, architecture: 'x64', platform: 'linux' });
  h.builder.active = 'other';
  assert.equal((await work.enqueue(true)).phase, 'busy');
  h.builder.active = null;
  h.install({ ...artifact, Config: {} });
  assert.equal((await work.enqueue(true)).errorCode, 'apksim_unverified_image');
  assert.equal(h.calls(), 0);
});

test('failed builds expose an allowlisted code and cannot return command output', async () => {
  const h = harness();
  h.builder.build = async () => { throw Object.assign(new Error('Private failing command log'), { code: 'build_worker_unavailable' }); };
  const work = new ApksimImageBuild({ ...h, architecture: 'x64', platform: 'linux' });
  await work.enqueue(true);
  await work.task;
  assert.deepEqual(await work.status(), { phase: 'failed', image: APKSIM_LOCAL_IMAGE, errorCode: 'build_worker_unavailable' });
});

test('agent-control boundary accepts only terms and its existing proxy schema', () => {
  assert.deepEqual(validateControlRequest({ op: 'apksimBuildStatus' }), { op: 'apksimBuildStatus' });
  assert.deepEqual(validateControlRequest({ op: 'apksimBuild', acceptedTerms: true }), { op: 'apksimBuild', acceptedTerms: true });
  for (const payload of [{ acceptedTerms: false }, { acceptedTerms: true, image: 'untrusted' }, { acceptedTerms: true, Dockerfile: 'untrusted' }]) {
    assert.throws(() => validateControlRequest({ op: 'apksimBuild', ...payload }));
  }
});
