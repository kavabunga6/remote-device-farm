import { viewportCase } from './viewport';
import { expect, test } from '@playwright/test';

const phone = {
  id: 'phone', name: 'Android 16 · Google APIs', androidVersion: '16', apiLevel: 36, abi: 'x86_64',
  deviceType: 'mobile', deviceModel: 'Phone', resolution: '1080x2400', imageFlavor: 'google_apis',
  image: 'registry.example/rdf-emulator:36-google_apis-x86_64', cpu: 4, memoryMb: 4096,
  guestCores: 2, guestMemoryMb: 2048, diskGb: 8, enabled: true, launchOverridesAllowed: true,
  displayDefaults: { width: 1080, height: 2400, dpi: 420 },
  hardwareModels: [
    { id: 'phone-hd', form: 'phone', resolution: '720x1600', density: 320 },
    { id: 'phone-qhd', form: 'phone', resolution: '1440x3200', density: 560 },
  ],
};
const tablet = { ...phone, id: 'tablet', name: 'Планшет', resolution: '2560x1600', deviceModel: 'Tablet', hardwareModels: [],
  displayDefaults: { width: 2560, height: 1600, dpi: 320 } };
const legacy = { ...phone, id: 'legacy', name: 'Legacy', displayDefaults: undefined };
const physical = { ...phone, id: 'device-real', name: 'Физический телефон' };

for (const theme of ['light', 'dark']) for (const width of [390, 1366]) {
  test('Android display follows profile, validates and aligns controls: ' + theme + ' ' + width, viewportCase(width), async ({ page }, testInfo) => {
    const busy = width === 390;
    const endpoint = busy ? 'queue' : 'sessions';
    await page.setViewportSize({ width, height: busy ? 844 : 850 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/api/profiles', route => route.fulfill({ json: { profiles: [phone, tablet, legacy, physical] } }));
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: {
      theme, fontFamily: 'system', fontScale: theme === 'dark' ? 1.25 : 1, defaultAdbKeyId: null,
    } } }));
    await page.route('**/api/hosts', async route => {
      const result = await (await route.fetch()).json();
      for (const host of result.hosts) {
        Object.assign(host, { status: 'online', slotMemoryMb: 8192, slots: 2, usedSlots: busy ? 2 : 0, lastSeenAt: new Date().toISOString() });
        host.metrics = { ...host.metrics, androidHardwareModels: true, androidCustomDisplay: true };
      }
      await route.fulfill({ json: result });
    });
    for (const path of ['sessions', 'queue']) await page.route('**/api/' + path, route =>
      route.request().method() === 'GET'
        ? route.fulfill({ json: path === 'sessions' ? { sessions: [] } : { entries: [], maxEntries: 3 } })
        : route.fulfill({ status: 400, json: { error: { code: 'test_only', message: 'Captured' } } }));
    await page.goto('/');
    await page.getByRole('button', { name: busy ? 'Встать в очередь' : 'Новая сессия', exact: true }).first().click();
    const modal = page.getByRole('dialog');
    const device = modal.getByRole('combobox', { name: 'Устройство', exact: true });
    const settings = modal.locator('#create-settings-toggle');
    const resources = modal.locator('.create-resources-section > summary');
    const screen = modal.locator('.create-display');
    const screenToggle = screen.locator('summary');
    const streamSize = screen.getByRole('combobox', { name: 'Разрешение трансляции', exact: true });
    const reset = screen.getByRole('button', { name: 'Сбросить параметры экрана' });
    const field = (name: string) => modal.locator('input[name="' + name + '"]');
    const submit = modal.locator('[type="submit"]');
    const expectValues = async (display: typeof phone.displayDefaults) => {
      for (const [name, value] of Object.entries(display)) await expect(field(name)).toHaveValue(String(value));
    };
    await device.selectOption('phone');
    await expect(modal.getByText('Модель устройства', { exact: true })).toHaveCount(0);
    await settings.click();
    await page.evaluate(() => document.fonts.ready);
    await expect(modal.locator('.create-launch-settings > details[open]')).toHaveCount(1);
    await expect(field('guestCores')).toBeVisible();
    await expect(field('width')).toBeHidden();
    await modal.screenshot({ path: testInfo.outputPath('initial-' + theme + '-' + width + '.png') });
    await screenToggle.click();
    await expectValues(phone.displayDefaults);
    await expect(reset).toBeDisabled();
    await expect(streamSize).toHaveValue('');
    await expect(streamSize).toHaveAccessibleDescription(/scrcpy и NVENC.*отклик.*DPI/);
    expect(await streamSize.locator('option').evaluateAll(options => options.map(o => (o as HTMLOptionElement).value)))
      .toEqual(['', '0', '720', '960', '1280', '1600', '1920', '2400']);
    await streamSize.selectOption('0');
    await expect(streamSize).toHaveAccessibleDescription(/2400.*2,6 Мп/);
    await expectValues(phone.displayDefaults);
    await expect(reset).toBeEnabled();
    const displayLabel = screen.locator('.create-display-fields > label').first();
    for (const prop of ['color', 'font-size', 'font-weight']) {
      const expected = await displayLabel.evaluate((label, key) => getComputedStyle(label).getPropertyValue(key), prop);
      await expect(screen.locator('#launch-stream-label')).toHaveCSS(prop, expected);
    }
    await streamSize.scrollIntoViewIfNeeded();
    await streamSize.locator('..').screenshot({ animations: 'disabled', path: testInfo.outputPath('stream-' + theme + '-' + width + '.png') });
    const geometry = await screen.locator('.create-display-fields > label').evaluateAll(labels => labels.map(label => {
      const input = label.querySelector('input')!;
      const { x, y, width, height } = input.getBoundingClientRect();
      return { x, y, width, height, overflow: label.scrollWidth - label.clientWidth };
    }));
    expect(geometry).toHaveLength(3);
    const streamField = await streamSize.evaluate(select => {
      const { x, right, height } = select.getBoundingClientRect();
      const style = getComputedStyle(select);
      return { x, right, height, end: parseFloat(style.paddingInlineEnd), arrow: style.backgroundImage };
    });
    expect(streamField.arrow).toContain('linear-gradient');
    expect(streamField.end).toBeGreaterThanOrEqual(40);
    expect(Math.abs(streamField.x - geometry[0].x)).toBeLessThanOrEqual(1);
    expect(Math.abs(streamField.right - geometry[2].x - geometry[2].width)).toBeLessThanOrEqual(1);
    expect(Math.abs(streamField.height - geometry[0].height)).toBeLessThanOrEqual(1);
    await reset.click();
    await expect(streamSize).toHaveValue('');
    await expect(reset).toBeDisabled();
    for (const [i, box] of geometry.entries()) {
      expect(box.overflow).toBeLessThanOrEqual(1);
      for (const key of ['height', 'width', busy ? 'x' : 'y'] as const) {
        expect(Math.abs(box[key] - geometry[0][key])).toBeLessThanOrEqual(1);
      }
      if (i) {
        const previous = geometry[i - 1];
        expect(busy ? box.y - previous.y - previous.height : box.x - previous.x - previous.width).toBeGreaterThanOrEqual(8);
      }
    }
    await expect(modal.locator('.create-launch-settings > details > summary').first()).toHaveText('Ресурсы');
    await expect(modal.locator('.create-launch-settings > details > summary').nth(1)).toHaveText('Экран');
    await field('guestCores').fill('1');
    await resources.press('Enter');
    await expect(field('guestCores')).toBeHidden();
    await expect(field('width')).toBeVisible();
    await screenToggle.click();
    await expect(field('width')).toBeHidden();
    await expect(field('guestCores')).toBeHidden();
    const rows = await modal.locator('.create-launch-settings > details > summary').evaluateAll(headings =>
      headings.map(heading => {
        const { x, y, height, width } = heading.getBoundingClientRect();
        const arrow = heading.querySelector('svg')!.getBoundingClientRect();
        return { x, y, height, width, arrow: arrow.x, offset: arrow.y + arrow.height / 2 - y - height / 2 };
      }));
    for (const row of rows) {
      for (const key of ['x', 'width', 'height', 'arrow'] as const) {
        expect(Math.abs(row[key] - rows[0][key])).toBeLessThanOrEqual(1);
      }
      expect(Math.abs(row.offset)).toBeLessThanOrEqual(1);
    }
    await modal.screenshot({ path: testInfo.outputPath('collapsed-' + theme + '-' + width + '.png') });
    await resources.click();
    await expect(field('guestCores')).toHaveValue('1');
    await expect(field('width')).toBeHidden();
    await screenToggle.press('Space');
    await expect(field('guestCores')).toBeVisible();
    await field('width').fill('319');
    await expect(field('width')).toHaveAttribute('aria-invalid', 'true');
    await expect(modal.locator('#create-launch-error')).toContainText('4096');
    await screenToggle.click();
    await expect(field('width')).toBeHidden();
    await expect(submit).toBeDisabled();
    await settings.click();
    await modal.locator('.create-launch-blocker button').click();
    await expect(field('width')).toBeFocused();
    await expect(field('width')).toHaveValue('319');
    await field('width').fill('1440');
    await field('dpi').fill('640.5');
    await expect(field('dpi')).toHaveAttribute('aria-invalid', 'true');
    await expect(submit).toBeDisabled();
    await reset.click();
    await expectValues(phone.displayDefaults);
    await expect(field('guestCores')).toHaveValue('1');
    await expect(reset).toBeDisabled();
    await field('guestCores').fill('0');
    await resources.click();
    await expect(field('guestCores')).toBeHidden();
    await modal.locator('.create-launch-blocker button').click();
    await expect(field('guestCores')).toBeFocused();
    await field('guestCores').fill('1');

    await field('dpi').fill('360');
    await streamSize.selectOption('960');
    await settings.click();
    await device.selectOption('tablet');
    await settings.click();
    await expectValues(tablet.displayDefaults);
    await expect(streamSize).toHaveValue('');
    await settings.click();
    await device.selectOption('legacy');
    await settings.click();
    await expect(field('dpi')).toHaveCount(0);
    await expect(streamSize).toHaveValue('');
    await settings.click();
    await device.selectOption('device-real');
    await expect(screen).toHaveCount(0);
    await device.selectOption('phone');
    await settings.click();
    await expect(field('width')).toBeHidden();
    await screenToggle.click();
    await expectValues(phone.displayDefaults);
    const stream = busy ? '0' : theme === 'light' ? '1280' : '';
    await streamSize.selectOption(stream);
    const display = busy ? { ...phone.displayDefaults, dpi: 440 } : { width: 1440, height: 3200, dpi: 560 };
    for (const [name, value] of Object.entries(display)) {
      if (!busy || name === 'dpi') await field(name).fill(String(value));
    }
    await resources.click();
    await expect(field('guestCores')).toBeHidden();
    await expect(field('dpi')).toBeVisible();
    await streamSize.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
    expect(await modal.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await modal.screenshot({ path: testInfo.outputPath('display-' + theme + '-' + width + '.png') });
    await screenToggle.click();
    await expect(field('dpi')).toBeHidden();
    await settings.click();
    await expect(modal.locator('.create-profile-meta')).toContainText(display.width + ' × ' + display.height + ' · ' + display.dpi + ' DPI');
    const posted = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/' + endpoint));
    await modal.getByRole('button', { name: busy ? 'Встать в очередь' : 'Запустить', exact: true }).click();
    const payload = (await posted).postDataJSON();
    expect(payload).toMatchObject({ profileId: phone.id, launchOptions: { display } });
    expect(payload.launchOptions).not.toHaveProperty('model');
    if (stream) expect(payload.launchOptions.streamMaxSize).toBe(Number(stream));
    else expect(payload.launchOptions).not.toHaveProperty('streamMaxSize');
  });
}
