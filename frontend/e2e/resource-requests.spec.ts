import { expect, test, type Page } from '@playwright/test';
import { fixture, id, permissions } from './browser-session-fixture';

async function requests(page: Page, options: { theme?: string; scale?: number; language?: string } = {}) {
  const h = await fixture(page, { ready: false, ...options });
  const selector = { kind: 'browser', browserName: 'chromium', browserVersion: '130', browserProfile: 'managed' };
  const state = { request: null as any, fail: false, cancelAssigning: false, cancelAssigned: false, posts: [] as { key?: string; body: any }[] };
  const resource = { id: 'native-slot', kind: 'browser', platform: 'web', hostId: 'h1', deviceId: 'chromium-slot',
    name: 'Native Chromium', state: 'busy', capabilities: ['webdriver', 'video'], ...selector,
    selector: { ...selector, hostId: 'h1', deviceId: 'chromium-slot' } };
  await page.route('**/api/resources', route => route.fulfill({ json: { resources: [resource] } }));
  await page.route('**/api/queue', route => route.fulfill({ json: { entries: state.request?.state === 'waiting' ? [state.request] : [], maxEntries: 5 } }));
  await page.route('**/api/resource-requests', route => {
    if (route.request().method() === 'POST') {
      state.posts.push({ key: route.request().headers()['idempotency-key'], body: route.request().postDataJSON() });
      state.request ||= { id: 'request-1', state: 'waiting', resourceKind: 'browser', selector: route.request().postDataJSON().selector,
        sessionId: null, sessionState: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), position: 1 };
      if (state.fail) return route.fulfill({ status: 503, json: { error: 'private failure' } });
      return route.fulfill({ status: 201, json: { request: state.request } });
    }
    return route.fulfill({ json: { requests: state.request ? [state.request] : [] } });
  });
  await page.route('**/api/resource-requests/request-1', route => {
    if (route.request().method() === 'DELETE') {
      state.request.state = state.cancelAssigned ? 'assigned' : state.cancelAssigning ? 'assigning' : 'cancelled';
      if (state.cancelAssigned) state.request.sessionId = id;
      return route.fulfill({ status: state.cancelAssigned || state.cancelAssigning ? 409 : 200, json: { request: state.request } });
    }
    return route.fulfill({ json: { request: state.request } });
  });
  return { ...h, queue: state, selector };
}

async function mountManualRequest(page: Page) {
  await page.evaluate(async () => { const fixture = await import('/e2e/resource-request-form-fixture.tsx'); fixture.mountResourceRequestForm(); });
  return page.getByRole('dialog').last();
}
async function openRequest(page: Page) {
  await page.goto('/');
  return mountManualRequest(page);
}
async function openBrowserRequest(page: Page) {
  await page.goto('/');
  await page.locator('#page-heading-actions').getByRole('button', { name: 'Browser', exact: true }).click();
  return page.getByRole('dialog', { name: 'Browser', exact: true });
}
const refreshQueue = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('rdf:queue-changed')));

test('manual resource form stays styled and lazy without loading Android or legacy rental forms', async ({ page }) => {
  const legacyLoads: string[] = [];
  page.on('request', request => {
    if (/\/(?:CreateSessionModal|RentDeviceModal)\.(?:tsx|css)(?:\?|$)/.test(request.url())) legacyLoads.push(request.url());
  });
  const h = await requests(page);
  await page.goto('/');
  const actions = page.locator('#page-heading-actions');
  await expect(actions.getByRole('button')).toHaveText(['Android', 'Browser']);
  await expect(page.locator('.slots-notice')).toBeVisible();
  await expect(page.locator('.slots-notice').getByRole('button')).toHaveCount(0);
  await expect(actions.getByRole('button', { name: 'Browser', exact: true })).toBeEnabled();
  const modal = await mountManualRequest(page);
  await expect(modal.locator('.resource-request-fields select')).toHaveCount(6);
  await expect(modal.locator('button[type=submit]')).toBeEnabled();
  await page.evaluate(() => document.fonts.ready);
  const style = await modal.evaluate(element => ({
    width: element.getBoundingClientRect().width,
    backdropPosition: getComputedStyle(element.parentElement!).position,
    headerDisplay: getComputedStyle(element.querySelector('.modal-top')!).display,
    titleSize: parseFloat(getComputedStyle(element.querySelector('h2')!).fontSize),
    footerDisplay: getComputedStyle(element.querySelector('.device-request-footer')!).display,
    legacyCss: [...document.querySelectorAll('style[data-vite-dev-id]')].some(style => /CreateSessionModal\.css|RentDeviceModal\.css/.test(style.getAttribute('data-vite-dev-id') || '')),
  }));
  expect(style.width).toBeGreaterThan(500);
  expect(style.backdropPosition).toBe('fixed');
  expect(style.headerDisplay).toBe('flex');
  expect(['flex', 'grid']).toContain(style.footerDisplay);
  expect(style.titleSize).toBeGreaterThanOrEqual(22);
  expect(style.legacyCss).toBe(false);
  expect(legacyLoads).toEqual([]);
  expect(h.rentals).toEqual([]);
  expect(h.queue.posts).toEqual([]);
});

test('Browser entry stays available with an empty catalogue and never falls back to Android rental', async ({ page }) => {
  const h = await requests(page);
  await page.route('**/api/resources', route => route.fulfill({ json: { resources: [] } }));
  const modal = await openBrowserRequest(page);
  await expect(modal).toContainText('No matching resources are advertised in the catalogue yet.');
  await expect(modal.locator('button[type=submit]')).toBeDisabled();
  expect(h.queue.posts).toEqual([]);
  expect(h.rentals).toEqual([]);
});

test('Browser defaults to one concrete advertised browser and queues one request when it is busy', async ({ page }) => {
  const h = await requests(page), modal = await openRequest(page);
  for (const [label, value] of [['Browser engine', 'chromium'], ['Version', '130'], ['Profile', 'managed']]) {
    const select = modal.getByRole('combobox', { name: label, exact: true });
    await expect(select).toHaveValue(value);
    await expect(select.locator('option[value=""]')).toHaveCount(0);
  }
  await expect(modal.getByRole('combobox', { name: 'Specific instance (optional)', exact: true })).toHaveValue('');
  await modal.locator('button[type=submit]').click();
  await expect(modal).toContainText('Waiting for assignment');
  expect(h.queue.posts).toHaveLength(1);
  expect(h.queue.posts[0].body).toEqual({ selector: h.selector });
  expect(h.rentals).toEqual([]);
});

test('Browser defaults prefer a free advertised configuration and cascade explicit engine changes', async ({ page }) => {
  const h = await requests(page);
  const make = (resourceId: string, browserName: string, browserVersion: string, browserProfile: string, state: string) => ({
    id: resourceId, kind: 'browser', platform: 'web', hostId: 'h1', name: resourceId, state, capabilities: ['webdriver'], browserName, browserVersion, browserProfile,
    selector: { kind: 'browser', browserName, browserVersion, browserProfile, hostId: 'h1', deviceId: resourceId },
  });
  const resources = [make('a-busy', 'chromium', '130', 'managed', 'busy'), make('b-free', 'chromium', '132', 'debug', 'free'), make('z-free', 'firefox', '131', 'esr', 'free')];
  await page.route('**/api/resources', route => route.fulfill({ json: { resources } }));
  const modal = await openRequest(page);
  await expect(modal.getByRole('combobox', { name: 'Browser engine', exact: true })).toHaveValue('chromium');
  await expect(modal.getByRole('combobox', { name: 'Version', exact: true })).toHaveValue('132');
  await expect(modal.getByRole('combobox', { name: 'Profile', exact: true })).toHaveValue('debug');
  await modal.getByRole('combobox', { name: 'Browser engine', exact: true }).selectOption('firefox');
  await expect(modal.getByRole('combobox', { name: 'Version', exact: true })).toHaveValue('131');
  await expect(modal.getByRole('combobox', { name: 'Profile', exact: true })).toHaveValue('esr');
  await refreshQueue(page);
  await expect(modal.getByRole('combobox', { name: 'Browser engine', exact: true })).toHaveValue('firefox');
  await modal.locator('button[type=submit]').click();
  await expect(modal).toContainText('Waiting for assignment');
  expect(h.queue.posts).toHaveLength(1);
  expect(h.queue.posts[0].body).toEqual({ selector: { kind: 'browser', browserName: 'firefox', browserVersion: '131', browserProfile: 'esr' } });
});

test('busy native browser queues exact requirements without requiring an instance and opens its assignment', async ({ page }) => {
  const h = await requests(page), modal = await openRequest(page);
  await modal.getByRole('combobox', { name: 'Browser engine', exact: true }).selectOption('chromium');
  await modal.getByRole('combobox', { name: 'Version', exact: true }).selectOption('130');
  await modal.getByRole('combobox', { name: 'Profile', exact: true }).selectOption('managed');
  await expect(modal).not.toContainText('Moon');
  await modal.locator('button[type=submit]').click();
  await expect(modal).toContainText('Waiting for assignment');
  expect(h.queue.posts[0].body).toEqual({ selector: h.selector });
  expect(h.queue.posts[0].key).toBeTruthy();
  await expect(page.locator('.queue-item')).toHaveCount(1);
  await expect(page.locator('.queue-item')).toContainText('Chromium / 130 / managed');
  h.queue.request = { ...h.queue.request, state: 'assigned', sessionId: id, sessionState: 'running' };
  await refreshQueue(page);
  await expect(page).toHaveURL(new RegExp(`#/session/${id}$`));
  await expect(page.locator('.browser-session')).toBeVisible();
  expect(h.rentals).toEqual([]);
});

test('a specific busy browser keeps its exact host and device requirements', async ({ page }) => {
  const h = await requests(page), modal = await openRequest(page);
  await modal.getByRole('combobox', { name: 'Specific instance (optional)', exact: true }).selectOption('native-slot');
  await modal.locator('button[type=submit]').click();
  await expect(modal).toContainText('Waiting for assignment');
  expect(h.queue.posts[0].body).toEqual({ selector: { ...h.selector, hostId: 'h1', deviceId: 'chromium-slot' } });
  expect(h.queue.posts[0].key).toBeTruthy();
  expect(h.rentals).toEqual([]);
});

test('request requirements wait for the complete catalogue instead of reporting an empty first page', async ({ page }) => {
  const h = await requests(page);
  let release!: () => void, nextPage = false;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/resources', route => route.fulfill({ json: { resources: [], nextCursor: 'next/page', truncated: true } }));
  await page.route('**/api/resources?*', async route => {
    nextPage = true; expect(new URL(route.request().url()).searchParams.get('cursor')).toBe('next/page');
    await pending;
    await route.fulfill({ json: { resources: [{ id: 'last-page-browser', ...h.selector, hostId: 'h1', name: 'Chromium', state: 'busy',
      selector: h.selector, capabilities: ['webdriver'] }], nextCursor: null, truncated: false } });
  });
  const modal = await openRequest(page); await expect.poll(() => nextPage).toBe(true);
  await expect(modal.locator('button[type=submit]')).toBeDisabled();
  await expect(modal).not.toContainText('No matching resources'); release();
  await expect(modal.getByRole('combobox', { name: 'Browser engine', exact: true }).locator('option')).toHaveText(['Chromium']);
  await expect(modal.locator('button[type=submit]')).toBeEnabled();
});

test('uncertain POST retries retain identity until requirements change', async ({ page }) => {
  const h = await requests(page); h.queue.fail = true;
  const modal = await openRequest(page);
  await modal.locator('button[type=submit]').click(); await expect(modal.getByRole('alert')).toBeVisible();
  await modal.locator('button[type=submit]').click();
  await expect.poll(() => h.queue.posts.length).toBe(2);
  expect(h.queue.posts[0].key).toBe(h.queue.posts[1].key);
  await modal.getByRole('combobox', { name: 'Node', exact: true }).selectOption('h1');
  await modal.locator('button[type=submit]').click();
  await expect.poll(() => h.queue.posts.length).toBe(3);
  expect(h.queue.posts[2].key).not.toBe(h.queue.posts[1].key);
});

test('cancellation racing assignment keeps open and release actions, including assigning 409', async ({ page }) => {
  const h = await requests(page); h.queue.cancelAssigning = true;
  const modal = await openRequest(page); await modal.locator('button[type=submit]').click();
  await expect(modal).toContainText('Waiting for assignment');
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(modal.getByRole('alert')).toHaveCount(0);
  h.queue.request = { ...h.queue.request, state: 'assigned', sessionId: id, sessionState: 'running' };
  await refreshQueue(page);
  await expect(modal.getByRole('button', { name: 'Open session', exact: true })).toBeVisible();
  await modal.getByRole('button', { name: 'End session', exact: true }).click();
  await expect.poll(() => h.state.released).toBe(true);
  await expect(modal).toContainText('The request has ended');
  await expect(page).not.toHaveURL(new RegExp(`#/session/${id}$`));
});

test('closing the modal retains one queue row and normal cancellation removes it', async ({ page }) => {
  const h = await requests(page), modal = await openRequest(page);
  await modal.locator('button[type=submit]').click(); await expect(modal).toContainText('Waiting for assignment');
  await modal.getByRole('button', { name: 'Close', exact: true }).last().click();
  await expect(page.locator('.queue-item')).toHaveCount(1);
  await page.locator('.queue-item').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('.queue-item')).toHaveCount(0);
  expect(h.queue.request.state).toBe('cancelled');
});

test('sessions.create gates every resource request entry point', async ({ page }) => {
  await fixture(page, { permissions: permissions.filter(value => value !== 'sessions.create') });
  let reads = 0; await page.route('**/api/resources', route => { reads++; return route.fulfill({ json: { resources: [] } }); });
  await page.goto('/');
  await expect(page.locator('#page-heading-actions').getByRole('button', { name: 'Android', exact: true })).toHaveCount(0);
  await expect(page.locator('#page-heading-actions').getByRole('button', { name: 'Browser', exact: true })).toHaveCount(0);
  expect(reads).toBe(0);
});

test('assigned 409 in the legacy widget offers the actual session instead of dropping it', async ({ page }) => {
  const h = await requests(page); h.queue.cancelAssigned = true;
  const modal = await openRequest(page); await modal.locator('button[type=submit]').click();
  await expect(modal).toContainText('Waiting for assignment');
  await modal.getByRole('button', { name: 'Close', exact: true }).last().click();
  await page.locator('.queue-item').getByRole('button', { name: 'Cancel', exact: true }).click();
  const widget = page.locator('.queue-widget');
  await expect(widget.getByRole('link', { name: 'Open session', exact: true })).toHaveAttribute('href', '#/session/' + id);
  await widget.getByRole('button', { name: 'End session', exact: true }).click();
  await expect.poll(() => h.state.released).toBe(true);
});

test('role revocation discards a delayed catalogue without resurrecting the request dialog', async ({ page }) => {
  const h = await requests(page);
  let release!: () => void, started = false;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/resources', async route => { started = true; await pending; await route.fulfill({ json: { resources: [] } }).catch(() => {}); });
  const modal = await openBrowserRequest(page); await expect.poll(() => started).toBe(true);
  await page.route('**/api/me', route => route.fulfill({ json: { user: { id: 'browser-owner', username: 'browser-owner', role: 'admin', permissions: ['sessions.view'] } } }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(modal).toHaveCount(0); release();
  await expect(page.locator('#page-heading-actions').getByRole('button', { name: 'Android', exact: true })).toHaveCount(0);
  await expect(page.locator('#page-heading-actions').getByRole('button', { name: 'Browser', exact: true })).toHaveCount(0);
  expect(h.queue.posts).toHaveLength(0);
});

test('Browser opens parameters and confirmation starts one free selected browser without a second confirmation or Connect click', async ({ page }) => {
  const h = await fixture(page);
  await page.goto('/');
  expect(h.resourceRequests).toHaveLength(0);
  const button = page.locator('#page-heading-actions').getByRole('button', { name: 'Browser', exact: true });
  await button.evaluate(element => { (element as HTMLButtonElement).click(); (element as HTMLButtonElement).click(); });
  const modal = page.getByRole('dialog', { name: 'Browser', exact: true });
  await expect(modal).toBeVisible();
  await expect(modal.locator('.resource-request-fields select')).toHaveCount(5);
  await expect(modal.getByRole('combobox', { name: 'Browser engine', exact: true })).toHaveValue('chromium');
  expect(h.resourceRequests).toHaveLength(0);
  expect(h.commands.filter(command => command.path === '/session')).toHaveLength(0);
  await modal.locator('button[type=submit]').evaluate(element => { (element as HTMLButtonElement).click(); (element as HTMLButtonElement).click(); });
  await expect(page).toHaveURL(new RegExp(`#/session/${id}$`));
  await expect(page.locator('.browser-video')).toBeEnabled();
  expect(h.resourceRequests).toHaveLength(1);
  expect(h.resourceRequests[0].body).toEqual({ selector: { kind: 'browser', browserName: 'chromium', browserVersion: '130', browserProfile: 'managed' } });
  expect(h.commands.filter(command => command.path === '/session')).toHaveLength(1);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.browser-session')).toBeVisible();
  expect(h.resourceRequests).toHaveLength(1);
  expect(h.commands.filter(command => command.path === '/session')).toHaveLength(1);
});

test('busy Browser parameters queue one request only after confirmation and then show queue status', async ({ page }) => {
  const h = await requests(page), modal = await openBrowserRequest(page);
  await expect(modal.locator('.resource-request-fields select')).toHaveCount(5);
  await expect(modal.locator('button[type=submit]')).toBeEnabled();
  expect(h.queue.posts).toHaveLength(0);
  await modal.locator('button[type=submit]').click();
  await expect(modal).toContainText('Waiting for assignment');
  await expect(modal.locator('.resource-request-fields')).toHaveCount(0);
  await expect(modal.locator('button[type=submit]')).toHaveCount(0);
  expect(h.queue.posts).toHaveLength(1); expect(h.queue.posts[0].body).toEqual({ selector: h.selector });
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(modal).toContainText('The request has ended');
  expect(h.queue.request.state).toBe('cancelled');
});

test('confirmed free Browser follows asynchronous assignment without another confirmation', async ({ page }) => {
  const h = await requests(page);
  await page.route('**/api/resources', route => route.fulfill({ json: { resources: [{ id: 'free', kind: 'browser', platform: 'web',
    state: 'free', hostId: 'h1', name: 'Chromium', capabilities: ['webdriver'], ...h.selector, selector: h.selector }] } }));
  const modal = await openBrowserRequest(page);
  await expect(modal.locator('button[type=submit]')).toBeEnabled();
  expect(h.queue.posts).toHaveLength(0);
  await modal.locator('button[type=submit]').click();
  await expect(page.locator('.queue-item')).toHaveCount(1);
  await expect(modal).toContainText('Waiting for assignment');
  await expect(modal.locator('button[type=submit]')).toHaveCount(0);
  expect(h.queue.posts).toHaveLength(1);
  h.queue.request = { ...h.queue.request, state: 'assigned', sessionId: id, sessionState: 'running' };
  await refreshQueue(page);
  await expect(page).toHaveURL(new RegExp(`#/session/${id}$`));
  await expect(page.locator('.browser-video')).toBeEnabled();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(h.queue.posts).toHaveLength(1);
  expect(h.commands.filter(command => command.path === '/session')).toHaveLength(1);
});

test('the existing queue can cancel a confirmed Browser request after its dialog is closed', async ({ page }) => {
  const h = await requests(page);
  await page.route('**/api/resources', route => route.fulfill({ json: { resources: [{ id: 'free', kind: 'browser', platform: 'web',
    state: 'free', hostId: 'h1', name: 'Chromium', capabilities: ['webdriver'], ...h.selector, selector: h.selector }] } }));
  const modal = await openBrowserRequest(page);
  await modal.locator('button[type=submit]').click();
  await expect(page.locator('.queue-item')).toHaveCount(1);
  await modal.getByRole('button', { name: 'Close', exact: true }).last().click();
  await page.locator('.queue-item').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('.queue-item')).toHaveCount(0);
  await expect(page.locator('#page-heading-actions').getByRole('button', { name: 'Browser', exact: true })).toBeEnabled();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(h.queue.posts).toHaveLength(1); expect(h.queue.request.state).toBe('cancelled');
});

test('Browser retries an uncertain confirmed allocation only on explicit submit with its original idempotency key', async ({ page }) => {
  const h = await requests(page); h.queue.fail = true;
  const modal = await openBrowserRequest(page);
  await modal.locator('button[type=submit]').click();
  await expect(modal.getByRole('alert')).toBeVisible();
  expect(h.queue.posts).toHaveLength(1);
  await refreshQueue(page); expect(h.queue.posts).toHaveLength(1);
  h.queue.fail = false;
  await modal.locator('.device-request-footer .button.primary').click();
  await expect(modal).toContainText('Waiting for assignment');
  expect(h.queue.posts).toHaveLength(2); expect(h.queue.posts[0].key).toBe(h.queue.posts[1].key);
  expect(h.queue.posts[0].body).toEqual(h.queue.posts[1].body);
});

test('navigation closes pending Browser parameters without allocating from a late catalogue', async ({ page }) => {
  const h = await requests(page);
  let release!: () => void, started = false;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/resources', async route => { started = true; await pending; await route.fulfill({ json: { resources: [] } }).catch(() => {}); });
  const modal = await openBrowserRequest(page); await expect.poll(() => started).toBe(true);
  await expect(modal).toBeVisible();
  await page.evaluate(() => { location.hash = '/account'; });
  await expect(page).toHaveURL(/#\/account$/); release();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(h.queue.posts).toHaveLength(0);
});

test('a permission-generation change never remounts a pending confirmed allocation under a new identity', async ({ page }) => {
  const h = await requests(page);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let posts = 0;
  await page.route('**/api/resource-requests', async route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: { requests: [] } });
    posts++; await pending;
    await route.fulfill({ json: { request: { id: 'pending', state: 'assigned', resourceKind: 'browser', selector: h.selector,
      sessionId: id, sessionState: 'running', createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() } } }).catch(() => {});
  });
  const modal = await openBrowserRequest(page);
  await modal.locator('button[type=submit]').click(); await expect.poll(() => posts).toBe(1);
  await page.route('**/api/me', route => route.fulfill({ json: { user: { id: 'browser-owner', username: 'browser-owner', role: 'user',
    permissions: [...permissions, 'sessions.adb'] } } }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#page-heading-actions').getByRole('button', { name: 'Browser', exact: true })).toBeEnabled();
  // Returning to the original role must not revive the abandoned click.
  await page.route('**/api/me', route => route.fulfill({ json: { user: { id: 'browser-owner', username: 'browser-owner', role: 'user', permissions } } }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#page-heading-actions').getByRole('button', { name: 'Browser', exact: true })).toBeEnabled();
  release(); await refreshQueue(page);
  await expect(page).not.toHaveURL(new RegExp(`#/session/${id}$`));
  expect(posts).toBe(1);
});

for (const [width, theme, scale, language] of [
  [1440, 'light', 1, 'en'], [1440, 'dark', 1, 'en'],
  [1024, 'light', 1, 'en'], [1024, 'dark', 1, 'en'],
  [1024, 'dark', 1.5, 'de'], [1024, 'light', 1.5, 'ar'],
  [390, 'light', 1.5, 'de'], [390, 'dark', 1.5, 'ar'],
] as const) test(`request layout ${width} ${theme} ${language} ${scale}`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 1000 });
  await requests(page, { theme, scale, language });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('lang', language);
  await expect(page.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');
  await expect(page.locator('html')).toHaveAttribute('data-effective-theme', theme);
  await expect.poll(() => page.locator('html').evaluate(element => parseFloat(getComputedStyle(element).fontSize) / 16)).toBe(scale);
  const actions = page.locator('#page-heading-actions');
  await expect(actions.getByRole('button')).toHaveText(['Android', 'Browser']);
  const browserOnly = width > 540;
  if (browserOnly) await actions.getByRole('button').last().click();
  const modal = browserOnly ? page.getByRole('dialog').last() : await mountManualRequest(page);
  await expect(modal.locator('.resource-request-fields select')).toHaveCount(browserOnly ? 5 : 6);
  await expect(modal.locator('button[type=submit]')).toBeEnabled();
  await page.evaluate(() => document.fonts.ready);
  const geometry = await modal.evaluate(element => {
    const box = (node: Element) => {
      const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
      return { left, right, top, bottom, width, height };
    };
    const group = element.querySelector('.resource-request-fields')!;
    const fields = [...group.querySelectorAll('label:not(.device-request-field-wide)')].map(label => {
      const control = label.querySelector('select')!, style = getComputedStyle(control);
      return { label: box(label.querySelector('span') || label), control: box(control),
        overflow: label.scrollWidth - label.clientWidth,
        arrow: style.backgroundImage, arrowReserve: parseFloat(style.paddingInlineEnd) };
    });
    const footer = element.querySelector('.device-request-footer')!;
    const columnStarts: number[] = [];
    for (const field of fields.slice(0, -1)) if (!columnStarts.some(left => Math.abs(left - field.control.left) <= 1)) columnStarts.push(field.control.left);
    return { modal: box(element), columns: columnStarts.length, gridTracks: getComputedStyle(group).gridTemplateColumns,
      overflow: element.scrollWidth - element.clientWidth, documentOverflow: document.documentElement.scrollWidth - innerWidth,
      fields, footer: box(footer), buttons: [...footer.querySelectorAll('button')].map(box) };
  });
  await testInfo.attach('layout-geometry', { body: JSON.stringify(geometry, null, 2), contentType: 'application/json' });
  await page.screenshot({ path: testInfo.outputPath('resource-request-modal.png'), fullPage: true, animations: 'disabled' });
  expect(geometry.columns).toBe(width > 540 ? 2 : 1);
  expect(geometry.modal.left).toBeGreaterThanOrEqual(0);
  expect(geometry.modal.right).toBeLessThanOrEqual(width);
  expect(geometry.modal.top).toBeGreaterThanOrEqual(0);
  expect(geometry.modal.bottom).toBeLessThanOrEqual(1001);
  expect(geometry.overflow).toBeLessThanOrEqual(1);
  expect(geometry.documentOverflow).toBeLessThanOrEqual(1);
  for (const field of geometry.fields) {
    expect(field.control.height).toBeGreaterThanOrEqual(40);
    expect(field.control.top).toBeGreaterThanOrEqual(field.label.top);
    expect(field.control.left).toBeGreaterThanOrEqual(geometry.modal.left);
    expect(field.control.right).toBeLessThanOrEqual(geometry.modal.right);
    expect(field.overflow).toBeLessThanOrEqual(1);
    expect(field.arrow).not.toBe('none');
    expect(field.arrowReserve).toBeGreaterThanOrEqual(36);
  }
  const regular = geometry.fields;
  if (geometry.columns === 2) for (let index = 0; index + 1 < regular.length; index += 2) {
    const a = regular[index], b = regular[index + 1];
    expect(Math.abs(a.label.top - b.label.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(a.control.top - b.control.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(a.control.bottom - b.control.bottom)).toBeLessThanOrEqual(1);
  }
  for (let index = geometry.columns; index < regular.length; index++) {
    expect(Math.abs(regular[index].control.left - regular[index % geometry.columns].control.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(regular[index].control.right - regular[index % geometry.columns].control.right)).toBeLessThanOrEqual(1);
  }
  expect(geometry.buttons).toHaveLength(2);
  expect(Math.abs(geometry.buttons[0].top - geometry.buttons[1].top)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.buttons[0].bottom - geometry.buttons[1].bottom)).toBeLessThanOrEqual(1);
  expect(geometry.footer.bottom).toBeLessThanOrEqual(geometry.modal.bottom);
  for (const button of geometry.buttons) {
    expect(button.left).toBeGreaterThanOrEqual(geometry.modal.left);
    expect(button.right).toBeLessThanOrEqual(geometry.modal.right);
  }
});
