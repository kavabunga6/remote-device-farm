import { expect, test, type Page } from '@playwright/test';
import { fixture, id, permissions } from './browser-session-fixture';

async function wheelCommands(page: Page, h: Awaited<ReturnType<typeof fixture>>) {
  const wheels: Record<string, unknown>[] = [];
  for (const command of ['execute/sync', 'actions']) await page.route(`**/api/sessions/${id}/webdriver/session/current-manual/${command}`, route => {
    const request = route.request(), body = request.postDataJSON();
    h.commands.push({ path: `/session/current-manual/${command}`, method: request.method(), body,
      manual: request.headers()['x-rdf-webdriver-client'] });
    if (h.state.fail) return route.fulfill({ status: h.state.fail, json: { value: { error: h.state.failCode } } });
    if (command === 'actions') wheels.push(body.actions[0].actions[0]);
    return route.fulfill({ json: { value: command === 'actions' ? null : {
      screenX: 0, screenY: 0, outerWidth: 1280, outerHeight: 720, innerWidth: 1280, innerHeight: 635,
      devicePixelRatio: 1, screenWidth: 1280, screenHeight: 720,
    } } });
  });
  return wheels;
}

async function wheelAtCanvas(page: Page, deltaY: number, deltaMode = 0) {
  const canvas = page.locator('.browser-video canvas'), bounds = (await canvas.boundingBox())!;
  await canvas.dispatchEvent('wheel', { deltaY, deltaMode, cancelable: true, clientX: bounds.x + bounds.width / 2, clientY: bounds.y + bounds.height / 2 });
}

async function openTools(page: Page) { await page.locator('#tool-tab-browser-controls').click(); }

for (const width of [1280, 390]) for (const theme of ['light', 'dark']) {
  test(`observation layout ${width} ${theme} RTL enlarged text`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const h = await fixture(page, { permissions: ['sessions.view'], mode: 'automation', theme, scale: 1.3, language: 'ar' });
    await page.goto(`/#/session/${id}`);
    await expect(page.locator('.browser-video canvas')).toBeVisible();
    await expect(page.locator('.browser-mode')).toHaveText('عرض فقط');
    await expect(page.locator('.browser-notice')).toHaveCount(0);
    await expect(page.locator('.browser-text, .browser-navigation, .browser-toolbar input, .browser-go, .browser-connect, .browser-screen-controls, .browser-endpoint')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    expect(await page.locator('.browser-session').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(page.getByRole('button', { name: 'الدخول إلى ملء الشاشة' })).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath(`viewer-${width}-${theme}.png`), fullPage: true });
    await page.locator('.browser-fullscreen').click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.className)).toBe('browser-screen');
    const bounds = (await page.locator('.browser-video canvas').boundingBox())!;
    expect(bounds.width / bounds.height).toBeCloseTo(16 / 9, 1);
    expect(bounds.x).toBeGreaterThanOrEqual(0); expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(901);
    await page.screenshot({ path: testInfo.outputPath(`fullscreen-${width}-${theme}.png`) });
    await page.locator('.browser-fullscreen').click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
    expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]); expect(h.android).toEqual([]);
  });
}

test('native fullscreen preserves the canvas and stream, restores focus and keeps Escape local', async ({ page }, testInfo) => {
  const h = await fixture(page, { permissions: ['sessions.view'], mode: 'automation' });
  await page.goto(`/#/session/${id}`);
  const canvas = page.locator('.browser-video canvas'); await expect(canvas).toBeVisible();
  await canvas.evaluate(node => { (window as any).originalCanvas = node; });
  await expect.poll(() => h.streams.length).toBeGreaterThan(0);
  const subscriptions = h.streams.length;
  const fullscreen = page.locator('.browser-fullscreen');
  for (let i = 0; i < 2; i++) {
    await fullscreen.click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.className)).toBe('browser-screen');
    await expect(fullscreen).toHaveAttribute('aria-pressed', 'true');
    if (i === 0) {
      await page.keyboard.press('Escape');
      expect(h.inputs).toEqual([]);
      if (await page.evaluate(() => document.fullscreenElement !== null)) {
        testInfo.annotations.push({ type: 'verification-limit', description: 'Injected Escape does not reach browser chrome in headless Chromium; native API exit is exercised instead.' });
        await page.evaluate(() => document.exitFullscreen());
      }
    } else await fullscreen.click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
    await expect(fullscreen).toHaveAttribute('aria-pressed', 'false');
    await expect(fullscreen).toBeFocused();
    expect(await canvas.evaluate(node => node === (window as any).originalCanvas)).toBe(true);
  }
  expect(h.streams).toHaveLength(subscriptions); expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]);
});

test('fullscreen rejection is generic and unsupported mode never claims native fullscreen', async ({ page }) => {
  const h = await fixture(page, { permissions: ['sessions.view'] });
  await page.goto(`/#/session/${id}`);
  await page.evaluate(() => { Element.prototype.requestFullscreen = async () => { throw new Error('private/token/path'); }; });
  await page.getByRole('button', { name: 'Enter fullscreen', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Could not change fullscreen mode. Try again.');
  await expect(page.locator('.browser-session')).not.toContainText('private/token/path');
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  await page.reload();
  await page.evaluate(() => Object.defineProperty(document, 'fullscreenEnabled', { value: false, configurable: true }));
  // A metadata render rechecks feature availability without replacing the viewer.
  await expect(page.getByRole('button', { name: 'Enter fullscreen', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  expect(h.commands).toEqual([]);
});

for (const denied of ['sessions.control', 'sessions.files', 'sessions.console']) {
  test(`missing ${denied} hides only manual controls`, async ({ page }) => {
    const h = await fixture(page, { permissions: permissions.filter(value => value !== denied) });
    await page.goto(`/#/session/${id}`);
    await expect(page.locator('.browser-video canvas')).toBeVisible();
    await expect(page.locator('.browser-text, .browser-navigation, .browser-toolbar input, .browser-go, .browser-connect, .browser-screen-controls, .browser-endpoint')).toHaveCount(0);
    await page.locator('.browser-video canvas').dispatchEvent('wheel', { deltaY: 120, deltaMode: 0 });
    expect(h.inputs).toEqual([]); expect(h.commands).toEqual([]);
  });
}

test('manual wheel uses bounded viewport W3C actions and does not send local Escape', async ({ page }) => {
  const h = await fixture(page, { mode: 'manual' });
  const wheels = await wheelCommands(page, h);
  await page.goto(`/#/session/${id}`);
  const canvas = page.locator('.browser-video canvas');
  await expect(canvas).toBeVisible();
  await wheelAtCanvas(page, 20); expect(wheels).toEqual([]); expect(h.inputs).toEqual([]);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.locator('.browser-video')).toBeEnabled();
  for (const [deltaY, deltaMode, expected] of [[50.4, 0, 50], [2, 1, 32], [-2, 2, -1000]]) {
    const count = wheels.length;
    await wheelAtCanvas(page, deltaY, deltaMode);
    await expect.poll(() => wheels.length).toBe(count + 1);
    expect(wheels.at(-1)).toMatchObject({ type: 'scroll', origin: 'viewport', deltaX: 0, deltaY: expected, duration: 0 });
    await expect(page.locator('.browser-video')).toBeEnabled();
  }
  await canvas.hover(); await page.mouse.wheel(0, 120);
  await expect.poll(() => wheels.at(-1)?.deltaY).toBe(120);
  expect(h.inputs).toEqual([]);
  await expect(page.locator('.browser-video')).toBeEnabled();
  await page.keyboard.press('Escape'); expect(h.inputs.filter(value => value.key === 'Escape')).toHaveLength(0);
  await openTools(page); await page.getByRole('button', { name: 'Esc', exact: true }).click();
  await expect.poll(() => h.inputs.filter(value => value.key === 'Escape').length).toBe(1);
});

test('frozen video, hidden documents and an automation conflict cannot receive wheel input', async ({ page }) => {
  await page.clock.install(); const h = await fixture(page, { mode: 'manual' });
  const wheels = await wheelCommands(page, h);
  await page.goto(`/#/session/${id}`); await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const canvas = page.locator('.browser-video canvas'); await expect(page.locator('.browser-video')).toBeEnabled();
  h.state.stalled = true; await page.clock.runFor(4300);
  await wheelAtCanvas(page, 120); expect(wheels).toEqual([]);
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await wheelAtCanvas(page, 120); expect(wheels).toEqual([]);
  h.state.stalled = false;
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.locator('.browser-video')).toBeEnabled(); h.state.fail = 409;
  await wheelAtCanvas(page, 120); await expect(page.locator('.browser-video')).toBeDisabled();
  expect(wheels).toHaveLength(0); expect(h.commands.at(-1)?.path).toMatch(/execute\/sync$/);
  await expect(page.locator('.browser-mode')).toHaveText('Read-only viewing');
  await wheelAtCanvas(page, 120); expect(wheels).toHaveLength(0); expect(h.inputs).toHaveLength(0);
});

test('wheel flood is single flight, commands disable text, and drafts clear after permission loss', async ({ page }) => {
  const h = await fixture(page, { mode: 'manual' });
  await wheelCommands(page, h);
  await page.goto(`/#/session/${id}`); await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await openTools(page);
  const text = page.locator('.browser-text input');
  await expect(text).toBeEnabled(); await text.fill('do not type automatically');
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const received: Record<string, unknown>[] = [];
  await page.route(`**/api/sessions/${id}/webdriver/session/current-manual/actions`, async route => {
    received.push(route.request().postDataJSON().actions[0].actions[0]); await pending;
    await route.fulfill({ json: { value: null } });
  });
  await page.locator('canvas').evaluate(node => {
    const bounds = node.getBoundingClientRect();
    for (let i = 0; i < 100; i++) node.dispatchEvent(new WheelEvent('wheel', { deltaY: 50, cancelable: true, bubbles: true,
      clientX: bounds.x + bounds.width / 2, clientY: bounds.y + bounds.height / 2 }));
  });
  await expect.poll(() => received.length).toBe(1); await expect(text).toBeEnabled();
  expect(received[0]).toMatchObject({ type: 'scroll', origin: 'viewport', deltaY: 50, deltaX: 0 });
  release(); await expect.poll(() => received.length).toBe(2); expect(received[1].deltaY).toBe(1000);
  await expect(text).toHaveValue('do not type automatically');
  let releaseCommand!: () => void;
  const command = new Promise<void>(resolve => { releaseCommand = resolve; });
  await page.route(`**/api/sessions/${id}/browser/input`, async route => {
    if (route.request().postDataJSON().key !== 'Enter') return route.fallback();
    await command; await route.fulfill({ json: { ok: true } });
  });
  await page.getByRole('button', { name: 'Enter', exact: true }).click();
  await expect(text).toBeDisabled(); releaseCommand(); await expect(text).toBeEnabled();
  h.session.capabilities = ['video'];
  await expect(page.locator('.browser-text')).toHaveCount(0);
  h.session.capabilities = ['webdriver', 'video'];
  await expect(page.locator('.browser-text input')).toHaveValue('');
  expect(h.inputs.filter(value => value.kind === 'text')).toHaveLength(0);
});

test('focused desktop keyboard replaces duplicate farm navigation without issuing a URL command', async ({ page }) => {
  const h = await fixture(page, { mode: 'manual' });
  await page.goto(`/#/session/${id}`); expect(h.commands).toEqual([]);
  await expect(page.locator('.browser-navigation, .browser-toolbar input, .browser-go')).toHaveCount(0);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const canvas = page.locator('.browser-video canvas'), bounds = (await canvas.boundingBox())!;
  await canvas.click({ position: { x: bounds.width / 2, y: bounds.height * .075 } });
  await expect(page.locator('.browser-video')).toBeFocused();
  await page.keyboard.type('ya.ru'); await page.keyboard.press('Enter');
  await expect.poll(() => h.inputs.filter(value => value.kind === 'key' && value.key === 'Enter').length).toBe(1);
  expect(h.inputs.filter(value => value.kind === 'text').map(value => value.text).join('')).toBe('ya.ru');
  expect(h.inputs[0]).toMatchObject({ kind: 'click', driverId: 'current-manual' });
  expect(h.commands.some(value => value.method === 'POST' && value.path.endsWith('/url'))).toBe(false);
  expect(h.commands.some(value => value.path === '/session')).toBe(false);
});

test('endpoint details remain discoverable on mobile with token guidance inside', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, { theme: 'dark', scale: 1.3 }); await page.goto(`/#/session/${id}`);
  await openTools(page);
  await expect(page.locator('#tool-tab-browser-webdriver')).toBeVisible();
  await expect(page.locator('.browser-endpoint')).not.toBeVisible();
  await page.locator('#tool-tab-browser-webdriver').click();
  await expect(page.locator('.browser-endpoint input')).toHaveValue(new RegExp(`/api/sessions/${id}/webdriver$`));
  await expect(page.getByText('For automation, supply your existing API token separately. The endpoint contains no credentials.')).toBeVisible();
  expect(await page.locator('.browser-session').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test('connection guidance is visible before attachment and technical details stay keyboard-accessible inside Tools', async ({ page }) => {
  const h = await fixture(page, { mode: 'automation' }); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Live video');
  await expect(page.locator('.browser-mode')).toHaveText('Read-only viewing');
  await expect(page.locator('.browser-notice')).toHaveCount(0);
  await expect(page.locator('.browser-session')).not.toContainText('H.264 video shows the full');
  const guide = page.locator('#browser-connection-help');
  await expect(guide).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveAttribute('aria-describedby', 'browser-connection-help');
  const endpointTab = page.locator('#tool-tab-browser-webdriver'); await endpointTab.focus(); await page.keyboard.press('Enter');
  await expect(guide).toBeVisible();
  await expect(guide).toContainText('only when automation has finished');
  await expect(page.locator('.browser-endpoint')).toContainText('API token separately');
  await page.keyboard.press('Home'); await expect(page.locator('.browser-endpoint')).not.toBeVisible();
  await expect(page.locator('#tool-tab-browser-controls')).toBeFocused();
  await expect(guide).toBeVisible();
  expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]);
});
