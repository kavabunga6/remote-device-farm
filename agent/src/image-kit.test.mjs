import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { buildImageKit } from '../../scripts/package-image-kit.mjs';
import { CONTEXT_FILES } from './emulator-image-context.mjs';

test('distributable kit is reproducible and contains only public sources', async () => {
  const { bytes, sha256 } = await buildImageKit();
  assert.deepEqual((await buildImageKit()).bytes, bytes);
  assert.equal(bytes[9], 255, 'gzip must not encode the build host OS');
  assert.equal(sha256, createHash('sha256').update(bytes).digest('hex'));
  const read = (...args) => execFileSync('tar', args, { input: gunzipSync(bytes), encoding: 'utf8' });
  assert.deepEqual(read('-tf', '-').trim().split(/\r?\n/).sort(), [
    ...CONTEXT_FILES.map(([name]) => name), 'LICENSE', 'NOTICE', 'THIRD_PARTY.md', 'README.md', 'README.en.md', 'Dockerfile.android',
  ].sort());
  assert.equal(read('-xOf', '-', 'Dockerfile.android').trim(), 'FROM vendor-android:local AS rdf-sdk\nFROM rdf-image-kit:v1');
  const recipe = read('-xOf', '-', 'Dockerfile').replace(/[ \t]*\\\n[ \t]*/g, ' ');
  const [base, variants] = recipe.split('FROM runtime AS image-kit');
  const [kit, catalog] = variants.split('FROM runtime AS emulator');
  assert.match(base, /COPY --from=nvdec .*\/usr\/local\/lib\/rdf-vp9\//);
  assert.match(base, /ENTRYPOINT .*rdf-emulator/);
  assert.doesNotMatch(base, /^(LABEL .*remote-device-farm\.contract|ONBUILD)/m);
  assert.match(kit, /ONBUILD RUN --network=none --mount=type=bind,from=rdf-sdk,target=\/mnt\/rdf-source python3 -IB .*import-sdk.py .*rdf-emulator --check-image/);
  assert.doesNotMatch(kit, /COPY --from=sdk|^LABEL .*remote-device-farm\.contract/m);
  assert.doesNotMatch(catalog, /ONBUILD|import-sdk/);
  const contract = catalog.match(/^LABEL remote-device-farm\.contract=.*$/m)[0];
  assert.ok(kit.includes('ONBUILD ' + contract));
  assert.equal(catalog.match(/^COPY --from=sdk /gm).length, 3);
});
