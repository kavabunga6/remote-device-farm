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
for (const theme of ['light', 'dark']) {
  test('virtual phone form and power controls ' + theme, async ({ page }, testInfo) => {
    const busy = false;
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/api/profiles', route => route.fulfill({ json: { profiles: [phone] } }));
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

    const id = '11111111-1111-4111-8111-111111111111';
    let state = 'new';
    let saved = false;
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const decisions: unknown[] = [];
    await page.route('**/api/sessions/' + sessionId, async route => {
      const request = route.request();
      expect(request.method()).toBe('DELETE');
      const body = request.postDataJSON();
      decisions.push(body);
      saved = body.dataAction === 'save';
      state = 'off';
      return route.fulfill({ status: 202, json: { ok: true, released: false } });
    });
    await page.route('**/api/virtual-devices**', async route => {
      const request = route.request();
      const item = () => ({ ...phone, id, name: 'QA Android', profileName: phone.name, state, persistent: saved,
        ...(state === 'running' ? { sessionId, diskMode: saved ? 'saved' : 'temporary', adbAddress: 'farm.test:8511' } : {}) });
      if (request.method() === 'GET') return route.fulfill({ json: { devices: state === 'new' ? [] : [item()] } });
      if (request.method() === 'DELETE') {
        expect(request.postDataJSON()).toEqual({ confirmId: id });
        state = 'new';
        return route.fulfill({ json: { ok: true } });
      }
      if (request.url().endsWith('/start')) {
        expect(request.postDataJSON()).toEqual({ saveOnStop: true });
        state = 'running';
      } else {
        expect(request.postDataJSON()).toEqual({ name: 'QA Android', profileId: 'phone', model: 'phone-qhd', hostId: theme === 'dark' ? 'h1' : null });
        state = 'off';
      }
      return route.fulfill({ json: item() });
    });
    await page.goto('/');
    const panel = page.locator('.vd-panel');
    await panel.locator('.vd-heading button').click();
    await panel.locator('fieldset input').fill('QA Android');
    await panel.locator('.hardware-model-picker select').selectOption('phone-qhd');
    await expect(panel.getByRole('checkbox')).toHaveCount(0);
    const submit = panel.locator('.vd-form button.primary');
    await expect(submit).toBeEnabled();
    if (theme === 'dark') await panel.locator('fieldset select').last().selectOption('h1');
    async function checkLayout(view: string) {
      for (const width of [1440, 900, 390]) {
        await page.setViewportSize({ width, height: 950 });
        await page.evaluate(() => document.fonts.ready);
        const boxes = await panel.locator('fieldset select,fieldset input,.vd-buttons button').evaluateAll(nodes =>
          nodes.map(node => { const { left, right, y, height } = node.getBoundingClientRect(); return { left, right, y, height }; }));
        for (const box of boxes) {
          expect(box.left).toBeGreaterThanOrEqual(0);
          expect(box.right).toBeLessThanOrEqual(width);
          for (const other of boxes) if (box.right <= other.left && Math.abs(box.y - other.y) < 30) {
            expect(Math.abs(box.y - other.y)).toBeLessThanOrEqual(1);
            expect(Math.abs(box.height - other.height)).toBeLessThanOrEqual(1);
          }
        }
        await panel.screenshot({ animations: 'disabled', path: testInfo.outputPath(view + '-' + theme + '-' + width + '.png') });
      }
    }
    await checkLayout('create');
    await submit.click();
    await panel.getByRole('button', { name: 'Запустить' }).click();
    await expect(panel.getByText('adb connect farm.test:8511')).toBeVisible();
    await checkLayout('running');
    const stop = panel.getByRole('button', { name: 'Остановить' });
    const dialog = page.getByRole('alertdialog');
    await stop.click();
    await dialog.getByRole('button', { name: 'Отмена' }).click();
    expect(decisions).toEqual([]);
    await stop.click();
    await dialog.getByRole('button', { name: 'Сохранить устройство' }).click();
    await expect(panel.locator('code')).toHaveCount(0);
    expect(decisions).toEqual([{ dataAction: 'save', confirmId: sessionId }]);
    await panel.getByRole('button', { name: 'Запустить' }).click();
    await stop.click();
    await dialog.getByRole('button', { name: 'Завершить и удалить данные' }).click();
    await expect(dialog).toContainText('без возможности восстановления');
    expect(decisions).toHaveLength(1);
    await dialog.getByRole('button', { name: 'Удалить данные', exact: true }).click();
    await expect(panel.locator('code')).toHaveCount(0);
    expect(decisions[1]).toEqual({ dataAction: 'discard', confirmId: sessionId });
    await panel.getByRole('button', { name: 'Удалить' }).click();
    await expect(panel.locator('.vd-warning')).toBeVisible();
    await panel.getByRole('button', { name: 'Удалить' }).click();
    await expect(panel.locator('.vd-row')).toHaveCount(0);
  });
}

for (const state of ['queued', 'starting']) {
  test('cancel only the displayed virtual phone request while ' + state, async ({ page }) => {
    const id = '11111111-1111-4111-8111-111111111111';
    const requestId = '33333333-3333-4333-8333-333333333333';
    let body: unknown;
    await page.route('**/api/virtual-devices**', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: {
        devices: [{ id, requestId, state, name: 'QA', profileName: phone.name, persistent: false }],
      } });
      expect(route.request().url()).toMatch(/\/stop$/);
      body = route.request().postDataJSON();
      return route.fulfill({ status: 409, json: { error: { code: 'session_changed', message: 'Session is running' } } });
    });
    await page.goto('/');
    await page.locator('.vd-panel').getByRole('button', { name: 'Остановить' }).click();
    await expect(page.locator('.vd-panel [role="alert"]')).toBeVisible();
    expect(body).toEqual({ expectedRequestId: requestId });
  });
}
