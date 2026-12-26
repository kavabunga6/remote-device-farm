import { expect, test, type Page } from '@playwright/test';

const androidId = 'cbd55091-aaaa-bbbb-cccc-000000000001';

async function openDevice(page: Page, theme: string, scale: number, savedLayout = true) {
  const sessionId = androidId;
  await page.route('**/api/me/preferences*', route => route.fulfill({ json: { preferences: { theme, fontScale: scale, fontFamily: 'system' } } }));
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  await page.route('**/api/sessions/' + sessionId, async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.session.idleExpiresAt = new Date(Date.now() + 3600000).toISOString();
    await route.fulfill({ response, json: data });
  });
  if (savedLayout) await page.addInitScript(key => {
    localStorage.setItem('rdf-session-floating-v3:' + key + ':initial:base', JSON.stringify({ front: 'tools', windows: {
      device: { left: 54, top: 64, width: 527, height: 822 }, tools: { left: 599, top: 64, width: 787, height: 426 },
    } }));
  }, 'u1:profile%3Aa11-gpu');
  await page.goto('/#/session/' + sessionId);
  await expect(page.locator('.device-status .device-resolution')).toHaveText('720 × 1280');
  await page.evaluate(() => document.fonts.ready);
}

async function measure(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) => {
      const { x, y, width, height } = document.querySelector(selector)!.getBoundingClientRect();
      return [x, y, width, height].map(Math.round);
    };
    return {
      heading: box('.session-heading'), modes: box('.workspace-mode-buttons'), device: box('.viewer-panel'),
      status: box('.device-status'), controls: box('.device-controls'), stage: box('.viewer-stage'),
      tools: box('.terminal-panel'), tabs: box('.session-tool-tabs-strip'), fps: box('.stream-fps'),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
}

for (const [theme, scale] of [['light', 1], ['dark', 1.25]] as const) {
  test('Android panels align in split and Desk at ' + theme + ' ' + scale, async ({ page }) => {
    const viewport = { width: 1440, height: 900 };
    await page.setViewportSize(viewport);
    await openDevice(page, theme, scale);
    const split = await measure(page);
    const sidebar = await page.locator('.sidebar').boundingBox();
    expect(sidebar?.width).toBeGreaterThan(0);
    const left = sidebar!.width + 24;
    // 720×1280 video fitted to the measured stage, plus padding, rail and borders.
    const fittedWidth = Math.ceil((split.stage[3] - 28) * 720 / 1280 + 28 + split.controls[2] + 2);
    const viewerWidth = Math.max(Math.round((viewport.width - left - 24) * .42), fittedWidth);
    const toolsLeft = left + viewerWidth + 22;
    expect(split.device).toEqual([left, 68, viewerWidth, 812]);
    expect(split.tools).toEqual([toolsLeft, 68, viewport.width - 24 - toolsLeft, 812]);
    expect(split.overflow).toBe(0);
    expect(split.tabs[3]).toBe(split.status[3]);
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.locator('.workspace-enter-desk').click();
    await expect(page.locator('[data-window=device]')).toBeVisible();
    const desk = await measure(page);
    expect(desk.device).toEqual([54, 64, 527, 822]);
    expect(desk.tools).toEqual([599, 64, 787, 426]);
    expect(desk.overflow).toBe(0);
    await page.locator('#tool-tab-info').click();
    await expect(page.locator('.info-panel:visible .info-row').first()).toBeVisible();
  });

  test('fresh Desk keeps both headers below the command bar at ' + theme, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openDevice(page, theme, scale, false);
    await page.locator('.workspace-enter-desk').click();
    const bar = await page.locator('.desk-command-bar').boundingBox();
    const status = await page.locator('.device-status').boundingBox();
    const tabs = await page.locator('.session-tool-tabs-strip').boundingBox();
    expect(status!.y).toBeGreaterThan(bar!.y + bar!.height);
    expect(tabs!.y).toBe(status!.y);
    expect(tabs!.height).toBe(status!.height);
  });
}

test('the overflow menu reveals a clipped tab and returns focus to the tablist', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 768 });
  await openDevice(page, 'light', 1);
  const last = page.locator('#tool-tab-performance');
  await page.locator('.more-tools').click();
  await page.locator('.more-tools + .session-menu').getByRole('button', { name: await last.innerText() }).click();
  await expect(last).toBeFocused();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#tool-panel-performance')).toBeVisible();
});

test('opening ADB from the console restores its minimized device and stays on the Desk', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 940 });
  await openDevice(page, 'light', 1);
  await page.locator('.workspace-enter-desk').click();
  const device = page.locator('[data-window=device]');
  await device.locator('[data-window-minimize=device]').click();
  await expect(device).toBeHidden();
  await page.locator('.console-catalog-toggle').click();
  await page.locator('.console-catalog-insert').filter({ hasText: /ADB/i }).first().click();
  await expect(device).toBeVisible();
  await expect(device.locator('.adb-popover')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.session-layout')).toHaveAttribute('data-workspace-mode', 'desk');
});

for (const [theme, scale] of [['light', 1], ['dark', 1.25]] as const) {
  test('portrait auto fit uses the height of a tall window and respects a manual split in ' + theme, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1310 });
    await openDevice(page, theme, scale, false);
    const sizes = () => page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const stage = box('.viewer-stage'), screen = box('.device-screen');
      const style = getComputedStyle(document.querySelector('.viewer-stage')!);
      return {
        gap: stage.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - screen.height,
        width: box('.terminal-panel').width,
        height: screen.height,
      };
    });
    const handle = page.locator('.console-width-handle');
    await expect.poll(async () => (await sizes()).gap).toBeLessThan(200);
    const auto = await sizes();
    const workWidth = await page.locator('.workspace-grid').evaluate(el => el.clientWidth);
    expect(auto.width).toBeGreaterThanOrEqual(workWidth * .4 - 23);
    expect(auto.height).toBeGreaterThan(940);
    const layout = await measure(page);
    expect(layout.device[3]).toBe(layout.tools[3]);
    expect(layout.overflow).toBeLessThanOrEqual(1);
    await page.screenshot({path: '../.tmp-quality/boot-checks/portrait-' + theme + '.png'});
    await handle.press('End');
    await expect.poll(async () => (await sizes()).height).toBeLessThan(auto.height - 100);
    await page.reload();
    await expect(page.locator('.device-status .device-resolution')).toHaveText('720 × 1280');
    await expect(page.locator('.workspace-grid')).toHaveAttribute('data-console-resized');
    await expect.poll(async () => (await sizes()).height).toBeLessThan(auto.height - 100);
    await handle.dblclick();
    await expect(page.locator('.workspace-grid')).not.toHaveAttribute('data-console-resized');
    await expect.poll(async () => (await sizes()).height).toBeCloseTo(auto.height, 0);
    expect(await page.evaluate(() => localStorage.getItem('rdf-console-width'))).toBeNull();
    await page.setViewportSize({ width: 1100, height: 1100 });
    await expect.poll(async () => (await sizes()).width).toBeGreaterThanOrEqual(320);
    expect((await measure(page)).overflow).toBeLessThanOrEqual(1);
  });
}
