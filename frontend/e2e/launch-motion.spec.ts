import { viewportCase } from './viewport';
import { expect, test } from '@playwright/test';

for (const [theme, width, fontScale, reducedMotion] of [
  ['light', 1440, 1, 'no-preference'],
  ['dark', 1366, 1.5, 'no-preference'],
  ['light', 1366, 1, 'reduce'],
  ['light', 390, 1, 'reduce'],
  ['dark', 390, 1, 'no-preference'],
] as const) {
  test(`launch disclosure remains aligned and interruptible in ${theme} at ${width}px`, viewportCase(width), async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion });
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: {
      theme, fontScale, fontFamily: 'system', defaultAdbKeyId: null,
    } } }));
    await page.goto('/');
    await page.locator('.page-heading button.primary').first().click();
    const modal = page.locator('.create-session-modal');
    const toggle = modal.locator('#create-settings-toggle');
    const fields = modal.locator('.create-resource-fields');
    await expect(toggle).toBeVisible();
    await expect(fields).toBeHidden();
    await page.evaluate(() => document.fonts.ready);
    const frame = () => modal.evaluate(element => {
      const body = element.querySelector('.create-session-body')!;
      return {
        footer: element.querySelector('.create-session-footer')!.getBoundingClientRect().top,
        title: element.querySelector('h2')!.getBoundingClientRect().top,
        device: element.querySelector('.create-device-field select')!.getBoundingClientRect().left,
        overflow: Math.max(0, body.scrollWidth - body.clientWidth, element.scrollWidth - element.clientWidth),
      };
    });
    const initial = await frame();
    expect(initial.overflow).toBe(0);
    await toggle.click();
    await expect(fields).toBeVisible();
    const settings = modal.locator('.create-settings');
    const duration = await settings.evaluate(node => getComputedStyle(node, '::details-content').transitionDuration);
    expect(duration.split(', ')[0]).toBe(reducedMotion === 'reduce' ? '0s' : '0.24s');
    // Interrupt disclosure without Playwright waiting for the click target to settle.
    const expanded = await toggle.evaluate(async node => {
      const states: boolean[] = [];
      let seed = 193;
      for (let i = 0; i < 6; i++) {
        seed = (seed * 48271) % 2147483647;
        for (let n = 0; n < 1 + seed % 3; n++) await new Promise(requestAnimationFrame);
        node.click();
        await Promise.resolve(); // Read the committed React update before the next animation frame.
        states.push(node.closest('details')!.open);
      }
      return states;
    });
    expect(expanded).toEqual([false, true, false, true, false, true]);
    await settings.evaluate(async node => Promise.allSettled(node.getAnimations({ subtree: true }).map(animation => animation.finished)));
    await expect(fields.locator('input').first()).toBeInViewport({ ratio: 1 });
    await expect(modal.locator('.create-launch-settings > details[open]')).toHaveCount(1);
    expect(await frame()).toEqual(initial);
    const offsets = await fields.evaluate(element => {
      const controls = Array.from(element.querySelectorAll('input'), field => field.getBoundingClientRect());
      const columns = getComputedStyle(element).gridTemplateColumns.split(' ').length;
      return controls.slice(1).map((field, i) => {
        const adjacent = controls[i];
        return columns === 2 && i % 2 === 0
          ? Math.max(Math.abs(adjacent.top - field.top), Math.abs(adjacent.bottom - field.bottom))
          : Math.abs(field.left - controls[0].left);
      });
    });
    expect(offsets.length).toBe(3);
    expect(Math.max(...offsets)).toBeLessThanOrEqual(1);
    await modal.screenshot({ path: testInfo.outputPath('expanded.png'), animations: 'disabled' });
    await toggle.press('Enter');
    await expect(fields).toBeHidden();
    await expect(toggle).toBeFocused();
    expect(await frame()).toEqual(initial);
  });
}
