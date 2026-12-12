import { expect, test, type Page } from '@playwright/test';
import { fixture, id } from './browser-session-fixture';

const androidId = 'cbd55091-aaaa-bbbb-cccc-000000000001';

async function openDevice(page: Page, ios: boolean, theme: string, scale: number, savedLayout = true) {
  const sessionId = ios ? id : androidId;
  if (ios) {
    const h = await fixture(page, { kind: 'ios-simulator', language: 'ru', theme, scale });
    Object.assign(h.session, { platform: 'ios', osVersion: '27.2', profileName: 'iPhone 18 Pro',
      capabilities: ['touch', 'keys', 'rotate', 'screenshot', 'logs', 'install', 'ui', 'crash-reports'] });
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 1206; canvas.height = 2622;
      return canvas.toDataURL().split(',')[1]!;
    });
    await page.route('**/ios/control', route => route.fulfill({ json: { available: true } }));
    await page.route('**/screenshot', route => route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') }));
  } else {
    await page.route('**/api/me/preferences*', route => route.fulfill({ json: { preferences: { theme, fontScale: scale, fontFamily: 'system' } } }));
    await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
    await page.route('**/api/sessions/' + sessionId, async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.session.idleExpiresAt = new Date(Date.now() + 3600000).toISOString();
      await route.fulfill({ response, json: data });
    });
  }
  if (savedLayout) await page.addInitScript(key => {
    localStorage.setItem('rdf-session-floating-v3:' + key + ':initial:base', JSON.stringify({ front: 'tools', windows: {
      device: { left: 54, top: 64, width: 527, height: 822 }, tools: { left: 599, top: 64, width: 787, height: 426 },
    } }));
  }, ios ? 'browser-owner:ios%3Asimulator' : 'u1:profile%3Aa11-gpu');
  await page.goto('/#/session/' + sessionId);
  await expect(page.locator('.device-status .device-resolution')).toHaveText(ios ? '1206 × 2622' : '720 × 1280');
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
  test('Android and iOS share panel geometry in split and Desk at ' + theme + ' ' + scale, async ({ browser }) => {
    const viewport = { width: 1440, height: 900 };
    const android = await browser.newPage({ viewport }), ios = await browser.newPage({ viewport });
    try {
      await openDevice(android, false, theme, scale);
      await openDevice(ios, true, theme, scale);
      const split = await measure(android);
      expect(split.device).toEqual([24, 68, 585, 812]);
      expect(split.tools).toEqual([631, 68, 785, 812]);
      expect(split.overflow).toBe(0);
      expect(split.tabs[3]).toBe(split.status[3]);
      await expect.poll(() => measure(ios)).toEqual(split);
      for (const device of [android, ios]) {
        await device.setViewportSize({ width: 1440, height: 940 });
        await device.locator('.workspace-enter-desk').click();
        await expect(device.locator('[data-window=device]')).toBeVisible();
      }
      const desk = await measure(android);
      expect(desk.device).toEqual([54, 64, 527, 822]);
      expect(desk.tools).toEqual([599, 64, 787, 426]);
      await expect.poll(() => measure(ios)).toEqual(desk);

      const infoHeading = async (device: Page, id: string) => {
        await device.locator('#tool-tab-' + id).click();
        const panel = device.locator('.info-panel:visible');
        await expect(panel.locator('.info-row').first()).toBeVisible();
        return panel.locator('.info-head h2').boundingBox();
      };
      expect(await infoHeading(ios, 'ios-information')).toEqual(await infoHeading(android, 'info'));
    } finally { await Promise.all([android.close(), ios.close()]); }
  });
}

for (const ios of [false, true]) {
  test(`fresh ${ios ? 'iOS' : 'Android'} Desk keeps both headers below the command bar`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openDevice(page, ios, 'light', 1, false);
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
  await openDevice(page, false, 'light', 1);
  const last = page.locator('#tool-tab-artifacts');
  await page.locator('.more-tools').click();
  await page.locator('.more-tools + .session-menu').getByRole('button', { name: await last.innerText() }).click();
  await expect(last).toBeFocused();
  await expect(last).toHaveAttribute('aria-selected', 'true');
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#tool-panel-artifacts')).toBeVisible();
});

test('opening ADB from the console restores its minimized device and stays on the Desk', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 940 });
  await openDevice(page, false, 'light', 1);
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
