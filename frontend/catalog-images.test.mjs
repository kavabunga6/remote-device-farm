import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const bundled = await build({
  stdin: {
    contents: `export * from './catalog-images';
      export { setLanguage, supportedLanguages, t } from './i18n';
      export { buildError } from './build-labels';
      export { imageDisplay } from './registry-images';`,
    resolveDir: fileURLToPath(new URL('./src', import.meta.url)),
  },
  bundle: true, write: false, format: 'esm', platform: 'node',
  define: { 'import.meta.url': JSON.stringify(new URL('./src/i18n.ts', import.meta.url).href) },
});
const { catalogDisplay, imageDisplay, prewarmLabel, buildError, filterCatalog, latestBuilds, supportedLanguages, setLanguage, t } =
  await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].contents).toString('base64'));

const phone = { androidVersion: '16', api: 36, minor: 0, flavor: 'google_apis', device: 'phone', tag: 'build-immutable' };
const imageFor = tag => ({ ...phone, package: 'system-images;android-36.0;' + tag + ';x86_64' });

test('all locales agree on ATD and API names, preserve unknown SDK variants and localize interrupted builds', async context => {
  context.mock.method(globalThis, 'fetch', async url => new Response(await readFile(url)));
  for (const { id } of supportedLanguages) {
    await setLanguage(id, false);
    for (const tag of ['aosp_atd', 'google_atd', 'google_apis', 'custom-x86', 'constructor', '__proto__']) {
      const image = imageFor(tag);
      const row = catalogDisplay(image);
      const registry = imageDisplay(image);
      assert.equal(row.tag, tag);
      assert.ok(row.name.includes(t('images.androidVersion', { p0: '16' })));
      assert.ok(row.name.endsWith(t('images.apiVersion', { p0: '36.0' })));
      if (tag.endsWith('_atd')) assert.ok(row.name.startsWith(registry.name));
      else if (tag !== 'google_apis') {
        assert.ok(row.name.includes(tag));
        assert.ok(registry.name.endsWith(tag));
      }
      for (const label of [row.name, row.description, row.device]) {
        assert.ok(label.length > 0);
        assert.doesNotMatch(label, /undefined|\{p\d+\}/);
      }
    }
    const nextVersion = catalogDisplay({ ...imageFor('next-sdk'), flavor: 'next-api', device: 'new-device' });
    assert.ok(nextVersion.name.includes('next-api'));
    assert.equal(nextVersion.device, 'new-device');
    assert.equal(prewarmLabel('constructor'), 'constructor');
    assert.equal(prewarmLabel('next-state'), 'next-state');
    assert.equal(prewarmLabel(null), t('images.unknown'));
    assert.equal(prewarmLabel('queued'), t('ui.b22a2454bd69'));
    const error = buildError({ errorCode: 'build_interrupted', error: 'debug' });
    assert.equal(error, t('images.error.build_interrupted'));
    assert.equal(buildError({ errorCode: 'unknown', error: 'raw-code' }), 'raw-code');
  }
});

test('filtering follows the newest build for each package across generated snapshots', () => {
  const states = ['queued', 'building', 'validating', 'pushing', 'cancelling', 'done', 'failed', 'cancelled'];
  const images = Array.from({ length: 19 }, (_, i) => Object.freeze({
    ...imageFor('tag' + i), built: i % 2 === 0, androidVersion: i % 2 ? '15' : '16',
    device: i % 3 ? 'phone' : 'tv', flavor: i % 4 ? 'google_play' : 'aosp',
  }));
  const jobs = [];
  for (let i = 0; i < 128; i++) {
    jobs.unshift({ package: images[i * 7 % images.length].package, state: states[i % states.length] });
    if (i % 5 === 0) jobs.pop();
    const latest = latestBuilds(jobs);
    for (const state of ['', 'built', 'missing', 'failed', 'active', 'cancelled']) {
      const filters = { state, android: i % 2 ? '15' : '', device: i % 3 ? '' : 'tv', flavor: i % 7 ? '' : 'aosp' };
      const expected = images.filter(image => {
        const job = jobs.find(job => job.package === image.package);
        if (!['androidVersion', 'device', 'flavor'].every((field, j) => {
          const value = [filters.android, filters.device, filters.flavor][j];
          return !value || image[field] === value;
        })) return false;
        if (state === 'active') return states.slice(0, 5).includes(job?.state);
        if (state === 'built' || state === 'missing') return image.built === (state === 'built');
        return !state || state === job?.state;
      });
      assert.deepEqual(filterCatalog(images, latest, filters), expected);
    }
  }
});
