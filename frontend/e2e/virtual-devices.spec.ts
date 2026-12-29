import { includeViewport } from './viewport';
import { expect, test, type Locator, type Page } from '@playwright/test';

const id = '11111111-1111-4111-8111-111111111111';
const requestId = '22222222-2222-4222-8222-222222222222';
const nextId = '33333333-3333-4333-8333-333333333333';
const saved = {
  id, name: 'QA Android', profileId: 'a11-gpu', profileName: 'Android 11 · NVIDIA GPU',
  hostId: 'h1', requestId, sessionId: null, persistent: true, state: 'off',
};
const session = {
  id: requestId, label: saved.name, profileId: saved.profileId, profileName: saved.profileName,
  ownerId: 'u1', ownerName: 'admin', hostId: saved.hostId, hostName: 'worker-01', state: 'running',
  createdAt: '2026-01-01T00:00:00Z', diskMode: 'temporary', adbAddress: 'farm.test:8511',
};
const grid = (page: Page) => page.locator('.overview-sessions .session-grid');
const savedCard = (page: Page) => grid(page).locator('.session-card.saved-session');
const button = (parent: Locator, name: string) => parent.getByRole('button', { name, exact: true });

test.beforeEach(async ({ context }) => {
  await context.route('**/api/sessions', route => route.fulfill({ json: { sessions: [] } }));
  await context.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
});

for (const theme of ['light', 'dark']) {
  test('save, restart and discard from My sessions ' + theme, async ({ page }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: {
      theme, fontFamily: 'system', fontScale: theme === 'dark' ? 1.25 : 1, defaultAdbKeyId: null,
    } } }));

    let current: typeof session | null = session;
    const removals: unknown[] = [];
    const decisions: unknown[] = [];
    const starts: unknown[] = [];
    await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: current ? [current] : [] } }));
    await page.route('**/api/sessions/*', route => {
      const request = route.request();
      expect(request.method()).toBe('DELETE');
      expect(request.url().endsWith('/sessions/' + current!.id)).toBe(true);
      expect(request.headers()['x-rdf-session-action']).toBe(request.postDataJSON().dataAction);
      decisions.push(request.postDataJSON());
      current = null;
      return route.fulfill({ status: 202, json: { ok: true, released: false } });
    });
    await page.route('**/api/virtual-devices**', route => {
      const request = route.request();
      if (request.method() === 'GET') {
        // Discarding the disk leaves a reusable device ID until explicitly removed.
        const devices = !decisions.length || removals.length ? [] : current
          ? [{ ...saved, requestId: current.id, sessionId: current.id, state: 'running', diskMode: 'saved' }]
          : [{ ...saved, requestId: starts.length ? nextId : requestId, persistent: decisions.length === 1 }];
        return route.fulfill({ json: { devices } });
      }
      if (request.method() === 'DELETE') {
        expect(request.url().endsWith('/virtual-devices/' + id)).toBe(true);
        removals.push(request.postDataJSON());
        return route.fulfill({ json: { ok: true } });
      }
      expect(request.method()).toBe('POST');
      expect(request.url().endsWith('/virtual-devices/' + id + '/start')).toBe(true);
      starts.push(request.postDataJSON());
      current = { ...session, id: nextId, diskMode: 'saved', adbAddress: 'farm.test:8512' };
      return route.fulfill({ status: 202, json: { ...saved, requestId: nextId, state: 'queued' } });
    });
    await page.goto('/#/overview');
    const mine = grid(page);
    const active = mine.locator('.session-card:not(.saved-session):not(.session-create-card)');
    const stopped = savedCard(page);
    const release = button(active, 'Освободить слот');
    const dialog = page.getByRole('alertdialog');
    await expect(active).toContainText('adb connect farm.test:8511');
    await expect(page.getByRole('heading', { name: 'Мои сессии' })).toBeVisible();
    await expect(page.locator('.vd-panel,.vd-form')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Создать телефон' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Новая сессия', exact: true }).first()).toBeVisible();

    async function checkLayout(view: string, card: Locator) {
      for (const width of [1440, 900, 390]) {
        if (!includeViewport(width)) continue;
        await page.setViewportSize({ width, height: 950 });
        await page.evaluate(() => document.fonts.ready);
        const bounds = await card.evaluate(node => {
          const { left, right } = node.getBoundingClientRect();
          const buttons = Array.from(node.querySelectorAll('button'), element => {
            const { left, right, top, bottom } = element.getBoundingClientRect();
            return { left, right, top, bottom };
          });
          return { left, right, buttons, overflow: node.scrollWidth - node.clientWidth };
        });
        expect(bounds.left).toBeGreaterThanOrEqual(0);
        expect(bounds.right).toBeLessThanOrEqual(width);
        expect(bounds.overflow).toBeLessThanOrEqual(1);
        for (const [index, box] of bounds.buttons.entries()) {
          expect(box.left).toBeGreaterThanOrEqual(bounds.left);
          expect(box.right).toBeLessThanOrEqual(bounds.right);
          for (const other of bounds.buttons.slice(index + 1)) {
            if (box.top >= other.bottom || other.top >= box.bottom) continue;
            expect(box.right <= other.left || other.right <= box.left).toBe(true);
            expect(Math.abs(box.top - other.top)).toBeLessThanOrEqual(1);
            expect(Math.abs(box.bottom - other.bottom)).toBeLessThanOrEqual(1);
          }
        }
        await mine.screenshot({ animations: 'disabled', path: testInfo.outputPath(view + '-' + theme + '-' + width + '.png') });
      }
    }

    await checkLayout('running', active);
    await release.click();
    await button(dialog, 'Отмена').click();
    expect(decisions).toEqual([]);
    await release.click();
    await button(dialog, 'Сохранить сессию').click();
    await expect(stopped).toContainText('Остановлена');
    await expect(stopped).toContainText(saved.name);
    await expect(mine.locator('.session-card')).toHaveCount(1);
    await expect(mine).not.toContainText('adb connect');
    expect(decisions).toEqual([{ dataAction: 'save', confirmId: requestId }]);
    await checkLayout('stopped', stopped);
    await button(stopped, 'Удалить').click();
    await expect(stopped.getByRole('alert')).toContainText('без возможности восстановления');
    await expect(button(stopped, 'Отмена')).toBeVisible();
    await checkLayout('delete-confirmation', stopped);
    await button(stopped, 'Отмена').click();

    await button(stopped, 'Запустить').click();
    await expect(active).toContainText('adb connect farm.test:8512');
    await expect(mine.locator('.session-card')).toHaveCount(1);
    await expect(stopped).toHaveCount(0);
    expect(starts).toEqual([{ saveOnStop: true, expectedRequestId: requestId }]);
    await release.click();
    await button(dialog, 'Завершить и удалить данные').click();
    await expect(dialog).toContainText('без возможности восстановления');
    expect(decisions).toHaveLength(1);
    await button(dialog, 'Удалить данные').click();
    await expect(dialog).toHaveCount(0);
    await expect(stopped).toContainText('Без сохранённых данных');
    await expect(stopped).toContainText('#' + id.slice(0, 8));
    await expect(stopped.locator('select')).toHaveCount(0);
    await expect(button(stopped, 'Запустить')).toBeEnabled();
    await checkLayout('empty', stopped);
    await button(stopped, 'Удалить').click();
    await expect(stopped.getByRole('alert')).toContainText('ID');
    await checkLayout('empty-confirmation', stopped);
    await button(stopped, 'Отмена').click();
    expect(removals).toEqual([]);
    await button(stopped, 'Удалить').click();
    await button(stopped, 'Удалить').click();
    await expect(mine.locator('.session-create-card')).toBeVisible();
    expect(removals).toEqual([{ expectedRequestId: nextId }]);
    await expect(mine.locator('.session-card:not(.session-create-card)')).toHaveCount(0);
    expect(decisions).toEqual([{ dataAction: 'save', confirmId: requestId }, { dataAction: 'discard', confirmId: nextId }]);
  });
}

test('a confirmed save replaces the stale stopping card before the next session inventory poll', async ({ page }) => {
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  let accepted = false;
  let diskReady = false;
  let stoppingReads = 0;
  // A distinct label proves the stale GET has rendered after the optimistic UI update.
  const stopping = { ...session, state: 'stopping', label: 'QA Android · сохранение' };
  await page.route('**/api/sessions', route => {
    if (accepted) stoppingReads++;
    return route.fulfill({ json: { sessions: [accepted ? stopping : session] } });
  });
  await page.route('**/api/sessions/' + requestId, route => {
    expect(route.request().method()).toBe('DELETE');
    expect(route.request().postDataJSON()).toEqual({ dataAction: 'save', confirmId: requestId });
    accepted = true;
    return route.fulfill({ status: 202, json: { ok: true, released: false } });
  });
  await page.route('**/api/virtual-devices', route =>
    route.fulfill({ json: { devices: diskReady ? [saved] : [] } }));

  await page.goto('/#/overview');
  const cards = grid(page).locator('.session-card');
  await button(cards, 'Освободить слот').click();
  await button(page.getByRole('alertdialog'), 'Сохранить сессию').click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText(stopping.label);
  await expect(cards).toContainText('Останавливается');
  await expect(savedCard(page)).toHaveCount(0);

  diskReady = true;
  await page.clock.fastForward(5_001);
  await expect(savedCard(page)).toContainText('Остановлена');
  await expect(button(savedCard(page), 'Запустить')).toBeEnabled();
  await expect(cards).toHaveCount(1);
  await expect(cards).not.toContainText('Останавливается');
  expect(stoppingReads).toBe(1);
});

for (const state of ['queued', 'starting']) {
  test('cancel only the displayed request without a session row while ' + state, async ({ page }) => {
    const attempts: unknown[] = [];
    await page.route('**/api/virtual-devices**', route => {
      const request = route.request();
      if (request.method() === 'GET') return route.fulfill({ json: { devices: [{ ...saved, state }] } });
      expect(request.method()).toBe('POST');
      expect(request.url().endsWith('/virtual-devices/' + id + '/stop')).toBe(true);
      attempts.push(request.postDataJSON());
      return route.fulfill({ status: 409, json: { error: { code: 'disk_decision_conflict', message: 'Session is running' } } });
    });
    await page.goto('/');
    const pending = savedCard(page);
    await expect(pending).toContainText(state === 'queued' ? 'В очереди' : 'Запускается');
    await expect(button(pending, 'Удалить')).toHaveCount(0);
    await expect(button(pending, 'Запустить')).toHaveCount(0);
    await button(pending, 'Остановить').click();
    await expect(page.locator('.overview-sessions').getByRole('alert')).toBeVisible();
    expect(attempts).toEqual([{ expectedRequestId: requestId }]);
  });
}

test('show the startup card once alongside both a never-started device and a saved disk', async ({ page }) => {
  await page.route('**/api/sessions', route => route.fulfill({ json: {
    sessions: [{ ...session, state: 'starting', diskMode: 'saved' }],
  } }));
  await page.route('**/api/virtual-devices', route => route.fulfill({ json: { devices: [
    { ...saved, state: 'starting', sessionId: requestId },
    { ...saved, id: nextId, requestId: null, name: 'Пустая', persistent: false },
    { ...saved, id: '44444444-4444-4444-8444-444444444444', requestId: null, name: 'Резервная' },
  ] } }));
  await page.goto('/');
  const mine = grid(page);
  await expect(savedCard(page).filter({ hasText: 'Резервная' })).toHaveCount(1);
  const starting = mine.locator('.session-card').filter({ hasText: saved.name });
  await expect(starting).toHaveCount(1);
  await expect(starting).toContainText('Запускается');
  await expect(button(starting, 'Освободить слот')).toBeEnabled();
  await expect(mine.locator('.session-card')).toHaveCount(3);
  await expect(savedCard(page).filter({ hasText: 'Пустая' })).toContainText('Без сохранённых данных');
});

test('a start and cancellation in another tab invalidate deletion even when both polls show stopped', async ({ context, page }) => {
  const item = { ...saved, requestId: null as string | null };
  const attempts: unknown[] = [];
  await page.clock.install();
  await context.route('**/api/virtual-devices**', route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: { devices: attempts.length ? [] : [item] } });
    if (request.method() === 'DELETE') {
      expect(request.url().endsWith('/virtual-devices/' + id)).toBe(true);
      attempts.push(request.postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    expect(request.method()).toBe('POST');
    if (request.url().endsWith('/virtual-devices/' + id + '/start')) {
      expect(request.postDataJSON()).toEqual({ saveOnStop: true, expectedRequestId: null });
      item.requestId = nextId;
      item.state = 'queued';
    } else {
      expect(request.url().endsWith('/virtual-devices/' + id + '/stop')).toBe(true);
      expect(request.postDataJSON()).toEqual({ expectedRequestId: nextId });
      item.state = 'off';
    }
    return route.fulfill({ status: 202, json: item });
  });
  const other = await context.newPage();
  await other.goto('/');
  await page.goto('/');
  const remove = button(savedCard(page), 'Удалить');
  const cancel = button(savedCard(page), 'Отмена');
  await remove.click();
  await expect(cancel).toBeVisible();
  const start = button(savedCard(other), 'Запустить');
  await start.click();
  await button(savedCard(other), 'Остановить').click();
  await expect(start).toBeEnabled();

  await page.bringToFront();
  await page.clock.fastForward(10_001);
  await expect(cancel).toHaveCount(0);
  await remove.click();
  await expect(cancel).toBeVisible();
  expect(attempts).toEqual([]);
  await remove.click();
  await expect(savedCard(page)).toHaveCount(0);
  expect(attempts).toEqual([{ confirmId: id, expectedRequestId: nextId }]);
});

test('a busy session or conflict consumes the previous deletion confirmation', async ({ page }) => {
  const item = { ...saved };
  const attempts: unknown[] = [];
  await page.clock.install();
  await page.route('**/api/virtual-devices**', route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: { devices: [item] } });
    expect(request.method()).toBe('DELETE');
    attempts.push(request.postDataJSON());
    return route.fulfill({ status: 409, json: { error: { code: 'disk_decision_conflict', message: 'State changed' } } });
  });
  await page.goto('/');
  const card = savedCard(page);
  const remove = button(card, 'Удалить');
  const cancel = button(card, 'Отмена');
  await remove.click();
  await expect(cancel).toBeVisible();
  item.name = 'QA updated';
  await page.clock.fastForward(10_001);
  await expect(card).toContainText(item.name);
  await expect(cancel).toBeVisible();
  for (const persistent of [false, true]) {
    item.persistent = persistent;
    await page.clock.fastForward(10_001);
    await expect(cancel).toHaveCount(0);
    await remove.click();
    await expect(cancel).toBeVisible();
  }
  for (const state of ['starting', 'off']) {
    item.state = state;
    await page.clock.fastForward(10_001);
    await expect(card).toContainText(state === 'starting' ? 'Запускается' : 'Остановлена');
    await expect(cancel).toHaveCount(0);
  }

  await remove.click();
  await expect(cancel).toBeVisible();
  await remove.click();
  await expect(page.locator('.overview-sessions').getByRole('alert')).toBeVisible();
  await expect(cancel).toHaveCount(0);
  await remove.click();
  await expect(cancel).toBeVisible();
  expect(attempts).toEqual([{ confirmId: id, expectedRequestId: requestId }]);
});

test('a saved snapshot from another signed-in account never reaches the grid', async ({ page }) => {
  await page.route('**/api/virtual-devices', route =>
    route.fulfill({ json: { ownerId: 'other', devices: [saved] } }));
  await page.addInitScript(() => window.addEventListener('rdf:unauthorized', () => {
    document.documentElement.dataset.sessionInvalidated = 'yes';
  }));
  await page.goto('/#/overview');
  await expect(page.locator('html')).toHaveAttribute('data-session-invalidated', 'yes');
  await expect(page.getByText(saved.name)).toHaveCount(0);
});
