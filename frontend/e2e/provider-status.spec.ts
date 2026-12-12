import { expect, test } from '@playwright/test';
import path from 'node:path';

for (const [theme, language] of [['light', 'ru'], ['dark', 'en']] as const) {
  test(`provider failure and recovery remain visible in ${theme}/${language}`, async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.addInitScript(lang => localStorage.setItem('rdf.language', lang), language);
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: { theme, fontFamily: 'system', fontScale: 1 } } }));
    await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
    let ready = false;
    let hostId = '';
    await page.route('**/api/hosts', async route => {
      const body = await (await route.fetch()).json();
      const host = body.hosts[0]; hostId = host.id;
      await route.fulfill({ json: { hosts: [{ ...host, status: 'online', lastSeenAt: new Date().toISOString(), devices: [],
        providers: [{ kind: 'emulator', platform: 'android', status: 'ready', code: null },
          { kind: 'usb-android', platform: 'android', status: ready ? 'ready' : 'unavailable', code: ready ? null : 'inventory-unavailable' }],
      }] } });
    });
    await page.goto('/#/admin/nodes');
    const warning = page.locator('.node-overview .node-provider-row[data-state=unavailable]');
    await expect(warning).toContainText('USB Android');
    await page.evaluate(id => { window.location.hash = '/admin/nodes?host=' + encodeURIComponent(id); }, hostId);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const status = dialog.locator('.node-provider-status');
    await expect(status.locator('[data-state=unavailable]')).toContainText(language === 'ru' ? 'Не удалось получить список устройств' : 'Could not list devices');
    const alignment = await status.locator('.node-provider-row>div').evaluateAll(rows => rows.map(row => {
      const [name, state] = row.children;
      const nameBox = name.getBoundingClientRect(), stateBox = state.getBoundingClientRect();
      return { delta: Math.abs(nameBox.y - stateBox.y), overlap: nameBox.right > stateBox.left };
    }));
    expect(alignment.every(row => row.delta < 2 && !row.overlap)).toBe(true);
    if (process.env.UI_CAPTURE_DIR) await page.screenshot({ path: path.join(process.env.UI_CAPTURE_DIR, 'providers-' + theme + '.png') });
    ready = true;
    await page.reload();
    await expect(page.getByRole('dialog').locator('.node-provider-row[data-state=ready]')).toHaveCount(2);
    await expect(page.getByRole('dialog').locator('.node-provider-row[data-state=unavailable]')).toHaveCount(0);
  });
}

for (const theme of ['light', 'dark'] as const) test(`emulator outage removes runnable slots and recovery restores them: ${theme}`, async ({ page }) => {
  let ready = false;
  await page.emulateMedia({ colorScheme: theme });
  await page.route('**/api/me/notifications', r => r.fulfill({ json: { notifications: [] } }));
  await page.route('**/api/hosts', async route => {
    const host = (await (await route.fetch()).json()).hosts[0];
    await route.fulfill({ json: { hosts: [{ ...host, status: 'online', disabled: false, lastSeenAt: new Date().toISOString(), slots: 2, usedSlots: 0,
      providers: [{ kind: 'emulator', platform: 'android', status: ready ? 'ready' : 'unavailable', code: ready ? null : 'maintenance-unavailable' }] }] } });
  });
  await page.goto('/#/admin/nodes');
  await expect(page.locator('.node-pool-summary')).toContainText('0 / 0');
  await expect(page.locator('.host-slot')).toHaveCount(0);
  await expect(page.locator('.host-card-footer')).toContainText('Нет доступных слотов');
  ready = true; await page.reload();
  await expect(page.locator('.node-pool-summary')).toContainText('2 / 2');
  await expect(page.locator('.host-slot')).toHaveCount(2);
});

test('paused nodes permit administrator cleanup while a lost heartbeat disables it', async ({ page }) => {
  let fresh = true;
  await page.route('**/api/me/notifications', r => r.fulfill({ json: { notifications: [] } }));
  await page.route('**/api/hosts', async route => {
    const host = (await (await route.fetch()).json()).hosts[0];
    await route.fulfill({ json: { hosts: [{ ...host, status: 'online', disabled: true, lastSeenAt: new Date(Date.now() - (fresh ? 0 : 960_000)).toISOString(),
      devices: [{ kind: 'usb-android', id: 'quarantined-phone', model: 'Phone', state: 'quarantined', reason: null }] }] } });
  });
  await page.goto('/#/admin/nodes');
  await expect(page.getByRole('table')).toHaveCount(0);
  await page.locator('.node-overview .card-primary-action').click();
  const cleanup = page.getByRole('dialog').locator('.node-usb-cleanup');
  await expect(cleanup).toContainText('quarantined-phone');
  const retry = cleanup.getByRole('button');
  await expect(retry).toBeEnabled();
  fresh = false; await page.reload();
  await expect(retry).toBeDisabled();
  await expect(cleanup).toContainText('quarantined-phone');
});

for (const status of ['ready', 'unavailable'] as const) test(`browser-only provider is Browser, not USB, when ${status}`, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('rdf.language', 'en'));
  let hostId = '';
  await page.route('**/api/hosts', async route => {
    const host = (await (await route.fetch()).json()).hosts[0]; hostId = host.id;
    await route.fulfill({ json: { hosts: [{ ...host, status: 'online', disabled: false, lastSeenAt: new Date().toISOString(), slots: 32, usedSlots: 0,
      providers: [{ kind: 'browser', platform: 'web', status, code: status === 'unavailable' ? 'inventory-unavailable' : null }],
      devices: ['cleaning', 'unverified', 'quarantined'].map(state => ({ kind: 'browser', platform: 'web', id: 'browser-' + state, model: 'Chromium', state, capabilities: ['webdriver'] })),
    }] } });
  });
  await page.goto('/#/admin/nodes');
  const capacity = status === 'ready' ? 1 : 0; // A cleaning instance occupies one slot.
  await expect(page.locator('.node-pool-summary')).toContainText('0 / ' + capacity);
  await expect(page.locator('.host-slot')).toHaveCount(capacity);
  await expect(page.getByRole('table')).toHaveCount(0);
  if (status === 'unavailable') await expect(page.locator('.node-overview .node-provider-row strong')).toHaveText('Browser');
  await page.evaluate(id => { location.hash = '/admin/nodes?host=' + encodeURIComponent(id); }, hostId);
  await expect(page.getByRole('dialog').locator('.node-usb-cleanup')).toHaveCount(0);
  const provider = page.getByRole('dialog').locator('.node-provider-row');
  await expect(provider).toHaveAttribute('data-state', status); await expect(provider.locator('strong')).toHaveText('Browser');
  await expect(page.getByRole('dialog').locator('.node-provider-status')).not.toContainText('USB');
});

test('mixed pool counts shared iOS capacity and distinguishes detected GPU hardware from launch readiness', async ({ page }) => {
  await page.route('**/api/hosts', async route => {
    const source = (await (await route.fetch()).json()).hosts[0];
    const fresh = { ...source, lastSeenAt: new Date().toISOString(), status: 'online', disabled: false, slots: 0, usedSlots: 0, metrics: {} };
    const hosts = [
      { id: 'linux', providers: [{ kind: 'emulator', status: 'unavailable' }], slots: 2, devices: [],
        metrics: { gpuPresent: true, gpuModel: 'NVIDIA RTX', gpuCapabilities: [] } },
      { id: 'web', providers: [{ kind: 'browser', status: 'ready' }], devices:
        [{ kind: 'browser', id: 'chromium-1', state: 'free', capabilities: ['webdriver'] }] },
      { id: 'mac', providers: [{ kind: 'ios-simulator', status: 'ready' }], iosActiveSessions: 1, devices:
        ['installed', 'downloadable'].map((runtimeStatus, i) => ({ kind: 'ios-simulator', id: 'ios-' + i, runtimeStatus, state: 'busy', capabilities: ['webdriver'] })) },
    ];
    await route.fulfill({ json: { hosts: hosts.map(host => ({ ...fresh, ...host, name: host.id })) } });
  });
  await page.goto('/#/admin/nodes');
  const cards = page.locator('.node-pool-card');
  await expect(cards.nth(1).locator('strong')).toHaveText('1 / 2');
  await expect(cards.nth(2).locator('strong')).toHaveText('1');
  await expect(cards.nth(2).locator('small')).toHaveText('Готовы к запуску с GPU: 0 · Нет данных (2)');
  await expect(page.locator('.host-card[aria-label^="mac "] .host-capacity strong')).toHaveText('0 / 1');
});
