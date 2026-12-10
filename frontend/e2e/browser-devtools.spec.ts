import { test, expect, type Page } from '@playwright/test';
import { fixture, id } from './browser-session-fixture';

const isolated = 'https://devtools.example';
const pages = [{ id: 'tab-a', type: 'page', title: 'First inspected page' }, { id: 'tab-b', type: 'page', title: 'Second inspected page' }];

async function inspectorFrame(page: Page) {
  const frame = () => page.frames().find(candidate => candidate.url().startsWith(isolated));
  await expect.poll(() => Boolean(frame())).toBe(true);
  const inspector = frame()!;
  await inspector.waitForLoadState('domcontentloaded');
  return inspector;
}

async function setup(page: Page, options: Parameters<typeof fixture>[1] = {}, capability = true) {
  const h = await fixture(page, { mode: 'manual', ...options });
  if (capability) h.session.capabilities.push('devtools');
  const calls: { method: string; path: string; body: any }[] = [], frameRequests: string[] = [];
  let minted = 0;
  await page.route(`**/api/sessions/${id}/devtools/**`, route => {
    const request = route.request(), url = new URL(request.url()), body = request.postData() ? request.postDataJSON() : null;
    calls.push({ method: request.method(), path: url.pathname, body });
    if (h.state.mode !== 'manual' || h.state.closed || !h.session.capabilities.includes('devtools'))
      return route.fulfill({ status: 409, json: { error: { code: 'browser_devtools_unavailable' } } });
    if (url.pathname.endsWith('/targets')) {
      expect(url.searchParams.get('driverId')).toBe(h.state.driverId);
      return route.fulfill({ json: { driverId: h.state.driverId, targets: pages, devtoolsOrigin: isolated } });
    }
    expect(request.method()).toBe('POST'); expect(url.pathname.endsWith('/tickets')).toBeTruthy();
    expect(body).toEqual({ driverId: h.state.driverId, targetId: expect.stringMatching(/^tab-[ab]$/) }); minted++;
    return route.fulfill({ json: { ticket: 'a'.repeat(42) + String(minted), expiresAt: new Date(Date.now() + 30_000).toISOString(),
      wsPath: `/api/sessions/${id}/devtools`, devtoolsOrigin: isolated } });
  });
  // This is a wrapper/SOP fixture, not evidence that the official DevTools frontend works live.
  await page.context().route(isolated + '/**', route => {
    frameRequests.push(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>Controlled DevTools fixture</title><p>Controlled isolated frontend</p>' });
  });
  return { ...h, calls, frameRequests, minted: () => minted };
}

async function show(page: Page) {
  await page.locator('.browser-connect').click();
  await expect(page.locator('.browser-video')).toBeEnabled();
  await page.locator('#tool-tab-browser-devtools').click();
  await expect(page.locator('.browser-devtools')).toBeVisible();
  await expect(page.locator('.browser-devtools select option')).toHaveCount(3);
}

async function detachDevtools(page: Page) {
  const tab = page.locator('#tool-tab-browser-devtools');
  await tab.focus(); await page.keyboard.press('Alt+Enter');
  await expect(page.locator('[data-window="widget:browser-devtools"]')).toBeVisible();
}

test('DevTools requires a selected tab and explicit Open and embeds only the isolated fixed bootstrap', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const h = await setup(page); await page.goto(`/#/session/${id}`); await show(page);
  expect(h.minted()).toBe(0); await expect(page.locator('.browser-devtools iframe')).toHaveCount(0);
  await page.locator('.browser-devtools select').selectOption('tab-b'); await page.locator('.browser-devtools-open').click();
  const frame = page.locator('.browser-devtools iframe'); await expect(frame).toBeVisible();
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin');
  await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer'); await expect(frame).toHaveAttribute('credentialless', '');
  const url = new URL((await frame.getAttribute('src'))!);
  expect(url.origin).toBe(isolated); expect(url.pathname).toBe('/devtools/open.html'); expect(url.search).toBe('');
  expect(decodeURIComponent(url.hash.slice(1))).toMatch(new RegExp(`^/api/sessions/${id}/devtools\\?ticket=[a-z0-9]+$`));
  await expect.poll(() => h.frameRequests.length).toBe(1); expect(new URL(h.frameRequests[0]).search).toBe('');
  await expect.poll(() => page.frames().some(candidate => candidate.url().startsWith(isolated))).toBe(true);
  const content = await inspectorFrame(page);
  expect(await content.evaluate(() => { try { void window.parent.document.body; return 'accessible'; } catch { return 'blocked'; } })).toBe('blocked');
  const screen = (await page.locator('.browser-screen').boundingBox())!, dock = (await page.locator('.browser-tools').boundingBox())!, picture = (await frame.boundingBox())!;
  expect(dock.x).toBeGreaterThanOrEqual(screen.x + screen.width - 1); expect(dock.x + dock.width).toBeLessThanOrEqual(1921);
  expect(Math.abs(dock.y - screen.y)).toBeLessThanOrEqual(1);
  expect(picture.width).toBeGreaterThan(100); expect(picture.height).toBeGreaterThan(100);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('devtools-normal-grid.png'), animations: 'disabled' });
  await page.locator('.browser-devtools-close').click(); await expect(frame).toHaveCount(0); expect(h.minted()).toBe(1);
  await expect(page.locator('#tool-tab-browser-devtools')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#tool-tab-browser-devtools')).toBeFocused();
});

test('browser close and reopening discard the old iframe and target selection without automatic ticket creation', async ({ page }) => {
  const h = await setup(page); await page.goto(`/#/session/${id}`); await show(page);
  await page.locator('.browser-devtools select').selectOption('tab-a'); await page.locator('.browser-devtools-open').click();
  await expect(page.locator('.browser-devtools iframe')).toBeVisible(); expect(h.minted()).toBe(1);
  h.state.closed = true; await expect(page.locator('.browser-closed')).toBeVisible(); await expect(page.locator('.browser-devtools iframe')).toHaveCount(0);
  await page.locator('.browser-reopen').click(); await expect(page.locator('.browser-video')).toBeEnabled();
  await expect(page.locator('.browser-devtools select')).toHaveValue(''); expect(h.minted()).toBe(1);
  await page.locator('.browser-devtools select').selectOption('tab-b'); await page.locator('.browser-devtools-open').click();
  await expect(page.locator('.browser-devtools iframe')).toBeVisible(); expect(h.minted()).toBe(2);
  h.session.capabilities.splice(h.session.capabilities.indexOf('devtools'), 1);
  await expect(page.locator('.browser-devtools iframe')).toHaveCount(0); expect(h.minted()).toBe(2);
});

for (const options of [{ permissions: ['sessions.view'] }, { access: 'view' }, { owner: 'another-owner' }]) {
  test(`DevTools has no authority for ${Object.keys(options)[0]}`, async ({ page }) => {
    const h = await setup(page, options); await page.goto(`/#/session/${id}`); await expect(page.locator('.browser-session')).toBeVisible();
    await expect(page.locator('#tool-tab-browser-devtools')).toHaveCount(0); expect(h.calls).toEqual([]); expect(h.minted()).toBe(0);
  });
}

test('a provider without DevTools capability never exposes the entry point', async ({ page }) => {
  const h = await setup(page, {}, false); await page.goto(`/#/session/${id}`); await page.locator('.browser-connect').click();
  await expect(page.locator('.browser-video')).toBeEnabled(); await expect(page.locator('#tool-tab-browser-devtools')).toHaveCount(0); expect(h.calls).toEqual([]);
});

test('automation ownership cannot list targets or mint a debugger ticket', async ({ page }) => {
  const h = await setup(page, { mode: 'automation' }); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-devtools')).toBeVisible();
  await expect(page.locator('.browser-devtools-open')).toBeDisabled(); expect(h.calls).toEqual([]);
  await page.locator('.browser-connect').click(); await expect(page.locator('.browser-video')).toBeDisabled(); expect(h.minted()).toBe(0); expect(h.calls).toEqual([]);
});

test('DevTools Desk geometry and visibility persist without restoring a target or one-use ticket', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); const h = await setup(page); await page.goto(`/#/session/${id}`); await show(page);
  await page.locator('[data-workspace-choice=desk]').click();
  await detachDevtools(page);
  const widget = page.locator('[data-window="widget:browser-devtools"]'); await expect(widget).toBeVisible();
  const grip = widget.locator('.floating-window-move[data-window-move="widget:browser-devtools"]'); await grip.click();
  const first = (await widget.boundingBox())!, handle = (await grip.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2); await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 50, handle.y + handle.height / 2 + 25, { steps: 5 }); await page.mouse.up();
  await expect.poll(async () => (await widget.boundingBox())!.x).toBeGreaterThan(first.x + 30);
  const corner = widget.locator('[data-window-resize="widget:browser-devtools"][data-direction=se]'), resize = (await corner.boundingBox())!;
  await page.mouse.move(resize.x + resize.width / 2, resize.y + resize.height / 2); await page.mouse.down();
  await page.mouse.move(resize.x + resize.width / 2 + 50, resize.y + resize.height / 2 + 25, { steps: 5 }); await page.mouse.up();
  const saved = await widget.evaluate(element => { const s = getComputedStyle(element); return { width: parseFloat(s.width), height: parseFloat(s.height) }; });
  expect(saved.width).toBeGreaterThan(first.width + 30);
  await page.reload(); await expect(widget).toBeVisible();
  const restored = await widget.evaluate(element => { const s = getComputedStyle(element); return { width: parseFloat(s.width), height: parseFloat(s.height) }; });
  expect(Math.abs(restored.width - saved.width)).toBeLessThanOrEqual(1); expect(Math.abs(restored.height - saved.height)).toBeLessThanOrEqual(1);
  await expect(page.locator('.browser-devtools iframe')).toHaveCount(0); expect(h.minted()).toBe(0);
  await page.locator('.browser-connect').click(); await expect(page.locator('.browser-video')).toBeEnabled();
  await expect(page.locator('.browser-devtools select')).toHaveValue('');
  await page.locator('.desk-overview-trigger').click(); await expect(page.locator('[data-overview-window="widget:browser-devtools"]')).toBeVisible(); await page.keyboard.press('Escape');
  await widget.locator('.desk-widget-dock').click(); await expect(widget).toHaveCount(0);
  await expect(page.locator('#tool-tab-browser-devtools')).toHaveAttribute('aria-selected', 'true');
  await page.reload(); await expect(widget).toHaveCount(0); await expect(page.locator('#tool-tab-browser-devtools')).toBeVisible();
  expect(h.minted()).toBe(0);
});

test('DevTools detaches, minimizes and returns to a tab without reloading its inspector context', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const h = await setup(page); await page.goto(`/#/session/${id}`); await show(page);
  await page.locator('[data-workspace-choice=desk]').click();
  const widget = page.locator('[data-window="widget:browser-devtools"]');
  await expect(widget).toHaveCount(0); await expect(page.locator('.browser-tools .browser-devtools')).toBeVisible();
  await expect(page.locator('.browser-devtools select option')).toHaveCount(3);
  await page.locator('.browser-devtools select').selectOption('tab-a'); await page.locator('.browser-devtools-open').click();
  await expect(page.locator('.browser-devtools iframe')).toBeVisible(); await expect.poll(() => h.frameRequests.length).toBe(1);
  expect(h.minted()).toBe(1);
  const frame = page.locator('.browser-devtools iframe'), firstUrl = await frame.getAttribute('src');
  const inspector = await inspectorFrame(page);
  await inspector.evaluate(() => { document.body.dataset.contextMarker = 'preserved'; });
  await detachDevtools(page); await expect(widget.locator('.desk-widget-dock')).toBeVisible();
  await expect(page.locator('.browser-tools .browser-devtools')).toHaveCount(0);
  await frame.evaluate(element => { element.dataset.preservedInspector = 'true'; });
  await widget.locator('[data-window-minimize="widget:browser-devtools"]').click();
  await expect(widget).not.toBeVisible(); await expect(frame).toHaveCount(1);
  await expect(frame).toHaveAttribute('src', firstUrl!);
  expect(h.minted()).toBe(1); expect(h.frameRequests).toHaveLength(1);
  await page.locator('[data-desk-restore="widget:browser-devtools"]').click();
  await expect(widget).toBeVisible();
  await expect(frame).toBeVisible(); await expect(frame).toHaveAttribute('src', firstUrl!);
  await expect(frame).toHaveAttribute('data-preserved-inspector', 'true');
  await expect(page.locator('.browser-devtools select')).toHaveValue('tab-a');
  expect(h.minted()).toBe(1); expect(h.frameRequests).toHaveLength(1);
  expect(await inspector.evaluate(() => document.body.dataset.contextMarker)).toBe('preserved');
  await widget.locator('.desk-widget-dock').click(); await expect(widget).toHaveCount(0);
  await expect(page.locator('#tool-tab-browser-devtools')).toHaveAttribute('aria-selected', 'true');
  await expect(frame).toBeVisible(); expect(await inspector.evaluate(() => document.body.dataset.contextMarker)).toBe('preserved');
  expect(h.minted()).toBe(1); expect(h.frameRequests).toHaveLength(1);
});

test('dragging a DevTools tab previews the live tool without a title ghost or reloading the inspector', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1000 });
  const h = await setup(page); await page.goto(`/#/session/${id}`); await show(page); await page.locator('[data-workspace-choice=desk]').click();
  await page.locator('.browser-devtools select').selectOption('tab-a'); await page.locator('.browser-devtools-open').click();
  await expect(page.locator('.browser-devtools iframe')).toBeVisible(); await expect.poll(() => h.frameRequests.length).toBe(1);
  const inspector = await inspectorFrame(page);
  await inspector.evaluate(() => { document.body.dataset.contextMarker = 'drag-context'; });
  const tab = page.locator('#tool-tab-browser-devtools'), rect = (await tab.boundingBox())!;
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2); await page.mouse.down();
  await page.mouse.move(450, 180, { steps: 12 }); await page.mouse.move(450, 181);
  const preview = page.locator('[data-widget-preview="browser-devtools"]'); await expect(preview).toBeVisible();
  await expect(preview.locator('iframe')).toBeVisible(); expect(await preview.evaluate(element => Boolean(element.closest('[inert]')))).toBe(true);
  const size = (await preview.boundingBox())!; expect(size.width).toBeGreaterThan(400); expect(size.height).toBeGreaterThan(300);
  expect(await inspector.evaluate(() => document.body.dataset.contextMarker)).toBe('drag-context'); expect(h.frameRequests).toHaveLength(1);
  await page.mouse.up(); const widget = page.locator('[data-window="widget:browser-devtools"]'); await expect(widget).toBeVisible(); await expect(preview).toHaveCount(0);
  expect(await inspector.evaluate(() => document.body.dataset.contextMarker)).toBe('drag-context');
  await widget.locator('.desk-widget-dock').click(); await expect(page.locator('#tool-tab-browser-devtools')).toHaveAttribute('aria-selected', 'true');
  expect(await inspector.evaluate(() => document.body.dataset.contextMarker)).toBe('drag-context'); expect(h.frameRequests).toHaveLength(1); expect(h.minted()).toBe(1);
});

test('Browser Tools uses ordinary accessible tabs and detaches each authorized tool independently', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); const h = await setup(page);
  await page.goto(`/#/session/${id}`); await show(page);
  const tabs = page.locator('.browser-tools [role=tab]'); await expect(tabs).toHaveCount(4);
  await expect(page.locator('#tool-tab-browser-devtools')).toHaveAttribute('aria-selected', 'true');
  await page.locator('#tool-tab-browser-devtools').focus(); await page.keyboard.press('End');
  await expect(page.locator('#tool-tab-browser-webdriver')).toBeFocused(); await expect(page.locator('.browser-endpoint input')).toBeVisible();
  await expect(page.locator('.browser-endpoint input')).toHaveValue(new RegExp(`/api/sessions/${id}/webdriver$`));
  await page.keyboard.press('Home'); await expect(page.locator('#tool-tab-browser-devtools')).toBeFocused();
  await page.locator('[data-workspace-choice=desk]').click();
  await page.locator('#tool-tab-browser-controls').click(); await page.locator('.browser-text input').fill('retained controls');
  await page.locator('#tool-tab-browser-controls').focus(); await page.keyboard.press('Alt+Enter');
  const controls = page.locator('[data-window="widget:browser-controls"]'); await expect(controls).toBeVisible();
  await expect(controls.locator('.browser-text input')).toHaveValue('retained controls');
  await controls.locator('[data-window-minimize="widget:browser-controls"]').click();
  await expect(page.locator('[data-desk-restore="widget:browser-controls"]')).toBeVisible();
  await page.locator('[data-desk-restore="widget:browser-controls"]').click(); await controls.locator('.desk-widget-dock').click();
  await expect(page.locator('#tool-tab-browser-controls')).toHaveAttribute('aria-selected', 'true'); await expect(page.locator('.browser-tools .browser-text input')).toHaveValue('retained controls');
  expect(h.minted()).toBe(0);
});

test('an unsupported atomic move discards the consumed inspector without replaying its ticket', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const h = await setup(page); await page.goto(`/#/session/${id}`); await show(page); await page.locator('[data-workspace-choice=desk]').click();
  await page.locator('.browser-devtools select').selectOption('tab-a'); await page.locator('.browser-devtools-open').click();
  await expect(page.locator('.browser-devtools iframe')).toBeVisible(); await expect.poll(() => h.frameRequests.length).toBe(1);
  await page.evaluate(() => Object.defineProperty(Element.prototype, 'moveBefore', { configurable: true, value: undefined }));
  await detachDevtools(page); await expect(page.locator('.browser-devtools iframe')).toHaveCount(0);
  await expect(page.locator('.browser-devtools select')).toHaveValue('');
  expect(h.minted()).toBe(1); expect(h.frameRequests).toHaveLength(1);
});

test('a saved docked DevTools layout remains an ordinary Tools tab when opening Desk', async ({ page }) => {
  await setup(page);
  await page.addInitScript(() => {
    localStorage.setItem('rdf-browser-devtools-visible-v1:browser-owner', 'true');
    localStorage.setItem('rdf-session-desk-widget-v1:browser-owner:browser%3Adesktop:browser-devtools', 'null');
    sessionStorage.setItem('rdf-session-view:browser-owner:bdb00000-1111-2222-3333-444444444444', 'desk');
  });
  await page.goto(`/#/session/${id}`);
  await expect(page.locator('[data-window="widget:browser-devtools"]')).toHaveCount(0);
  await expect(page.locator('.browser-tools .browser-devtools')).toBeVisible();
  await expect(page.locator('#tool-tab-browser-devtools')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.browser-devtools iframe')).toHaveCount(0);
});

test('Browser and Tools minimize independently, preserve inputs and restore through the screen-fixed bubbles', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 }); await setup(page);
  await page.goto(`/#/session/${id}`); await show(page); await page.locator('[data-workspace-choice=desk]').click();
  // Bring Tools forward, because a newly opened DevTools window may overlap it.
  await page.locator('.desk-overview-trigger').click(); await page.locator('[data-overview-window=tools]').click();
  await page.locator('#tool-tab-browser-controls').click();
  await page.locator('.browser-tools input[type=text]').fill('keep this text');
  await page.locator('[data-window-minimize=tools]').click();
  await expect(page.locator('.browser-tools')).not.toBeVisible();
  await page.locator('[data-window-minimize=device]').click();
  await expect(page.locator('.browser-screen')).not.toBeVisible();
  const bubbles = page.locator('[data-desk-restore]'); await expect(bubbles).toHaveCount(2); await page.evaluate(() => document.fonts.ready);
  const before = await bubbles.first().boundingBox();
  await page.locator('.desk-zoom-in').click();
  const after = await bubbles.first().boundingBox();
  expect(after).toEqual(before);
  await page.screenshot({ path: testInfo.outputPath('browser-minimized-windows.png'), animations: 'disabled' });
  await page.locator('[data-desk-restore=tools]').click(); await expect(page.locator('.browser-tools input[type=text]')).toHaveValue('keep this text');
  await page.locator('[data-window-minimize=tools]').click();
  await page.reload(); await expect(page.locator('[data-desk-restore]')).toHaveCount(2);
  await page.locator('[data-desk-restore=tools]').click(); await expect(page.locator('.browser-tools')).toBeVisible();
  await page.locator('[data-desk-restore=device]').click(); await expect(page.locator('.browser-screen')).toBeVisible();
});

test('a minimum-width DevTools Desk widget keeps large controls and its isolated frame inside the window', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 }); await setup(page, { theme: 'dark', scale: 1.5, language: 'de' });
  await page.goto(`/#/session/${id}`); await show(page); await page.locator('[data-workspace-choice=desk]').click();
  await detachDevtools(page);
  const widget = page.locator('[data-window="widget:browser-devtools"]'); await expect(widget).toBeVisible();
  const edge = widget.locator('[data-window-resize="widget:browser-devtools"][data-direction=e]'), before = (await widget.boundingBox())!, grip = (await edge.boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2); await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 - before.width + 400, grip.y + grip.height / 2, { steps: 10 }); await page.mouse.up();
  await expect.poll(async () => (await widget.boundingBox())!.width).toBeLessThanOrEqual(402);
  await page.locator('.browser-devtools select').selectOption('tab-a'); await page.locator('.browser-devtools-open').click();
  const frame = page.locator('.browser-devtools iframe'); await expect(frame).toBeVisible();
  const outer = (await widget.boundingBox())!, inner = (await frame.boundingBox())!;
  expect(inner.width).toBeGreaterThan(100); expect(inner.height).toBeGreaterThan(0);
  expect(inner.x).toBeGreaterThanOrEqual(outer.x); expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width + 1);
  expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height + 1);
  const controls = await page.locator('.browser-devtools-controls').evaluate(element => Array.from(element.querySelectorAll('select,button')).map(node => {
    const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom };
  }));
  for (const control of controls) { expect(control.x).toBeGreaterThanOrEqual(outer.x); expect(control.x + control.width).toBeLessThanOrEqual(outer.x + outer.width + 1); }
  for (let i = 0; i < controls.length; i++) for (const second of controls.slice(i + 1)) {
    const first = controls[i]; if (Math.min(first.bottom, second.bottom) - Math.max(first.y, second.y) > 2) {
      expect(Math.abs(first.y - second.y)).toBeLessThanOrEqual(1); expect(Math.abs(first.bottom - second.bottom)).toBeLessThanOrEqual(1);
    }
  }
  await page.screenshot({ path: testInfo.outputPath('devtools-narrow.png'), animations: 'disabled' });
});

for (const [width, height, theme, scale, language] of [
  [1024, 900, 'light', 1, 'en'], [1920, 1080, 'dark', 1, 'en'], [1280, 1000, 'dark', 1.5, 'de'], [1920, 1080, 'light', 1.5, 'ar'],
] as const) test(`DevTools controls align in ${width} ${theme} ${language} ${scale}`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height }); await setup(page, { theme, scale, language }); await page.goto(`/#/session/${id}`); await show(page);
  const desk = page.locator('.browser-session'); if (!await desk.getAttribute('data-desk')) await page.locator('[data-workspace-choice=desk]').click();
  await detachDevtools(page);
  await expect(page.locator('[data-window="widget:browser-devtools"]')).toBeVisible(); await page.evaluate(() => document.fonts.ready);
  const geometry = await page.locator('.browser-devtools-controls').evaluate(element => {
    const controls = Array.from(element.querySelectorAll('select,button')).map(node => { const r = node.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; });
    const pairs = controls.flatMap((first, i) => controls.slice(i + 1).filter(second => Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top) > 2).map(second => ({ top: Math.abs(first.top - second.top), bottom: Math.abs(first.bottom - second.bottom) })));
    const outer = element.getBoundingClientRect(); return { pairs, controls, outer: { left: outer.left, right: outer.right }, overflow: document.documentElement.scrollWidth - innerWidth };
  });
  expect(geometry.overflow).toBeLessThanOrEqual(1);
  for (const pair of geometry.pairs) { expect(pair.top).toBeLessThanOrEqual(1); expect(pair.bottom).toBeLessThanOrEqual(1); }
  for (const control of geometry.controls) { expect(control.left).toBeGreaterThanOrEqual(geometry.outer.left - 1); expect(control.right).toBeLessThanOrEqual(geometry.outer.right + 1); }
  await page.screenshot({ path: testInfo.outputPath('devtools-controls.png'), animations: 'disabled' });
});

for (const [width, theme, scale, language] of [
  [1440, 'light', 1, 'en'], [1024, 'dark', 1.5, 'ar'],
] as const) test(`Desk minimize controls and bubbles align in ${width} ${theme} ${language}`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 1000 }); await setup(page, { theme, scale, language });
  await page.goto(`/#/session/${id}`); await show(page); await page.locator('[data-workspace-choice=desk]').click();
  await detachDevtools(page);
  await page.evaluate(() => document.fonts.ready);
  const controls = await page.locator('.browser-toolbar').evaluate(element => {
    return Array.from(element.querySelectorAll(':scope > button:not(.floating-window-move)')).map(button => {
      const rect = button.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, height: rect.height, center: rect.top + rect.height / 2 };
    });
  });
  for (const first of controls) for (const second of controls) {
    if (Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top) > 2) {
      expect(Math.abs(first.top - second.top)).toBeLessThanOrEqual(1); expect(Math.abs(first.bottom - second.bottom)).toBeLessThanOrEqual(1);
    }
  }
  await page.locator('[data-window-minimize="widget:browser-devtools"]').click();
  await page.locator('.desk-overview-trigger').click(); await page.locator('[data-overview-window=tools]').click();
  await page.locator('[data-window-minimize=tools]').click();
  await page.locator('.desk-overview-trigger').click(); await page.locator('[data-overview-window=device]').click();
  await page.locator('[data-window-minimize=device]').click();
  const geometry = await page.locator('.desk-minimized-windows').evaluate(element => {
    const r = element.getBoundingClientRect(); const bubbles = Array.from(element.querySelectorAll('button')).map(button => {
      const rect = button.getBoundingClientRect(); return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
    });
    return { top: r.top, right: r.right, bubbles, overflow: document.documentElement.scrollWidth - innerWidth };
  });
  expect(geometry.overflow).toBeLessThanOrEqual(1); expect(geometry.top).toBeGreaterThanOrEqual(40); expect(geometry.right).toBeLessThanOrEqual(width - 10);
  expect(geometry.bubbles).toHaveLength(3);
  expect(Math.max(...geometry.bubbles.map(bubble => bubble.right))).toBeGreaterThanOrEqual(width - 20);
  for (const first of geometry.bubbles) for (const second of geometry.bubbles) if (Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top) > 2) {
    expect(Math.abs(first.top - second.top)).toBeLessThanOrEqual(1); expect(Math.abs(first.bottom - second.bottom)).toBeLessThanOrEqual(1);
  }
  await page.screenshot({ path: testInfo.outputPath('browser-minimized-alignment.png'), animations: 'disabled' });
});

for (const [width, theme, scale, language] of [
  [1024, 'light', 1, 'en'], [2560, 'dark', 1, 'en'], [1920, 'light', 1.5, 'ar'],
] as const) test(`Browser stays primary at ${width} ${theme} ${language} ${scale}`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 1080 }); await setup(page, { theme, scale, language });
  await page.goto(`/#/session/${id}`); await show(page); await page.evaluate(() => document.fonts.ready);
  const geometry = await page.locator('.browser-workspace').evaluate(element => {
    const box = (node: Element) => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    return { workspace: box(element), screen: box(element.querySelector('.browser-screen')!), tools: box(element.querySelector('.browser-tools')!), canvas: box(element.querySelector('canvas')!), overflow: document.documentElement.scrollWidth - innerWidth };
  });
  expect(geometry.overflow).toBeLessThanOrEqual(1); expect(geometry.canvas.width / geometry.canvas.height).toBeCloseTo(16 / 9, 2);
  if (geometry.workspace.width <= 850) {
    expect(geometry.screen.width).toBeGreaterThan(620); expect(geometry.canvas.width).toBeGreaterThan(620);
    expect(Math.abs(geometry.screen.width - geometry.workspace.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.tools.width - geometry.screen.width)).toBeLessThanOrEqual(1);
    expect(geometry.tools.top).toBeGreaterThanOrEqual(geometry.screen.bottom + 8);
    expect(geometry.screen.height - geometry.canvas.height).toBeLessThan(150);
  } else {
    expect(geometry.screen.width).toBeGreaterThan(geometry.tools.width);
    expect(Math.abs(geometry.screen.top - geometry.tools.top)).toBeLessThanOrEqual(1);
  }
  const tabs = page.locator('.browser-tools [role=tab]'); await expect(tabs).toHaveCount(4);
  await page.locator('#tool-tab-browser-devtools').focus(); await page.keyboard.press('End');
  await expect(page.locator('#tool-tab-browser-webdriver')).toBeFocused(); await expect(page.locator('.browser-endpoint input')).toBeVisible();
  await page.keyboard.press('Home'); await expect(page.locator('#tool-tab-browser-devtools')).toBeFocused();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: testInfo.outputPath('browser-primary-layout.png'), animations: 'disabled' });
});
