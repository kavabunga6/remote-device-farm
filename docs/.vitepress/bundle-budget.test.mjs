import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { docsBundleBudget, localSearchAsset } from './bundle-budget.mjs';
import { startPreview } from './preview-test-support.mjs';

test('search adapter preserves locale data, defers fetch and caches concurrent loads', async () => {
  const assets = [];
  const context = {
    resolve: async id => ({ id }),
    load: async ({ id }) => ({ code: `export default ${JSON.stringify(JSON.stringify({ locale: id }))}` }),
    emitFile(asset) { assets.push(asset); return String(assets.length - 1); },
    error(message) { throw new Error(message); },
  };
  const plugin = localSearchAsset();
  assert.equal(await plugin.transform.call(context, '', '/unrelated'), undefined);
  const { code } = await plugin.transform.call(context,
    `export default {root: () => import('@localSearchIndexroot'), ru: () => import('@localSearchIndexru')}`,
    '/@localSearchIndex');
  assert.deepEqual(assets.map(asset => JSON.parse(asset.source)), [
    { locale: '@localSearchIndexroot' }, { locale: '@localSearchIndexru' },
  ]);
  const requests = [];
  const loaders = new Function('fetch', code.replaceAll(/import\.meta\.ROLLUP_FILE_URL_(\d+)/g, '$1').replace('export default', 'return'))(async url => {
    requests.push(url);
    return { ok: true, text: async () => assets[url].source };
  });
  assert.deepEqual(requests, []);
  assert.equal(loaders.root(), loaders.root());
  assert.deepEqual(await loaders.root(), { default: assets[0].source });
  assert.deepEqual(await loaders.ru(), { default: assets[1].source });
  assert.deepEqual(requests, [0, 1]);
  let attempts = 0;
  const failed = new Function('fetch', code.replaceAll(/import\.meta\.ROLLUP_FILE_URL_(\d+)/g, '$1').replace('export default', 'return'))(
    async () => ++attempts === 1 ? { ok: false, status: 503 } : { ok: true, text: async () => assets[0].source });
  await assert.rejects(failed.root(), /Search index request failed: 503/);
  assert.equal(failed.root(), failed.root(), 'a retry retains concurrent single-flight loading');
  assert.deepEqual(await failed.root(), { default: assets[0].source });
  assert.equal(attempts, 2, 'transient failure does not poison subsequent search requests');
  await assert.rejects(plugin.transform.call(context, 'export default {}', '/@localSearchIndex'), /loader changed/);
  await assert.rejects(plugin.transform.call({ ...context, load: async () => ({ code: 'export default {}' }) },
    `export default {root: () => import('@localSearchIndexroot')}`, '/@localSearchIndex'), /index changed/);
});

test('plugins leave development and SSR alone; budget rejects oversized JavaScript', t => {
  for (const plugin of [localSearchAsset(), docsBundleBudget()]) {
    assert.equal(plugin.apply({}, { command: 'serve' }), false);
    assert.equal(plugin.apply({ build: { ssr: true } }, { command: 'build' }), false);
    assert.equal(plugin.apply({}, { command: 'build' }), true);
  }
  t.mock.method(console, 'info', () => {});
  const check = code => docsBundleBudget().generateBundle.call({ error(message) { throw new Error(message); } }, {}, {
    'test.js': { type: 'chunk', fileName: 'test.js', code, modules: {} },
  });
  check('x'.repeat(500_000));
  assert.throws(() => check('x'.repeat(500_001)), /exceeds 500000 bytes: test.js/);
  assert.throws(() => check('\u044f'.repeat(250_001)), /exceeds 500000 bytes/);
});

// Run after `npm run build --prefix docs`; reuse the frontend's browser tooling.
test('built docs navigate and fetch local search data only on demand', { timeout: 90_000 }, async t => {
  const { chromium, expect } = createRequire(new URL('../../frontend/package.json', import.meta.url))('@playwright/test');
  const preview = await startPreview(fileURLToPath(new URL('..', import.meta.url)));
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await preview.close(); }
  });
  const { origin } = preview;
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  for (const [width, height, colorScheme] of [[1440, 1000, 'light'], [390, 844, 'dark']]) {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme, serviceWorkers: 'block' });
    try {
      const errors = [], external = [], requests = [];
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        external.push(route.request().url());
        return route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => requests.push(new URL(request.url()).pathname));
      page.on('response', response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
      await page.goto(origin, { waitUntil: 'networkidle' });
      await expect(page.locator('.VPNavBar')).toBeVisible();
      assert.equal(requests.some(url => /search-index-|VPLocalSearchBox/.test(url)), false);
      for (const [slug, query] of [
        ['browser-sessions', 'Browser sessions'],
        ['session-artifacts', 'Session artifacts'],
        ['resource-requests', 'Resource requests'],
      ]) {
        await expect(page.locator(`.VPSidebar a[href="/guides/${slug}.html"]`)).toHaveCount(1);
        await page.locator('#local-search button').click();
        await page.locator('#localsearch-input').fill(query);
        const result = page.locator(`.VPLocalSearchBox a.result[href^="/guides/${slug}.html"]`).first();
        await expect(result).toBeVisible();
        await result.click();
        await expect(page).toHaveURL(new RegExp(`/guides/${slug}\\.html`));
        await expect(page.locator('.VPDoc h1')).toHaveText(query);
        await expect(page.locator('.VPLocalSearchBox')).toHaveCount(0);
      }
      assert.equal(requests.filter(url => /search-index-.*\.json$/.test(url)).length, 1, 'index fetched once across search reopens and navigation');
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
    } finally { await context.close(); }
  }
});

test('built docs search recovers when its first index request fails', { timeout: 90_000 }, async t => {
  const { chromium, expect } = createRequire(new URL('../../frontend/package.json', import.meta.url))('@playwright/test');
  const preview = await startPreview(fileURLToPath(new URL('..', import.meta.url)));
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { await preview.close(); }
  });
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  let attempts = 0;
  await page.route('**/assets/search-index-*.json', route => ++attempts === 1
    ? route.fulfill({ status: 503, body: 'temporarily unavailable' }) : route.continue());
  await page.goto(preview.origin, { waitUntil: 'networkidle' });
  await page.locator('#local-search button').click();
  await expect.poll(() => attempts).toBe(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('.VPLocalSearchBox')).toHaveCount(0);
  await page.locator('#local-search button').click();
  await page.locator('#localsearch-input').fill('Browser sessions');
  await expect(page.locator('.VPLocalSearchBox a.result[href^="/guides/browser-sessions.html"]').first()).toBeVisible();
  assert.equal(attempts, 2);
});
