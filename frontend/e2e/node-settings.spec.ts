import { expect, test, type Page } from '@playwright/test';

async function openSettings(page: Page, options: {
  theme?: 'light' | 'dark';
  language?: string;
  fontScale?: number;
  age?: number;
  down?: boolean;
  occupied?: boolean;
  saturated?: boolean;
} = {}) {
  const { theme = 'light', language = 'ru', fontScale = 1, age = 0, down = false, occupied = false } = options;
  await page.addInitScript(lang => localStorage.setItem('rdf.language', lang), language);
  await page.route('**/api/me/preferences*', route => route.fulfill({ json: {
    preferences: { theme, fontScale, fontFamily: 'system', defaultAdbKeyId: null },
  } }));
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  const saved = { name: 'worker-01', displayName: null, slotMode: 'manual', manualSlots: 2, slotCpu: 12, slotMemoryMb: 12032,
    slots: 2, usedSlots: 0, cpuBudget: 22, allocatedCpu: 0, policySupported: true, disabled: false };
  if (options.saturated) Object.assign(saved, { slots: 3, manualSlots: 3, usedSlots: 2, allocatedCpu: 22 });
  const host = () => ({
    ...saved, slots: saved.disabled ? 0 : saved.slots, id: 'h1', agentName: 'worker-01', status: 'online', reportedSlots: 2, slotCap: null, policyPending: false,
    lastSeenAt: new Date(Date.now() - age).toISOString(),
    providers: [{ kind: 'emulator', platform: 'android', status: down ? 'unavailable' : 'ready', code: down ? 'maintenance-unavailable' : null }],
    metrics: {
      hostIp: '192.0.2.10', agentVersion: '1.0.0', agentBuild: 'a1234567bcde', agentCpuLimitCores: 2,
      agentMemoryLimitMb: 4096, metricsSampledAt: new Date(Date.now() - age).toISOString(),
      maxNodeSlots: 128, cpuCores: 28, cpuThreads: 28, cpuAllocatableCores: 28, cpuModel: 'Intel(R) Xeon(R) CPU E5-2690 v4 @ 2.60GHz',
      cpuUsagePercent: 19.4, cpuSampleSeconds: 10,
      memoryTotalMb: 31949, memoryAvailableMb: 25907, diskTotalGb: 454, diskFreeGb: 127,
      gpuCapabilities: ['cuda'], gpuModel: 'NVIDIA GeForce RTX 3060', gpuTelemetry: [{ index: 0, utilizationPercent: 6, memoryUsedMb: 1050, memoryTotalMb: 12288 }],
    },
  });
  const updates: object[] = [];
  await page.route('**/api/hosts', route => route.fulfill({ json: { hosts: [host()] } }));
  await page.route('**/api/admin/hosts/h1/slots', route => route.fulfill({ json: { occupants: occupied ? [
    { slotIndex: 0, sessionId: 's1', profileName: 'Android 16', ownerName: 'QA', state: 'running' },
  ] : [] } }));
  await page.route('**/api/admin/hosts/h1/settings', async route => {
    const patch = route.request().postDataJSON();
    updates.push(patch);
    Object.assign(saved, patch);
    await route.fulfill({ json: { host: host(), policyError: null } });
  });
  await page.goto('/#/admin/nodes?host=h1');
  await expect(page.locator('html')).toHaveAttribute('data-effective-theme', theme);
  const dialog = page.getByRole('dialog', { name: 'worker-01', exact: true });
  await expect(dialog).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return { dialog, updates };
}

for (const theme of ['light', 'dark'] as const) {
  for (const [width, height, fontScale, language] of [
    [1280, 800, 1, 'ru'], [1540, 1300, 1.25, 'ru'], [1920, 1080, 1, 'en'], [1366, 768, 1.25, 'de'],
  ] as const) {
    test(`desktop node settings align and keep actions visible: ${theme} ${width} ${language}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const { dialog } = await openSettings(page, { theme, language, fontScale });
      await expect(dialog.getByRole('meter')).toHaveCount(4);
      const rects = await dialog.evaluate(element => {
        const bounds = (selector: string) => Array.from(element.querySelectorAll(selector), el => {
          const { top, bottom, left, right } = el.getBoundingClientRect();
          return { top, bottom, left, right };
        });
        return {
          fields: bounds('.node-limit-grid input'), labels: bounds('.node-limit-grid label'),
          header: bounds('.node-header-actions button'),
          modes: bounds('.node-slot-mode label'), buttons: bounds('.node-dialog-actions button'),
          overflow: ['.node-dialog-form', '.node-dialog-side', '.node-dialog-footer'].some(selector => {
            const panel = element.querySelector(selector)!;
            return panel.scrollWidth > panel.clientWidth + 1;
          }),
        };
      });
      expect(rects.overflow).toBe(false);
      expect(rects.fields).toHaveLength(3);
      for (const row of [rects.header, rects.fields, rects.labels, rects.modes, rects.buttons]) {
        expect(row.length).toBeGreaterThan(1);
        for (const [index, box] of row.entries()) {
          expect(Math.abs(box.top - row[0].top)).toBeLessThanOrEqual(1);
          expect(Math.abs(box.bottom - row[0].bottom)).toBeLessThanOrEqual(1);
          expect(box.right).toBeLessThanOrEqual(width);
          if (index) expect(box.left).toBeGreaterThan(row[index - 1].right);
        }
      }
      const save = dialog.locator('button[type=submit]');
      await expect(save).toBeInViewport({ ratio: 1 });
      await dialog.screenshot({ path: `../.tmp-ui/node-settings/${theme}-${width}.png`, animations: 'disabled' });
      const name = dialog.locator('#node-display-name');
      const start = (await name.boundingBox())!.y;
      const launch = dialog.locator('[aria-haspopup=dialog]');
      await launch.click();
      const diagnosis = page.locator('.node-diagnostics[role=dialog]');
      await expect(diagnosis).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(1);
      await expect(dialog).toBeHidden();
      await expect(diagnosis.getByRole('link')).toBeInViewport({ ratio: 1 });
      await expect(diagnosis.getByRole('meter')).toHaveCount(2);
      const layout = await diagnosis.evaluate(element => {
        const panel = element.querySelector('.node-diagnostics-body')!;
        const rows = ['.node-processor, .node-gpu-summary', '.node-storage', '.node-agent-readings dd',
          '.node-processor dd', '.node-gpu-device dd', '.node-diagnostics-actions > *'];
        return {
          overflowX: [element, panel].some(el => el.scrollWidth > el.clientWidth + 1),
          overflowY: panel.scrollHeight - panel.clientHeight,
          rows: rows.map(selector => Array.from(element.querySelectorAll(selector), el => {
            const { top, bottom } = el.getBoundingClientRect();
            return { top, bottom };
          })),
        };
      });
      expect(layout.overflowX).toBe(false);
      expect(layout.overflowY).toBeLessThanOrEqual(1);
      for (const row of layout.rows) {
        expect(row.length).toBeGreaterThan(1);
        for (const box of row.slice(1)) {
          expect(Math.abs(box.top - row[0].top)).toBeLessThanOrEqual(1);
          expect(Math.abs(box.bottom - row[0].bottom)).toBeLessThanOrEqual(1);
        }
      }
      await diagnosis.screenshot({ path: `../.tmp-ui/node-settings/diagnostics-dialog-${theme}-${width}.png`, animations: 'disabled' });
      await page.keyboard.press('Escape');
      await expect(launch).toBeFocused();
      await expect(save).toBeInViewport({ ratio: 1 });
      expect(Math.abs((await name.boundingBox())!.y - start)).toBeLessThanOrEqual(1);
    });
  }
}

test('diagnostics contains keyboard focus and preserves the settings draft and scroll position', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const { dialog, updates } = await openSettings(page, { fontScale: 1.25 });
  const name = dialog.locator('#node-display-name');
  await name.fill('QA worker');
  const form = dialog.locator('.node-dialog-form');
  await form.locator('.node-capacity-details summary').click();
  const scroll = await form.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
  expect(scroll).toBeGreaterThan(0);
  const launch = dialog.getByRole('button', { name: 'Диагностика узла' });
  const diagnosis = page.getByRole('dialog', { name: 'Диагностика узла', exact: true });
  for (const viaButton of [true, false]) {
    await launch.click();
    const back = diagnosis.getByRole('button', { name: 'Настройки узла' });
    const close = diagnosis.getByRole('button', { name: 'Закрыть' });
    await expect(close).toBeFocused();
    await expect(diagnosis.getByRole('link')).toHaveAttribute('href', '#/admin/journal?host=h1&tab=logs');
    await expect(diagnosis.locator('.node-processor dd')).toHaveText(['19,4%', '22']);
    await expect(diagnosis.locator('.node-agent-readings')).toContainText('a1234567bcde');
    await page.keyboard.press('Shift+Tab');
    await expect(back).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    if (viaButton) await back.click();
    else await page.mouse.click(4, 4);
    await expect(diagnosis).toHaveCount(0);
    await expect(launch).toBeFocused();
    await expect(name).toHaveValue('QA worker');
    expect(await form.evaluate(el => el.scrollTop)).toBe(scroll);
  }
  expect(updates).toEqual([]);
});

test('CPU guidance only edits a draft, which can be reset and explicitly saved', async ({ page }) => {
  const { dialog, updates } = await openSettings(page);
  const cpu = dialog.locator('#node-slot-cpu');
  const save = dialog.locator('button[type=submit]');
  const warning = dialog.locator('.node-cpu-warning');
  const fit = warning.getByRole('button');
  await expect(dialog.locator('.node-capacity-stats dd')).toHaveText(['2', '0', '2']);
  await expect(warning).toContainText(/24 CPU.*22/);
  await expect(fit).toContainText('11 CPU');
  await expect(save).toBeDisabled();
  await fit.click();
  await expect(cpu).toHaveValue('11');
  await expect(warning).toHaveCount(0);
  await expect(save).toBeEnabled();
  await dialog.getByRole('button', { name: 'Отменить изменения' }).click();
  await expect(cpu).toHaveValue('12');
  await dialog.locator('.node-slot-mode label').last().click();
  await expect(dialog.locator('output#node-manual-slots')).toHaveText('1');
  await expect(dialog.locator('.node-capacity-stats dd')).toHaveText(['1', '0', '1']);
  await expect(warning).toHaveCount(0);
  await dialog.locator('.node-slot-mode label').first().click();
  await dialog.locator('#node-manual-slots').fill('');
  await expect(dialog.locator('.node-capacity-stats')).toHaveCount(0);
  await dialog.locator('#node-manual-slots').fill('32');
  await expect(warning).toBeVisible();
  await expect(fit).toHaveCount(0);
  await dialog.locator('#node-manual-slots').fill('2');
  await fit.click();
  expect(updates).toEqual([]);
  await save.click();
  await expect(dialog.locator('.node-notice')).toBeVisible();
  expect(updates).toEqual([{ displayName: null, manualSlots: 2, slotMode: 'manual', slotCpu: 11, slotMemoryMb: 12032 }]);
  await expect(save).toBeDisabled();
  await cpu.fill('7');
  await dialog.getByRole('button', { name: 'Отменить изменения' }).click();
  await expect(cpu).toHaveValue('11');
});

test('preview accounts for a newly reported occupant, even before the inventory catches up', async ({ page }) => {
  const { dialog } = await openSettings(page, { occupied: true });
  await expect(dialog.locator('.node-occupancy li')).toContainText('Android 16');
  await expect(dialog.locator('.node-capacity-stats dd')).toHaveText(['2', '1', '1']);
  await dialog.locator('#node-manual-slots').fill('0');
  await expect(dialog.locator('.node-capacity-stats dd')).toHaveText(['0', '1', '0']);
  await expect(dialog.locator('.node-occupied-count')).toHaveText('1 / 2');
});

test('an inventory refresh replaces the session link even if the occupied count did not change', async ({ page }) => {
  const { dialog } = await openSettings(page, { occupied: true });
  const link = dialog.locator('.node-occupancy a');
  await expect(link).toHaveAttribute('href', '#/session/s1');
  await dialog.locator('#node-display-name').fill('Edited node');
  let ended = false;
  await page.route('**/api/admin/hosts/h1/slots', route => route.fulfill({ json: { occupants: ended ? [] : [
    { slotIndex: 0, sessionId: 's2', profileName: 'Android 17', ownerName: 'QA', state: 'starting' },
  ] } }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(link).toHaveAttribute('href', '#/session/s2');
  await expect(dialog.locator('.node-occupancy li')).toContainText('Запускается');
  ended = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(link).toHaveCount(0);
  await expect(dialog.locator('.node-capacity-stats dd')).toHaveText(['2', '0', '2']);
  await expect(dialog.locator('#node-display-name')).toHaveValue('Edited node');
});

test('exhausted CPU blocks launch even when an empty slot exists and pausing preserves occupied slots', async ({ page }) => {
  const { dialog, updates } = await openSettings(page, { saturated: true });
  await expect(dialog.locator('.node-capacity-stats dd')).toHaveText(['3', '2', '1']);
  await expect(dialog.locator('.node-availability')).toContainText('Ожидание свободных CPU');
  await expect(dialog.locator('.node-capacity-result')).toContainText('Занято сессиями 22 CPU, свободно 0');
  await dialog.locator('#node-slot-cpu').fill('7');
  await dialog.getByRole('button', { name: 'Отключить узел' }).click();
  await expect(dialog.locator('.node-state')).toHaveText('Отключён');
  await expect(dialog.locator('.node-occupied-count')).toHaveText('2');
  await expect(dialog.locator('#node-slot-cpu')).toHaveValue('7');
  await expect(dialog.locator('.node-capacity-stats dd')).toHaveText(['0', '2', '0']);
  expect(updates).toEqual([{ disabled: true }]);
});

test('a failed save leaves the draft in place and the saved limits can still be restored', async ({ page }) => {
  const { dialog } = await openSettings(page);
  await page.route('**/api/admin/hosts/h1/settings', route => route.fulfill({ status: 409, json: { error: { code: 'invalid_limit' } } }));
  await dialog.locator('#node-slot-cpu').fill('7');
  const save = dialog.locator('button[type=submit]');
  await save.click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.locator('#node-slot-cpu')).toHaveValue('7');
  await expect(save).toBeEnabled();
  await dialog.getByRole('button', { name: 'Отменить изменения' }).click();
  await expect(dialog.locator('#node-slot-cpu')).toHaveValue('12');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
});

for (const stale of [false, true]) {
  test('unavailable node never advertises free slots: ' + (stale ? 'stale' : 'provider down'), async ({ page }) => {
    const { dialog } = await openSettings(page, { age: stale ? 90_000 : 0, down: !stale });
    await expect(dialog.locator('.node-capacity-stats dd')).toHaveText(['2', '0', '0']);
    await expect(dialog.locator('.node-state')).toHaveText(stale ? 'Не в сети' : 'В сети');
    await expect(dialog.getByRole('meter')).toHaveCount(stale ? 0 : 4);
    await expect(dialog.locator('.node-availability')).not.toContainText('Принимает новые сессии');
    if (stale) {
      await dialog.getByRole('button', { name: 'Диагностика узла' }).click();
      const diagnosis = page.getByRole('dialog', { name: 'Диагностика узла' });
      await expect(diagnosis.locator('.node-processor')).toContainText('Нет данных');
      await expect(diagnosis.locator('.node-diagnostics-body')).not.toContainText('19,4%');
      await expect(diagnosis.getByRole('meter')).toHaveCount(0);
    }
  });
}
