import { expect, test } from '@playwright/test';

for (const [width, height, theme, fontScale, edit] of [
  [1366, 768, 'light', 1, true],
  [1440, 900, 'dark', 1.5, true],
  [1708, 1330, 'light', 1.25, true],
  [1920, 1080, 'dark', 1, false],
] as const) {
  test(`profile ${edit ? 'editor' : 'creation'} scrolls under fixed actions at ${width} ${theme} ${fontScale}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.route('**/api/me/preferences', route => route.fulfill({ json: {
      preferences: { theme, fontFamily: 'system', fontScale, defaultAdbKeyId: null },
    } }));
    await page.goto('/#/admin/profiles');
    await page.locator(edit ? '.admin-profile-row .card-primary-action' : '.admin-profile-heading-actions button.primary').first().click();
    const dialog = page.locator('.profile-modal');
    const area = dialog.locator('.profile-editor-body');
    const first = dialog.locator('#profile-general-heading');
    const last = dialog.locator('#profile-docker-help');
    const header = dialog.locator('.profile-editor-header');
    const footer = dialog.locator('.profile-editor-footer');
    await expect(area).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-effective-theme', theme);
    await page.evaluate(() => document.fonts.ready);
    const fixed = async () => [await header.boundingBox(), await footer.boundingBox(), await page.evaluate(() => scrollY)];
    const initial = await fixed();
    const top = (await first.boundingBox())!.y;
    const bounds = (await area.boundingBox())!;
    const drift = await area.locator('.profile-editor-fields').first().evaluate(group => {
      const rects = Array.from(group.querySelectorAll('input'), field => field.getBoundingClientRect());
      const [id, name, version, image] = rects;
      return Math.max(Math.abs(id.top - name.top), Math.abs(id.bottom - name.bottom),
        Math.abs(version.top - image.top), Math.abs(version.bottom - image.bottom),
        Math.abs(version.left - id.left), Math.abs(image.left - name.left));
    });
    expect(drift).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath('profile-top.png') });
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.mouse.wheel(0, 420);
    await expect.poll(async () => (await first.boundingBox())!.y).toBeLessThan(top - 100);
    await page.mouse.wheel(0, 8000);
    await expect(last).toBeInViewport({ ratio: 0.99 });
    await expect(footer.locator('button[type="submit"]')).toBeInViewport({ ratio: 0.99 });
    expect(await fixed()).toEqual(initial);
    await page.screenshot({ path: info.outputPath('profile-bottom.png') });
    await page.mouse.wheel(0, -8000);
    await expect.poll(async () => (await first.boundingBox())!.y).toBeCloseTo(top, 0);
    expect(await fixed()).toEqual(initial);

    const groups = area.locator('details.settings-disclosure');
    await expect(groups).toHaveCount(5);
    const name = groups.first().locator('.profile-editor-fields input').nth(1);
    await name.fill('Draft');
    for (let i = 0; i < 5; i++) {
      await groups.nth(i).locator('summary').press('Enter');
      await expect(area.locator('details.settings-disclosure[open]')).toHaveCount(4 - i);
    }
    await page.screenshot({ path: info.outputPath('profile-folded.png') });
    await groups.first().locator('summary').click();
    await expect(name).toHaveValue('Draft');
    const save = footer.locator('button[type="submit"]');
    await name.fill('');
    await groups.first().locator('summary').click();
    await save.click();
    await expect(groups.first()).toHaveJSProperty('open', true);
    if (edit) {
      await expect(name).toBeFocused();
      await name.fill('New draft');
      const options = groups.last().locator('textarea').last();
      await groups.last().locator('summary').click();
      await options.fill('{');
      await groups.last().locator('summary').click();
      await save.click();
      await expect(options).toBeFocused();
      await expect(options).toBeInViewport();
      await expect(name).toHaveValue('New draft');
    }
  });
}
