import { expect, test } from '@playwright/test';

const phone = {
  id: 'phone', name: 'Android 16 · Google APIs', androidVersion: '16', apiLevel: 36, abi: 'x86_64',
  deviceType: 'mobile', deviceModel: 'Phone', resolution: '1080x2400', imageFlavor: 'google_apis',
  image: 'registry.example/rdf-emulator:36-google_apis-x86_64', cpu: 4, memoryMb: 4096,
  guestCores: 2, guestMemoryMb: 2048, diskGb: 8, enabled: true, launchOverridesAllowed: true,
  hardwareModels: [
    { id: 'phone-hd', form: 'phone', resolution: '720x1600', density: 320 },
    { id: 'phone-qhd', form: 'phone', resolution: '1440x3200', density: 560 },
  ],
};
const tablet = { ...phone, id: 'tablet', name: 'Планшет', resolution: '2560x1600', deviceModel: 'Tablet', hardwareModels: [] };

for (const theme of ['light', 'dark']) for (const width of [390, 1366]) {
  test('Android model follows profile and aligned controls: ' + theme + ' ' + width, async ({ page }, testInfo) => {
    const busy = width === 390;
    const endpoint = busy ? 'queue' : 'sessions';
    await page.setViewportSize({ width, height: busy ? 844 : 850 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/api/profiles', route => route.fulfill({ json: { profiles: [phone, tablet] } }));
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: {
      theme, fontFamily: 'system', fontScale: theme === 'dark' ? 1.25 : 1, defaultAdbKeyId: null,
    } } }));
    await page.route('**/api/hosts', async route => {
      const result = await (await route.fetch()).json();
      for (const host of result.hosts) {
        Object.assign(host, { status: 'online', slotMemoryMb: 8192, slots: 2, usedSlots: busy ? 2 : 0, lastSeenAt: new Date().toISOString() });
        host.metrics = { ...host.metrics, androidHardwareModels: true };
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
    const model = modal.getByRole('combobox', { name: 'Модель устройства', exact: true });
    await device.selectOption('phone');
    await model.selectOption('phone-qhd');
    await expect(model.locator('option:checked')).toHaveText('QHD · 1440×3200 · 560 DPI');
    await page.evaluate(() => document.fonts.ready);
    const [image, hardware] = await Promise.all([device.boundingBox(), model.boundingBox()]);
    for (const key of ['x', 'width', 'height'] as const) {
      expect(Math.abs(image![key] - hardware![key])).toBeLessThanOrEqual(1);
    }
    expect(image!.y + image!.height).toBeLessThan(hardware!.y);
    expect(await modal.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    const overrun = await model.evaluate(element => {
      const field = element as HTMLSelectElement;
      const style = getComputedStyle(field);
      const canvas = document.createElement('canvas').getContext('2d')!;
      canvas.font = style.font;
      const width = canvas.measureText(field.selectedOptions[0].text).width;
      return width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) - field.clientWidth;
    });
    expect(overrun).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('dialog.png') });
    await device.selectOption('tablet');
    await expect(model).toHaveCount(0);
    await device.selectOption('phone');
    await expect(model).toHaveValue('');
    await model.selectOption('phone-qhd');
    const posted = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/' + endpoint));
    await modal.getByRole('button', { name: busy ? 'Встать в очередь' : 'Запустить', exact: true }).click();
    expect((await posted).postDataJSON()).toMatchObject({ profileId: phone.id, launchOptions: { model: 'phone-qhd' } });
  });
}
