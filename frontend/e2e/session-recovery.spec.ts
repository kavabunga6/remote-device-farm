import { includeViewport } from './viewport';
import { expect, test, type Page } from '@playwright/test';

const id = 'cbd55091-aaaa-bbbb-cccc-000000000001';
const device = {
  id, ownerId: 'u1', ownerName: 'admin', hostId: 'h1', hostName: 'worker-01',
  profileId: 'a11-gpu', profileName: 'Android 11 · NVIDIA GPU', state: 'running',
  createdAt: '2026-01-01T00:00:00Z', diskMode: 'saved', recovering: true,
  adbAddress: 'farm.test:8511', startupProgress: { stage: 'booting' },
};

async function mock(page: Page) {
  const session = { ...device };
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: [session] } }));
  await page.route('**/api/sessions/' + id, route => route.fulfill({ json: { session } }));
  return session;
}

test('recovery suspends the stream during startup and a live session until the lease is ready', async ({ page }) => {
  const session = await mock(page);
  session.state = 'starting';
  // The dev server supplies an in-page mock socket. Count actual constructors,
  // including short-lived retries that could open and close between renders.
  type TracedWindow = Window & { recoverySockets: WebSocket[] };
  await page.addInitScript(() => {
    const sockets: WebSocket[] = [];
    (window as TracedWindow).recoverySockets = sockets;
    let Socket = window.WebSocket;
    Object.defineProperty(window, 'WebSocket', {
      get: () => Socket,
      set: Mock => {
        Socket = new Proxy(Mock, { construct(target, args) {
          const socket = Reflect.construct(target, args) as WebSocket;
          if (String(args[0]).includes('/stream')) sockets.push(socket);
          return socket;
        } });
      },
    });
  });
  const states = () => page.evaluate(() => (window as TracedWindow).recoverySockets.map(s => s.readyState));
  const progress = page.locator('[data-stage=recovering]');
  const workspace = page.locator('.workspace-grid');
  await page.goto('/#/session/' + id);
  await expect(progress).toBeVisible();
  await expect(page.getByRole('button', { name: 'Отменить запуск' })).toBeVisible();
  session.state = 'running';
  await expect(page.getByRole('button', { name: 'Завершить сессию' })).toBeVisible();
  await expect(page.locator('.session-heading .status-badge')).toHaveText('Восстановление');
  await expect(page.locator('.notification-success, .workspace-grid, .session-adb, .device-screen')).toHaveCount(0);
  expect(await states()).toEqual([]);

  session.recovering = false;
  await expect(workspace).toBeVisible();
  await expect(page.locator('.notification-title', { hasText: 'Устройство готово' })).toHaveCount(1);
  await expect(page.locator('[data-media=video]')).toHaveAttribute('data-state', 'live');
  expect(await states()).toEqual([1]);
  session.recovering = true;
  await expect(progress).toBeVisible();
  await expect.poll(states).toEqual([3]);
  await expect(workspace).toHaveCount(0);
  await page.waitForResponse(response => response.url().endsWith('/api/sessions/' + id));
  expect(await states()).toEqual([3]);
  session.recovering = false;
  await expect(page.locator('[data-media=video]')).toHaveAttribute('data-state', 'live');
  expect(await states()).toEqual([3, 1]);
  await expect(page.locator('.notification-error')).toHaveCount(0);
});

for (const theme of ['light', 'dark']) {
  test('recovery badge, saved session and device heading align in ' + theme, async ({ page }, testInfo) => {
    await mock(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: {
      theme, fontScale: theme === 'dark' ? 1.5 : 1, fontFamily: 'system',
    } } }));
    for (const [view, selector] of [['overview', '.session-card-top'], ['session/' + id, '.session-status-items']]) {
      await page.goto('/#/' + view);
      const group = page.locator(selector).filter({ hasText: 'Восстановление' }).first();
      await expect(group).toBeVisible();
      await expect(page.getByText('adb connect farm.test:8511')).toHaveCount(0);
      if (view === 'overview') await expect(group.locator('.session-card-release')).toBeEnabled();
      else await expect(page.locator('.session-startup-progress')).toContainText('Экран откроется автоматически');
      await page.evaluate(() => document.fonts.ready);
      for (const width of [1440, 900, 390]) {
        if (!includeViewport(width)) continue;
        await page.setViewportSize({ width, height: 970 });
        const layout = await group.evaluate(element => {
          const badge = element.querySelector('.status-badge')!.getBoundingClientRect();
          const control = element.querySelector('.session-card-release, summary')!.getBoundingClientRect();
          const row = Math.min(badge.bottom, control.bottom) > Math.max(badge.top, control.top);
          return {
            overlap: row && badge.right > control.left + 1,
            centers: row ? Math.abs((badge.top + badge.bottom - control.top - control.bottom) / 2) : 0,
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        });
        expect(layout.overlap).toBe(false);
        expect(layout.centers).toBeLessThanOrEqual(1);
        expect(layout.overflow).toBeLessThanOrEqual(1);
        if (process.env.RDF_CAPTURE_RECOVERY) await page.screenshot({ path: testInfo.outputPath(view.split('/')[0] + '-' + width + '.png') });
      }
    }
  });
}

test('a stopped saved run replaces the missing-session error only for its owner and exact lease', async ({ page }) => {
  const saved = {
    id: 'my-saved-id', name: device.profileName, profileId: device.profileId, profileName: device.profileName,
    hostId: device.hostId, requestId: id, sessionId: null, persistent: true, state: 'off',
  };
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: [] } }));
  await page.route('**/api/sessions/' + id, route => route.fulfill({ status: 404, json: { error: { code: 'not_found' } } }));
  let devices = [saved], check = 0;
  let ownerId: string | undefined;
  await page.route('**/api/virtual-devices', route => route.fulfill({ json: { ownerId, devices } }));
  for (const candidate of [{ ...saved }, { ...saved, requestId: 'another-run' }, { ...saved, persistent: false }, { ...saved, state: 'running' }, saved]) {
    devices = [candidate];
    ownerId = check === 0 ? undefined : 'u1';
    await page.goto('/?check=' + check++ + '#/session/' + id);
    await expect(page).toHaveURL(/#\/overview$/);
    if (candidate === saved) {
      await expect(page.locator('.notification-message')).toContainText('Сессия сохранена');
      await expect(page.locator('.session-card.saved-session')).toContainText('Остановлена');
      await expect(page.locator('.notification-error')).toHaveCount(0);
    } else await expect(page.locator('.notification-title')).toHaveText('Сессия не найдена');
  }
});
