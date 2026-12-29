import { viewportCase } from './viewport';
import { expect, test, type Page } from '@playwright/test';
import type { BuildJob } from '../src/images-api';

const builder = { id: 'h1', name: 'worker-01' };
const running = (): BuildJob => ({
  id: 'active', package: 'system-images;android-36.1;android-automotive-playstore;x86_64', image: 'registry/android-auto',
  state: 'building', stage: 'building', progress: { step: 11, steps: 11, percent: null },
  startedAt: new Date(Date.now() - 178_000).toISOString(), checkedAt: new Date(Date.now() - 4000).toISOString(),
  lastLogAt: new Date(Date.now() - 64_000).toISOString(), log: ['#29 exporting layers'],
});
const waiting = (id: string, version: string): BuildJob => ({
  id, package: 'system-images;android-' + version + ';google_apis;x86_64', image: 'registry/android-' + version, state: 'queued',
});
const queue = () => [waiting('last', '37.0'), waiting('first', '35'), running()];
const snapshot = /\/api\/admin\/emulator-images\/builds\?scope=current$/;
const catalog = /\/api\/admin\/emulator-images(?:\?.*)?$/;

async function setup(page: Page, jobs: BuildJob[], theme = 'light', fontScale = 1) {
  const mock = { jobs, offline: false, reads: 0, logs: 0, catalogs: 0, inventory: 0, host: builder, recorded: [] as string[] };
  await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: { theme, fontScale, fontFamily: 'system' } } }));
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  await page.route('**/api/admin/image-management/registry', async route => {
    mock.inventory++;
    await route.fallback();
  });
  await page.route(catalog, route => {
    mock.catalogs++;
    return route.fulfill({ json: { builder: mock.host, images: [], jobs: mock.jobs,
      registry: { mode: 'builtin', builtinAddress: 'registry.example.test' } } });
  });
  await page.route(snapshot, route => {
    mock.reads++;
    return mock.offline ? route.fulfill({ status: 503, json: { error: { code: 'image_builder_offline', message: 'offline' } } })
      : route.fulfill({ json: { builder: mock.host, jobs: mock.jobs, recorded: mock.recorded, observedAt: new Date().toISOString() } });
  });
  await page.route('**/api/admin/emulator-images/builds/active?**', route => {
    mock.logs++;
    return route.fulfill({ json: { jobs: [{ ...running(), log: ['#29 exporting layers', '#29 ' + 'x'.repeat(250)] }] } });
  });
  await page.goto('/#/admin/images');
  const list = page.locator('.image-builds');
  if (jobs.length) await expect(list).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return { mock, list, rows: list.locator('ul > li') };
}

test('active builds are independent of catalog, registry filters and tabs; completed builds refresh the inventory', async ({ page }) => {
  await page.clock.install();
  const { mock, list, rows } = await setup(page, [...queue(), { ...waiting('old', '33'), state: 'done' }]);
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('API 36.1');
  await expect(rows.nth(0)).toContainText('#29 exporting layers');
  await expect(rows.nth(1)).toContainText('API 35');
  await expect(rows.nth(1)).toContainText('Место в очереди: 1');
  await expect(rows.nth(2)).toContainText('Место в очереди: 2');
  await page.locator('.image-search-field input').fill('no-such-image');
  await expect(rows).toHaveCount(3);
  expect(mock.logs).toBe(0);
  await rows.first().locator('summary').click();
  await expect(list.locator('pre')).toContainText('x'.repeat(250));
  await rows.first().locator('summary').click();
  await page.getByRole('button', { name: 'Политики хранения', exact: true }).click();
  await expect(page.locator('.image-policy-field input').first()).toBeVisible();
  await expect(list).toBeVisible();
  const before = mock.inventory;
  mock.jobs = [{ ...running(), state: 'done' }];
  await page.clock.runFor(4100);
  await expect(list).toHaveCount(0);
  expect(mock.inventory).toBe(before);
  mock.recorded = ['active'];
  await page.clock.runFor(20_100);
  await expect.poll(() => mock.inventory).toBeGreaterThan(before);
  await page.clock.runFor(20_100);
  expect(mock.inventory).toBe(before + 1);
  expect(mock.catalogs).toBe(0);
  expect(mock.logs).toBe(1);
});

const repository = 'registry.example.test/rdf-emulator';
const digest = 'sha256:' + 'b'.repeat(64);
const published = (): BuildJob => ({ ...running(), image: repository + ':auto', state: 'done', digest });
const builtImage = (registered: boolean) => ({
  digest, package: running().package, tags: ['auto'], sizeBytes: 2 * 1024 ** 3, blockers: [], known: registered,
  uses: registered ? [
    { kind: 'catalog', name: 'Auto', id: 'auto', image: repository + ':auto@' + digest },
    { kind: 'profile', name: 'Test profile', id: 'test-profile', image: repository + '@' + digest },
  ] : [],
});
const registryRoute = '**/api/admin/image-management/registry';

test('Registry shows the pushed digest before registration and updates its profile without resetting filters', async ({ page }, info) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1440, height: 900 });
  let pushed = false, registered = false;
  const old = { ...builtImage(false), digest: 'sha256:' + 'a'.repeat(64), tags: ['old'] };
  await page.route(registryRoute, route => route.fulfill({ json: { supported: true, repository, maintenance: false,
    items: pushed ? [builtImage(registered), old] : [old] } }));
  const { mock, list } = await setup(page, [running()], 'dark');
  const table = page.locator('.image-inventory-table');
  const search = page.locator('.image-search-field input');
  await search.fill('Android');
  await table.locator('tbody input[type=checkbox]').check();
  const before = mock.inventory;
  pushed = true;
  mock.jobs = [published()];
  await page.clock.runFor(4100);
  await expect(list).toHaveCount(0);
  const added = table.locator('tbody tr').filter({ has: page.locator('code[title="' + digest + '"]') });
  await expect(added).toBeVisible();
  await expect(added.locator('.is-current')).toHaveCount(0);
  expect(mock.inventory).toBe(before + 1);
  registered = true;
  mock.recorded = ['active'];
  await page.clock.runFor(4100);
  await expect(added.locator('.is-current')).toBeVisible();
  await expect(added.getByRole('link')).toHaveText('Test profile');
  await expect(search).toHaveValue('Android');
  await expect(table.locator('tbody input:checked')).toHaveCount(1);
  await page.clock.runFor(20_100);
  expect(mock.inventory).toBe(before + 2);
  expect(mock.catalogs).toBe(0);
  await page.screenshot({path: info.outputPath('published-registry.png')});
});

test('Registry recovers from a transient failure and a stale read when the catalog closes after publication', async ({ page }) => {
  await page.clock.install();
  let publishedReads = 0, pushed = false;
  await page.route(registryRoute, route => {
    if (pushed && ++publishedReads === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    return route.fulfill({ json: { supported: true, repository, maintenance: false,
      items: publishedReads >= 3 ? [builtImage(true)] : [] } });
  });
  const { mock } = await setup(page, [running()]);
  await page.getByRole('button', { name: 'Каталог образов', exact: true }).click();
  const dialog = page.locator('.modal.emulator-catalog');
  await expect(dialog.locator('.emulator-catalog-body')).toHaveAttribute('aria-busy', 'false');
  pushed = true;
  mock.jobs = [published()];
  mock.recorded = ['active'];
  await dialog.locator('.emulator-catalog-footer button.outline').click();
  await expect.poll(() => publishedReads).toBe(1);
  await expect.poll(async () => { await page.clock.runFor(500); return publishedReads; }).toBe(3);
  await expect(page.locator('.image-inventory-table .is-current')).toBeVisible();
  await expect(page.locator('.image-management [role=alert]')).toHaveCount(0);
  await page.clock.runFor(20_100);
  expect(publishedReads).toBe(3);
});

test('a concurrent refresh carries the pending digest until Registry serves it', async ({ page }) => {
  await page.clock.install();
  let publishedReads = 0, pushed = false;
  await page.route(registryRoute, route => {
    if (pushed) ++publishedReads;
    return route.fulfill({ json: { supported: true, repository, maintenance: false,
      items: publishedReads >= 5 ? [builtImage(true)] : [] } });
  });
  const { mock, list } = await setup(page, [running()]);
  const refresh = page.locator('.image-refresh');
  await expect(refresh).toBeEnabled();
  pushed = true;
  mock.jobs = [published()];
  mock.recorded = ['active'];
  await page.clock.runFor(4100);
  await expect(list).toHaveCount(0);
  await expect.poll(() => publishedReads).toBe(1);
  await refresh.click();
  await expect.poll(async () => {
    await page.clock.runFor(1100);
    return publishedReads;
  }, { intervals: [100], timeout: 8000 }).toBe(5);
  await expect(page.locator('.image-inventory-table .is-current')).toBeVisible();
  await expect(page.locator('.image-management [role=alert]')).toHaveCount(0);
  await page.clock.runFor(21_000);
  expect(publishedReads).toBe(5);
});

test('idle page discovers work after closing the catalog, on refresh and in the background', async ({ page }) => {
  await page.clock.install();
  const { mock, list } = await setup(page, []);
  await expect.poll(() => mock.reads).toBe(1);
  await expect(list).toHaveCount(0);
  await page.getByRole('button', { name: 'Каталог образов', exact: true }).click();
  const dialog = page.locator('.modal.emulator-catalog');
  await expect(dialog).toBeVisible();
  await expect.poll(() => mock.catalogs).toBe(1);
  mock.jobs = [running()];
  await dialog.locator('.emulator-catalog-footer button.outline').click();
  await expect(list).toContainText('API 36.1');
  mock.jobs = [];
  await page.getByRole('button', { name: 'Обновить данные', exact: true }).click();
  await expect(list).toHaveCount(0);
  mock.jobs = [waiting('outside', '34')];
  await page.clock.runFor(20_100);
  await expect(list).toContainText('API 34');
  expect(mock.catalogs).toBe(1);
});

test('viewers see updates without build permissions, retaining the last good snapshot when the builder is offline', async ({ page }) => {
  await page.clock.install();
  await page.route('**/api/me', route => route.fulfill({ json: { user: {
    id: 'u1', username: 'observer', role: 'user', permissions: ['sessions.view', 'images.view'],
  } } }));
  await page.route('**/api/hosts', route => route.fulfill({ json: { hosts: [] } }));
  const { mock, list } = await setup(page, [running()]);
  await expect(list.getByRole('button')).toHaveCount(0);
  mock.offline = true;
  await page.clock.runFor(4100);
  await expect(list.getByRole('alert')).toContainText('Связь со сборщиком потеряна');
  await expect(list).toContainText('#29 exporting layers');
  mock.offline = false;
  mock.jobs = [{ ...running(), state: 'validating' }];
  await page.clock.runFor(4100);
  await expect(list.getByRole('alert')).toHaveCount(0);
  await expect(list.locator('li[data-state="validating"]')).toBeVisible();
  expect(mock.catalogs).toBe(0);
});

test('cancellation is bound to the displayed host and job; a stale GET cannot restore a cancelled item', async ({ page }) => {
  await page.clock.install();
  const { mock, rows } = await setup(page, [waiting('b', '35'), waiting('a', '35'), running()]);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let pending = false;
  await page.route(snapshot, async route => {
    pending = true;
    const jobs = mock.jobs;
    await blocked;
    await route.fulfill({ json: { builder, jobs, recorded: [] } });
  }, { times: 1 });
  const calls: unknown[] = [];
  await page.route('**/api/admin/emulator-images/builds/*/cancel', async route => {
    const request = route.request();
    calls.push([request.method(), new URL(request.url()).pathname.split('/').at(-2), request.postDataJSON()]);
    const cancelled = { ...mock.jobs[1], state: 'cancelled' };
    mock.jobs = mock.jobs.filter(job => job.id !== 'a');
    await route.fulfill({ json: { jobs: [cancelled] } });
  });
  await page.clock.runFor(4100);
  await expect.poll(() => pending).toBe(true);
  try {
    await rows.nth(1).getByRole('button', { name: /Отменить сборку/ }).click();
    await expect(rows).toHaveCount(2);
    expect(calls).toEqual([['POST', 'a', { builderHostId: builder.id }]]);
  } finally { release(); }
  await expect.poll(() => mock.reads).toBeGreaterThan(1);
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText('Место в очереди: 1');
  await expect(rows.first().getByRole('button', { name: /Остановить сборку/ })).toBeEnabled();
});

test('a late publication refresh cannot overwrite the cache of a newly selected node', async ({ page }) => {
  await page.clock.install();
  await page.route('**/api/hosts', async route => {
    const { hosts } = await (await route.fetch()).json();
    await route.fulfill({ json: { hosts: [builder, { id: 'h2', name: 'worker-02' }].map(host => ({ ...hosts[0], ...host })) } });
  });
  let unblock!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  let delayFirst = false, started = false;
  await page.route('**/api/admin/image-management/cache/*', async route => {
    const hostId = new URL(route.request().url()).pathname.split('/').at(-1);
    if (delayFirst && hostId === 'h1') { started = true; await blocked; }
    await route.fulfill({ json: { hostId, items: [{ id: 'sha256:' + 'b'.repeat(64), tags: [], digests: [],
      package: hostId === 'h1' ? 'image-on-first' : 'image-on-second', sizeBytes: 1024, uses: [], blockers: [] }] } });
  });
  const { mock } = await setup(page, [running()]);
  await page.getByRole('button', { name: 'Кэш узлов', exact: true }).click();
  const table = page.locator('.image-inventory table');
  await expect(table).toContainText('image-on-first');
  mock.jobs = [{ ...running(), state: 'done' }];
  mock.recorded = ['active'];
  delayFirst = true;
  await page.clock.runFor(4100);
  await expect.poll(() => started).toBe(true);
  const old = page.waitForResponse('**/api/admin/image-management/cache/h1');
  try {
    await page.locator('.image-node-field select').selectOption('h2');
    await expect(table).toContainText('image-on-second');
  } finally { unblock(); }
  await (await old).finished();
  await page.clock.runFor(100);
  await expect(table).toContainText('image-on-second');
  await expect(table).not.toContainText('image-on-first');
});

test('a new builder can reuse a job ID without inheriting the old job log or pending cancellation', async ({ page }) => {
  await page.clock.install();
  const { mock, list, rows } = await setup(page, [running()]);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let requested = false;
  await page.route('**/api/admin/emulator-images/builds/active/cancel', async route => {
    expect(route.request().postDataJSON()).toEqual({ builderHostId: builder.id });
    requested = true;
    await held;
    await route.fulfill({ json: { jobs: [{ ...running(), state: 'cancelled' }] } });
  });
  await list.locator('summary').click();
  await expect(list.locator('pre')).toBeVisible();
  await rows.first().getByRole('button').click();
  await expect.poll(() => requested).toBe(true);
  const reply = page.waitForResponse('**/api/admin/emulator-images/builds/active/cancel');
  try {
    mock.host = { id: 'h2', name: 'worker-02' };
    mock.jobs = [{ ...running(), package: 'system-images;android-35;default;x86_64' }];
    await page.clock.runFor(4100);
    await expect(list).toContainText('worker-02');
    await expect(list.locator('pre')).toHaveCount(0);
    await expect(rows.first().getByRole('button')).toBeEnabled();
  } finally { release(); }
  await (await reply).finished();
  await page.clock.runFor(100);
  await expect(list).toContainText('API 35');
});

for (const theme of ['light', 'dark']) for (const [width, scale] of [[1440, 1], [390, 1], [900, 1.5]]) {
  test('build controls align at ' + width + 'px, ' + theme + ', scale ' + scale, viewportCase(width), async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const { list, rows } = await setup(page, queue(), theme, scale);
    await expect(page.locator('html')).toHaveAttribute('data-effective-theme', theme);
    await expect(rows).toHaveCount(3);
    await expect(page.locator('.image-inventory')).toBeVisible();
    const bounds = await rows.evaluateAll(items => items.map(item => {
      const rect = (selector: string) => item.querySelector(selector)!.getBoundingClientRect();
      const status = rect('.image-build-status'), action = rect('button'), title = rect('strong');
      return { x: action.left, right: action.right, height: action.height, middle: (status.top + status.bottom - action.top - action.bottom) / 2,
        title: title.left, gap: action.left - status.right, overflow: item.scrollWidth - item.clientWidth };
    }));
    for (const row of bounds) {
      expect(row.overflow).toBeLessThanOrEqual(1);
      expect(Math.abs(row.middle)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.title - bounds[0].title)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.x - bounds[0].x)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.right - bounds[0].right)).toBeLessThanOrEqual(1);
      expect(row.right).toBeLessThanOrEqual(width);
      expect(row.gap).toBeGreaterThanOrEqual(8);
      expect(row.height).toBeGreaterThanOrEqual(width === 390 ? 44 : 36);
    }
    if (process.env.RDF_CAPTURE_BUILDS) await page.screenshot({ path: process.env.RDF_CAPTURE_BUILDS + '/' + theme + '-' + width + '.png' });
    await list.locator('summary').first().click();
    await expect(list.locator('pre')).toBeVisible();
    expect(await list.evaluate(section => section.scrollWidth - section.clientWidth)).toBeLessThanOrEqual(1);
  });
}
