import { expect, test } from '@playwright/test';
import { selectDeviceView } from './device-workspace';

const id = 'cbd55091-aaaa-bbbb-cccc-000000000001';

for (const theme of ['light', 'dark']) {
  test('desktop information reports the actual guest identity on refresh · ' + theme, async ({ page }, info) => {
    await page.setViewportSize({ width: theme === 'light' ? 1440 : 1280, height: 900 });
    await page.addInitScript(() => localStorage.setItem('rdf.language', 'ru'));
    await page.route('**/api/me/preferences*', route => route.fulfill({ json: {
      preferences: { theme, fontScale: 1, fontFamily: 'system', defaultAdbKeyId: null },
    } }));
    const serial = 'RDF0123456789ABCDEF';
    let displayName: string | undefined = serial;
    await page.route('**/api/sessions/' + id + '/device-info', async route => {
      const data = await (await route.fetch()).json();
      data.device = { ...data.device, displayName, serial };
      await route.fulfill({ json: data });
    });
    await page.goto('/#/session/' + id);
    await expect(page.locator('html')).toHaveAttribute('data-effective-theme', theme);
    await selectDeviceView(page, 'tools');
    await page.getByRole('tab', { name: 'Сведения', exact: true }).click();
    const panel = page.locator('.info-panel:visible');
    const nameRow = panel.locator('.info-row').filter({ hasText: 'Имя в Android' });
    const serialRow = panel.locator('.info-row').filter({ hasText: 'Серийный номер' });
    const refresh = panel.locator('.info-head .log-actions button').last();
    await expect(nameRow.locator('dd button')).toHaveText(serial);
    await expect(serialRow.locator('dd button')).toHaveText(serial);
    displayName = 'Android QA 5';
    await refresh.click();
    await expect(nameRow.locator('dd button')).toHaveText(displayName);
    await expect(serialRow.locator('dd button')).toHaveText(serial);
    const cells = await panel.locator('.info-group').first().locator('.info-row dd').evaluateAll(nodes =>
      nodes.map(node => ({ left: node.getBoundingClientRect().left, overflow: node.scrollWidth - node.clientWidth })));
    expect(cells.length).toBeGreaterThan(2);
    for (const cell of cells) {
      expect(Math.abs(cell.left - cells[0].left)).toBeLessThanOrEqual(1);
      expect(cell.overflow).toBeLessThanOrEqual(1);
    }
    await panel.locator('.info-group').first().screenshot({ path: info.outputPath('details.png') });
    displayName = undefined; // Older agents omit the name. Never infer it from the serial.
    await refresh.click();
    await expect(nameRow).toHaveCount(0);
    await expect(serialRow.locator('dd button')).toHaveText(serial);
  });
}
