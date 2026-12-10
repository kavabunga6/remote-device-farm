import { expect, test, type Locator, type Page } from '@playwright/test';

const sessionUrl = '/#/session/cbd55091-aaaa-bbbb-cccc-000000000001';

function logicalBounds(panel: Locator) {
  return panel.evaluate((element: HTMLElement) => ({
    left: element.style.left, top: element.style.top, width: element.style.width, height: element.style.height,
  }));
}

async function openDesk(page: Page) {
  await page.setViewportSize({ width: 1536, height: 900 });
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  await page.goto(sessionUrl);
  const layout = page.locator('.session-layout');
  await layout.locator('[data-workspace-choice=desk]').click();
  await expect(layout).toHaveAttribute('data-workspace-mode', 'desk');
  return {
    layout,
    device: layout.locator('[data-window=device]'),
    tools: layout.locator('[data-window=tools]'),
    logs: layout.locator('[data-window="widget:logs"]'),
  };
}

test('Android Desk minimizes every window without losing mounted tool state or geometry', async ({ page }) => {
  const desk = await openDesk(page);
  await desk.tools.locator('.terminal-input input').fill('getprop ro.product.model');
  await desk.device.locator('.device-screen canvas').evaluate(element => element.setAttribute('data-retained-canvas', 'yes'));
  await desk.tools.locator('#tool-tab-logs').press('Alt+Enter');
  await expect(desk.logs).toBeVisible();
  await desk.logs.evaluate(element => element.setAttribute('data-retained-logcat', 'yes'));
  const original = await Promise.all([desk.device, desk.tools, desk.logs].map(logicalBounds));

  for (const [name, panel] of [['widget:logs', desk.logs], ['tools', desk.tools], ['device', desk.device]] as const) {
    await panel.locator(`[data-window-minimize="${name}"]`).click();
    await expect(panel).toBeHidden();
    await expect(page.locator(`[data-desk-restore="${name}"]`)).toBeVisible();
  }
  const bubble = page.locator('[data-desk-restore="widget:logs"]');
  const fixed = (await bubble.boundingBox())!;
  await desk.layout.locator('.desk-zoom-out').click();
  await page.mouse.move(80, 130);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(350, 290, { steps: 6 });
  await page.mouse.up({ button: 'right' });
  const after = (await bubble.boundingBox())!;
  expect(after.x).toBeCloseTo(fixed.x, 0);
  expect(after.y).toBeCloseTo(fixed.y, 0);
  expect(after.width).toBeCloseTo(fixed.width, 0);

  for (const [index, name, panel] of [[0, 'device', desk.device], [1, 'tools', desk.tools], [2, 'widget:logs', desk.logs]] as const) {
    await page.locator(`[data-desk-restore="${name}"]`).click();
    await expect(panel).toBeVisible();
    expect(await logicalBounds(panel)).toEqual(original[index]);
  }
  await expect(desk.tools.locator('.terminal-input input')).toHaveValue('getprop ro.product.model');
  await expect(desk.device.locator('.device-screen canvas')).toHaveAttribute('data-retained-canvas', 'yes');
  await expect(desk.logs).toHaveAttribute('data-retained-logcat', 'yes');
});

test('Android Desk restores minimized windows through overview and remembers minimization after reload', async ({ page }) => {
  const desk = await openDesk(page);
  await desk.tools.locator('#tool-tab-logs').press('Alt+Enter');
  await desk.logs.locator('[data-window-minimize="widget:logs"]').click();
  await desk.tools.locator('[data-window-minimize=tools]').click();
  await page.reload();
  await expect(desk.layout).toHaveAttribute('data-workspace-mode', 'desk');
  await expect(desk.tools).toBeHidden();
  await expect(desk.logs).toBeHidden();
  await expect(page.locator('[data-desk-restore=tools]')).toBeVisible();
  await expect(page.locator('[data-desk-restore="widget:logs"]')).toBeVisible();

  await desk.layout.locator('.desk-overview-trigger').click();
  await page.locator('[data-overview-window="widget:logs"]').click();
  await expect(desk.logs).toBeVisible();
  await expect(desk.logs.locator('.floating-window-move')).toBeFocused();
  await expect(desk.tools).toBeHidden();
  await desk.logs.locator('.desk-widget-dock').click();
  await expect(desk.tools).toBeVisible();
  await expect(desk.tools.locator('#tool-tab-logs')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-desk-restore=tools]')).toHaveCount(0);

  await desk.tools.locator('[data-window-minimize=tools]').click();
  await desk.layout.locator('.desk-command-exit').click();
  await expect(desk.layout).toHaveAttribute('data-workspace-mode', 'split');
  await expect(page.locator('[data-desk-restore]')).toHaveCount(0);
  await expect(desk.layout.locator('.tool-panel:not(.desk-widget)')).toBeVisible();
});

for (const theme of ['light', 'dark']) {
  test(`Android Desk minimize controls align in ${theme} with larger text`, async ({ page }, testInfo) => {
    await page.route('**/api/me/preferences*', route => route.fulfill({ json: {
      preferences: { theme, fontFamily: 'system', fontScale: 1.25, defaultAdbKeyId: null },
    } }));
    const desk = await openDesk(page);
    await page.evaluate(() => document.fonts.ready);
    const controls = await desk.device.locator('.control-group-layout').evaluate(group => {
      const buttons = Array.from(group.querySelectorAll(':scope > button'));
      return buttons.map(button => { const bounds = button.getBoundingClientRect(); return { left: bounds.left, right: bounds.right, width: bounds.width, height: bounds.height }; });
    });
    expect(controls.length).toBe(3);
    expect(Math.max(...controls.map(button => button.left)) - Math.min(...controls.map(button => button.left))).toBeLessThanOrEqual(1);
    expect(Math.max(...controls.map(button => button.right)) - Math.min(...controls.map(button => button.right))).toBeLessThanOrEqual(1);
    expect(Math.max(...controls.map(button => button.height)) - Math.min(...controls.map(button => button.height))).toBeLessThanOrEqual(1);
    await desk.tools.locator('#tool-tab-logs').press('Alt+Enter');
    const header = await desk.logs.locator('.desk-widget-header').evaluate(group =>
      Array.from(group.querySelectorAll('button')).map(button => { const bounds = button.getBoundingClientRect(); return { top: bounds.top, bottom: bounds.bottom }; }));
    expect(Math.max(...header.map(button => button.top)) - Math.min(...header.map(button => button.top))).toBeLessThanOrEqual(1);
    expect(Math.max(...header.map(button => button.bottom)) - Math.min(...header.map(button => button.bottom))).toBeLessThanOrEqual(1);
    await desk.tools.locator('[data-window-minimize=tools]').click();
    await desk.logs.locator('[data-window-minimize="widget:logs"]').click();
    await page.screenshot({ path: testInfo.outputPath(`android-minimized-${theme}.png`), animations: 'disabled' });
  });
}
