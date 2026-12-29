import { viewportCase } from './viewport';
import { expect, test } from '@playwright/test';

for (const [theme, width] of [['light', 1440], ['dark', 1366]] as const) {
  test('empty launch dialog has just one message and a close action · ' + theme, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/api/me/preferences', route => route.fulfill({ json: {
      preferences: { theme, fontScale: 1.25, fontFamily: 'system', defaultAdbKeyId: null },
    } }));
    await page.route('**/api/profiles', route => route.fulfill({ json: { profiles: [] } }));
    await page.goto('/');
    await page.locator('.page-heading button.primary').first().click();
    const dialog = page.locator('.create-session-modal');
    await expect(dialog.getByRole('status')).toHaveText('Нет доступных устройств');
    await expect(dialog.getByText('Нет доступных устройств', { exact: true })).toHaveCount(1);
    await expect(dialog.locator('form, input, select, textarea, .create-session-footer, .launch-readiness')).toHaveCount(0);
    await expect(dialog.getByRole('button')).toHaveCount(1);
    await expect(dialog).toHaveAccessibleDescription('Нет доступных устройств');
    await expect(dialog).toHaveCSS('overflow', 'hidden');
    const box = await dialog.boundingBox();
    expect(box!.height).toBeLessThan(220);
    await dialog.screenshot({path: info.outputPath('empty.png')});
    await page.keyboard.press('Tab');
    await expect(dialog.locator('button')).toBeFocused();
    if (theme === 'dark') await page.keyboard.press('Escape');
    else await dialog.locator('button').click();
    await expect(dialog).toHaveCount(0);
  });
}

for (const [name, theme, width, height, scale, language] of [
  ['dark', 'dark', 1440, 1000, 1, 'ru'], ['light', 'light', 1440, 1000, 1, 'ru'],
  ['laptop', 'dark', 1366, 768, 1, 'en'], ['large-german', 'light', 1280, 1000, 1.5, 'de'],
  ['arabic', 'dark', 1440, 1000, 1, 'ar'], ['narrow', 'light', 390, 844, 1, 'ru'],
] as const) {
  test('launch dialog disclosures preserve hierarchy and frame in ' + name, viewportCase(width), async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/api/profiles', route => route.fulfill({ json: { profiles: [{
      id: 'android-16', name: 'Android 16 · Google APIs (API 36.1)', androidVersion: '16', apiLevel: 36,
      abi: 'x86_64', deviceType: 'mobile', imageFlavor: 'google_apis', image: 'registry.example/emulator:36.1',
      cpu: 8, memoryMb: 6144, guestCores: 6, guestMemoryMb: 4096, enabled: true,
      diskGb: 8, diskMaxGb: 64, sdcardGb: 0, sdcardMaxGb: 16, launchOverridesAllowed: true,
      deviceModel: 'Pixel', resolution: '1080x2400', emulatorParams: '-no-snapshot',
    }] } }));
    await page.addInitScript(value => localStorage.setItem('rdf.language', value), language);
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: {
      theme, fontFamily: 'system', fontScale: scale, defaultAdbKeyId: null,
    } } }));
    await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: [] } }));
    await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
    await page.route('**/api/hosts', async route => {
      const result = await (await route.fetch()).json();
      for (const host of result.hosts) Object.assign(host, { slotCpu: 8, slotMemoryMb: 8192, usedSlots: 0, lastSeenAt: new Date().toISOString() });
      await route.fulfill({ json: result });
    });
    await page.goto('/');
    await page.locator('.page-heading button.primary').first().click();
    const dialog = page.getByRole('dialog');
    const gpu = dialog.locator('.create-gpu-launch-setting input');
    await expect(gpu).toBeEnabled();
    await expect(dialog.locator('.create-launch-status')).toHaveAttribute('data-state', 'ready');
    await expect(dialog.locator('button[type=submit]')).toBeEnabled();
    await page.evaluate(() => document.fonts.ready);
    await expect(dialog.locator('.create-selected-profile h3')).toHaveCount(0);
    await expect(dialog.locator('.create-summary-resources')).toBeVisible();
    await expect(dialog.locator('.create-profile-meta')).toBeVisible();
    await expect(dialog.locator('.create-profile-meta')).toContainText('Pixel');
    await expect(dialog.getByRole('tab')).toHaveCount(0);
    await expect(dialog.locator('.create-session-toolbar h2')).toBeVisible();
    await expect(dialog.locator('.create-session-toolbar > .create-session-close')).toBeVisible();
    const toolbar = await dialog.locator('.create-session-toolbar').evaluate(element => {
      const row = element.getBoundingClientRect(), close = element.querySelector('.create-session-close')!.getBoundingClientRect();
      const style = getComputedStyle(element), rtl = style.direction === 'rtl';
      return { centerDifference: Math.abs(close.top + close.height / 2 - row.top - row.height / 2),
        endGap: rtl ? close.left - row.left : row.right - close.right,
        endPadding: parseFloat(style.paddingInlineEnd) };
    });
    expect(toolbar.centerDifference).toBeLessThanOrEqual(1);
    expect(Math.abs(toolbar.endGap - toolbar.endPadding)).toBeLessThanOrEqual(1);
    await expect(dialog.locator('.create-settings')).not.toHaveAttribute('open');
    await expect(dialog.locator('.create-launch-settings')).toBeHidden();
    if (scale === 1 && width >= 1000) {
      const size = await dialog.boundingBox();
      expect(size!.width).toBeLessThanOrEqual(641);
      expect(size!.height).toBeLessThanOrEqual(640);
    }
    await page.screenshot({ path: testInfo.outputPath('launch-' + name + '.png'), fullPage: false, animations: 'disabled' });
    await gpu.check();
    await expect(dialog.locator('.create-gpu-launch-setting')).toHaveAttribute('data-enabled', 'true');
    const onState = await dialog.evaluate(element => {
      const panel = getComputedStyle(element.querySelector('.create-gpu-launch-setting')!);
      const toggle = getComputedStyle(element.querySelector('.create-gpu-launch-setting input')!);
      const resolution = element.querySelector('.create-profile-meta [title] bdi[dir=ltr]')!;
      const capacity = element.querySelector('.create-summary-resources>div:last-child dd>bdi')!;
      return { border: panel.borderColor, track: toggle.backgroundColor, resolution: getComputedStyle(resolution).direction, capacity: getComputedStyle(capacity).direction };
    });
    expect(onState.border).toBe(onState.track);
    expect(onState.resolution).toBe('ltr');
    expect(onState.capacity).toBe('ltr');
    if (name === 'dark' || name === 'light') await dialog.screenshot({ path: testInfo.outputPath('dialog-' + name + '.png'), animations: 'disabled' });
    if (name === 'dark' || name === 'light') await page.screenshot({ path: testInfo.outputPath('launch-gpu-' + name + '.png'), fullPage: false, animations: 'disabled' });
    const beforeSwitch = await dialog.evaluate(element => {
      const rect = element.getBoundingClientRect(), footer = element.querySelector('.create-session-footer')!.getBoundingClientRect();
      return { top: rect.top, height: rect.height, footerTop: footer.top };
    });
    await dialog.locator('#create-settings-toggle').click();
    await expect(dialog.locator('.create-settings')).toHaveAttribute('open');
    await expect(dialog.locator('.create-device-field')).toBeVisible();
    const afterSwitch = await dialog.evaluate(element => {
      const rect = element.getBoundingClientRect(), footer = element.querySelector('.create-session-footer')!.getBoundingClientRect();
      return { top: rect.top, height: rect.height, footerTop: footer.top };
    });
    expect(afterSwitch).toEqual(beforeSwitch);
    await expect(dialog.locator('.create-summary-resources')).toBeVisible();
    await expect(dialog.locator('.create-resource-fields input')).toHaveCount(4);
    await expect(dialog.locator('.create-storage-section')).not.toHaveAttribute('open');
    await expect(dialog.locator('.create-connection-section')).not.toHaveAttribute('open');
    const headings = await dialog.evaluate(element => [...element.querySelectorAll(
      '.create-device-field>span,.create-summary-resources dt,.create-gpu-switch strong,.create-settings>summary,.create-setting-group>summary,.create-container-details>summary,.create-settings-section h4,.create-resource-fields h5,.create-advanced-settings>summary'
    )].map(heading => {
      const style = getComputedStyle(heading);
      return { size: style.fontSize, weight: style.fontWeight, color: style.color, opacity: style.opacity };
    }));
    for (const heading of headings) expect(heading).toEqual(headings[0]);
    const resources = dialog.locator('#create-resources-title');
    await resources.click();
    await expect(dialog.locator('.create-resource-fields')).toBeHidden();
    const controls = await dialog.evaluate(element => {
      const rtl = getComputedStyle(element).direction === 'rtl';
      const arrows = [...element.querySelectorAll('summary')].filter(summary => summary.getClientRects().length > 0).map(summary => {
        const box = summary.getBoundingClientRect(), arrow = summary.querySelector(':scope > svg')!.getBoundingClientRect();
        return rtl ? arrow.left - box.left : box.right - arrow.right;
      });
      const footer = element.querySelector('.create-session-footer')!.getBoundingClientRect();
      const launch = element.querySelector('.create-session-footer .primary')!.getBoundingClientRect();
      const rows = [...element.querySelectorAll('.create-launch-settings > .create-disclosure')].map(section => {
        const heading = section.querySelector(':scope > summary')!, style = getComputedStyle(heading);
        return { top: section.getBoundingClientRect().top, height: heading.getBoundingClientRect().height, rowHeight: section.getBoundingClientRect().height,
          paddingTop: style.paddingTop, paddingBottom: style.paddingBottom };
      });
      const buttons = [...element.querySelectorAll('.create-session-footer .button')].map(button => button.getBoundingClientRect().height);
      return { arrows, rows, buttons, launchWidth: launch.width, footerWidth: footer.width };
    });
    for (const gap of controls.arrows) expect(Math.abs(gap)).toBeLessThanOrEqual(1);
    expect(controls.buttons).toHaveLength(3);
    for (const height of controls.buttons) expect(Math.abs(height - controls.buttons[0])).toBeLessThanOrEqual(1);
    expect(controls.rows).toHaveLength(7);
    for (const row of controls.rows) {
      expect(Math.abs(row.height - controls.rows[0].height)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.rowHeight - controls.rows[0].rowHeight)).toBeLessThanOrEqual(1);
      expect(row.paddingTop).toBe(controls.rows[0].paddingTop);
      expect(row.paddingBottom).toBe(controls.rows[0].paddingBottom);
    }
    controls.rows.slice(1).forEach((row, index) => {
      const previous = controls.rows[index];
      expect(Math.abs(row.top - previous.top - previous.rowHeight)).toBeLessThanOrEqual(1);
    });
    if (width >= 1000) expect(controls.launchWidth).toBeLessThan(controls.footerWidth / 2);
    // A legacy profile can change stream quality without exposing unknown hardware defaults.
    const display = dialog.locator('.create-resources-section + .create-display');
    await expect(display).not.toHaveAttribute('open');
    await display.locator('summary').click();
    await expect(display.locator('#launch-stream-size')).toBeVisible();
    await expect(display.locator('#launch-stream-size')).toHaveValue('');
    await expect(display.locator('input[type=number]')).toHaveCount(0);
    await display.locator('summary').click();
    await resources.click();
    await expect(dialog.locator('.create-resource-fields')).toBeVisible();
    const geometry = await dialog.evaluate(element => {
      const box = element.getBoundingClientRect();
      const controls = [...element.querySelectorAll('.create-resource-fields input')].map(input => {
        const r = input.getBoundingClientRect(); return { top: r.top, bottom: r.bottom };
      });
      const columns = getComputedStyle(element.querySelector('.create-resource-fields')!).gridTemplateColumns.split(' ').length;
      const differences = columns === 2 ? [0, 2].flatMap(index => [
        Math.abs(controls[index].top - controls[index + 1].top),
        Math.abs(controls[index].bottom - controls[index + 1].bottom),
      ]) : [];
      const footer = element.querySelector('.create-session-footer')!.getBoundingClientRect();
      return { left: box.left, right: box.right, overflow: element.scrollWidth - element.clientWidth, differences, footerBottom: footer.bottom };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(width);
    expect(geometry.overflow).toBeLessThanOrEqual(1);
    expect(geometry.footerBottom).toBeLessThanOrEqual(height);
    for (const delta of geometry.differences) expect(delta).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('launch-options-' + name + '.png'), fullPage: false, animations: 'disabled' });
    await dialog.locator('.create-advanced-settings > summary').scrollIntoViewIfNeeded();
    await dialog.screenshot({ path: testInfo.outputPath('launch-controls-' + name + '.png'), animations: 'disabled' });
    if (width === 390) await page.evaluate(() => { document.documentElement.style.fontSize = '24px'; });
    await dialog.locator('.create-advanced-settings > summary').click();
    const examples = dialog.locator('.create-argument-help');
    await examples.locator('summary').click();
    const list = examples.locator('ul');
    await expect(list.getByRole('listitem')).toHaveCount(5);
    const listLayout = await list.evaluate(element => {
      const range = document.createRange();
      const flags = Array.from(element.querySelectorAll('code > span'), argument => {
        range.selectNodeContents(argument);
        return { lines: range.getClientRects().length, direction: getComputedStyle(argument).direction };
      });
      const detachedPunctuation = Array.from(element.querySelectorAll('code')).filter(code => {
        const tail = code.nextSibling;
        const punctuation = tail?.textContent?.match(/^\s*[.,;،؛。；，।]/);
        if (!tail || !punctuation) return false;
        range.setStart(tail, punctuation[0].length - 1);
        range.setEnd(tail, punctuation[0].length);
        const mark = range.getBoundingClientRect();
        const token = code.lastElementChild!.getBoundingClientRect();
        return mark.top >= token.bottom || mark.bottom <= token.top;
      }).length;
      const style = getComputedStyle(element);
      return { flags, detachedPunctuation, indent: parseFloat(style.paddingInlineStart), overflow: element.scrollWidth - element.clientWidth };
    });
    expect(listLayout.flags).toHaveLength(26);
    for (const flag of listLayout.flags) expect(flag).toEqual({ lines: 1, direction: 'ltr' });
    expect(listLayout.detachedPunctuation).toBe(0);
    expect(listLayout.indent).toBeGreaterThan(0);
    expect(listLayout.overflow).toBeLessThanOrEqual(1);
    await list.scrollIntoViewIfNeeded();
    await dialog.screenshot({ path: testInfo.outputPath('launch-arguments-' + name + '.png'), animations: 'disabled' });
  });
}


test('ADB load failure reveals connection settings and allows a keyboard retry', async ({ page }) => {
  let failKeys = true;
  await page.route('**/api/me/adb-public-keys', route => route.fulfill(failKeys
    ? { status: 503, json: { error: { code: 'unavailable', message: 'Unavailable' } } }
    : { json: { keys: [] } }));
  await page.goto('/');
  await page.locator('.page-heading button.primary').first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('.create-connection-section .inline-warning')).toBeVisible();
  await expect(dialog.locator('.create-settings')).toHaveAttribute('open');
  await expect(dialog.locator('.create-connection-section')).toHaveAttribute('open');
  failKeys = false;
  const retry = dialog.locator('.inline-warning button');
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(dialog.locator('.inline-warning')).toHaveCount(0);
  await expect(dialog.locator('.create-adb-select select')).toBeEnabled();
  const summary = dialog.locator('.create-connection-section > summary');
  await summary.focus();
  await page.keyboard.press('Space');
  await expect(dialog.locator('.create-adb-select select')).toBeHidden();
});
