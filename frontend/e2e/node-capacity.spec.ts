import { expect, test } from '@playwright/test';

for (const theme of ['light', 'dark']) {
  test('node capacity respects advertised limits and control alignment in ' + theme, async ({ page }) => {
    await page.addInitScript(theme => localStorage.setItem('rdf.theme', theme), theme);
    await page.route('**/api/hosts', async route => {
      const response = await route.fetch();
      const inventory = await response.json();
      const host = inventory.hosts.find((item: { id: string }) => item.id === 'h1');
      Object.assign(host, { slotMode: 'manual', manualSlots: 32, policySupported: true });
      Object.assign(host.metrics, { maxNodeSlots: 128, dynamicSlotLimit: 96, cpuAllocatableCores: 2048, memoryAllocatableMb: 999999 });
      await route.fulfill({ response, json: inventory });
    });
    await page.goto('/#/admin/nodes?host=h1');
    const manual = page.locator('#node-manual-slots');
    await expect(manual).toBeVisible();
    await expect(manual).toHaveAttribute('max', '128');
    await expect(page.locator('.node-manual-slots p')).toContainText('128');
    for (const slots of [31, 32, 33, 128, 129]) {
      await manual.fill(String(slots));
      expect(await manual.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(slots <= 128);
    }
    await manual.fill('128');
    for (const width of [1440, 920, 390]) {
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
    }
    await page.locator('.node-slot-mode label').last().click();
    await expect(page.locator('.node-capacity-stats dd').first()).toHaveText('96');
  });
}
