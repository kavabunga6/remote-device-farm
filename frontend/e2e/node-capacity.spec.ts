import { includeViewport } from './viewport';
import { expect, test } from '@playwright/test';

test('slot CPU cannot exceed the emulator capacity after rounding up the system reserve', async ({ page }) => {
  await page.route('**/api/hosts', async route => {
    const inventory = await (await route.fetch()).json();
    const host = inventory.hosts.find((item: { id: string }) => item.id === 'h1');
    Object.assign(host, { slotCpu: 4, slotMode: 'manual', policySupported: true, cpuBudget: 9 });
    Object.assign(host.metrics, { cpuCores: 12, cpuAllocatableCores: 12 });
    await route.fulfill({ json: inventory });
  });
  await page.goto('/#/admin/nodes?host=h1');
  const cpu = page.locator('#node-slot-cpu');
  await expect(page.locator('#node-cpu-limit')).toContainText('Всего 12 CPU, в резерве для системы 3');
  await expect(cpu).toHaveAttribute('max', '9');
  await cpu.fill('10');
  await expect(cpu).toHaveValue('9');
});

test('switching to zero dynamic capacity does not submit a hidden manual CPU edit', async ({ page }) => {
  await page.route('**/api/hosts', async route => {
    const inventory = await (await route.fetch()).json();
    const host = inventory.hosts.find((item: { id: string }) => item.id === 'h1');
    Object.assign(host, { slotCpu: 4, slotMode: 'manual', policySupported: true, cpuBudget: 9 });
    Object.assign(host.metrics, { cpuCores: 12, cpuAllocatableCores: 0 });
    await route.fulfill({ json: inventory });
  });
  await page.goto('/#/admin/nodes?host=h1');
  const cpu = page.locator('#node-slot-cpu');
  await cpu.fill('5');
  const modes = page.locator('.node-slot-mode label');
  await modes.last().click();
  await expect(cpu).toBeDisabled();
  await expect(cpu).toHaveValue('4');
  await modes.first().click();
  await expect(cpu).toHaveValue('5');
  await modes.last().click();
  await page.route('**/api/admin/hosts/h1/settings', route => route.fulfill({ status: 409, json: { error: { code: 'test_only' } } }));
  const saved = page.waitForRequest(request => request.method() === 'PATCH' && request.url().endsWith('/api/admin/hosts/h1/settings'));
  await page.locator('button[form="node-settings-form"]').click();
  expect((await saved).postDataJSON()).toMatchObject({ slotCpu: 4, slotMode: 'dynamic' });
});

for (const theme of ['light', 'dark']) {
  test('node capacity respects advertised limits and control alignment in ' + theme, async ({ page }) => {
    await page.route('**/api/me/preferences*', route => route.fulfill({ json: {
      preferences: { theme, fontScale: 1, fontFamily: 'system', defaultAdbKeyId: null },
    } }));
    await page.route('**/api/hosts', async route => {
      const response = await route.fetch();
      const inventory = await response.json();
      const host = inventory.hosts.find((item: { id: string }) => item.id === 'h1');
      Object.assign(host, { slotMode: 'manual', manualSlots: 32, policySupported: true });
      Object.assign(host.metrics, { maxNodeSlots: 128, dynamicSlotLimit: 96, cpuCores: 2048, cpuAllocatableCores: 2048, memoryAllocatableMb: 999999 });
      await route.fulfill({ response, json: inventory });
    });
    await page.goto('/#/admin/nodes?host=h1');
    const manual = page.locator('#node-manual-slots');
    await expect(page.locator('html')).toHaveAttribute('data-effective-theme', theme);
    await expect(manual).toBeVisible();
    await expect(manual).toHaveAttribute('max', '128');
    await expect(page.locator('.node-manual-slots p')).toContainText('128');
    for (const slots of [31, 32, 33, 128, 129]) {
      await manual.fill(String(slots));
      expect(await manual.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(slots <= 128);
    }
    await manual.fill('128');
    for (const width of [1440, 920, 390]) {
      if (!includeViewport(width)) continue;
      await page.setViewportSize({ width, height: 900 });
      if (width === 390) await page.evaluate(() => { document.documentElement.style.fontSize = '125%'; });
      const boxes = await page.locator('.node-limit-grid input, #node-manual-slots').evaluateAll(elements =>
        elements.map(el => {
          const { top, height, left, right } = el.getBoundingClientRect();
          return { top, height, left, right };
        }));
      expect(boxes).toHaveLength(3);
      for (const box of boxes) {
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(width);
        expect(Math.abs(boxes[0].height - box.height)).toBeLessThanOrEqual(1);
      }
      if (boxes[1].right <= boxes[2].left) expect(Math.abs(boxes[1].top - boxes[2].top)).toBeLessThanOrEqual(1);
      expect(await page.locator('.node-dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.locator('#node-cpu-limit').evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await page.screenshot({ path: `../.tmp-ui/node-capacity/${theme}-${width}.png` });
    }
    await page.locator('.node-slot-mode label').last().click();
    await expect(page.locator('.node-capacity-stats dd').first()).toHaveText('96');
  });
}
