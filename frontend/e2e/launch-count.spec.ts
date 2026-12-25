import { openLaunchSection } from './launch-controls';
import { expect, test, type Page } from '@playwright/test';

test('several identical devices start from one dialog and a session card offers "one more like this"', async ({ page }) => {
  const posts: unknown[] = [];
  await page.route('**/api/sessions', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    posts.push(route.request().postDataJSON());
    const ids = ['aaaaaaaa-0000-4000-8000-00000000000' + posts.length];
    await route.fulfill({ status: 202, json: { session: { id: ids[0], state: 'starting', profileId: 'a11-gpu', hostId: 'h1', hostName: 'worker-01', createdAt: new Date().toISOString() } } });
  });
  await page.goto('/');
  await expect(page.locator('.session-card').first()).toBeVisible();
  await page.locator('.session-card').first().getByRole('button', { name: 'Ещё такой же' }).click();
  const dialog = page.getByRole('dialog', { name: 'Новая сессия' });
  await expect(dialog).toBeVisible();
  await dialog.locator('#create-tab-settings').click();
  await openLaunchSection(dialog, 'connection');
  await dialog.getByLabel('Количество устройств').fill('3');
  await dialog.getByRole('button', { name: 'Запустить ×3' }).click();
  await expect.poll(() => posts.length).toBe(3);
  await expect(page.locator('.toast, .notification-toast').filter({ hasText: 'Запущено устройств: 3' })).toBeVisible();
});

async function partialBatch(page: Page, unknown = false) {
  const created: Record<string, unknown>[] = [], queued: Array<{ body: Record<string, unknown>; key: string }> = [];
  await page.route('**/api/sessions', route => {
    if (route.request().method() !== 'POST') return route.continue();
    created.push(route.request().postDataJSON());
    if (created.length === 1) return route.fulfill({ status: 202, json: { session: {
      id: 'aaaaaaaa-0000-4000-8000-000000000001', state: 'starting', profileId: 'a11-gpu', hostId: 'h1',
    } } });
    return unknown ? route.abort('timedout')
      : route.fulfill({ status: 409, json: { error: { code: 'no_free_slots', message: 'No free slots' } } });
  });
  await page.route('**/api/queue', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: { entries: [], maxEntries: 3 } });
    queued.push({ body: route.request().postDataJSON(), key: route.request().headers()['idempotency-key']! });
    return route.fulfill({ status: 201, json: { id: 'queued-' + queued.length, expiresAt: new Date(Date.now() + 60000).toISOString() } });
  });
  await page.goto('/');
  await page.locator('.session-card').first().getByRole('button', { name: 'Ещё такой же' }).click();
  const dialog = page.getByRole('dialog', { name: 'Новая сессия' });
  await openLaunchSection(dialog, 'connection');
  await dialog.getByLabel('Количество устройств').fill('3');
  await dialog.getByRole('button', { name: 'Запустить ×3' }).click();
  await expect(dialog).toHaveCount(0);
  return { created, queued };
}

test('batch slot exhaustion queues only the remaining Android requests with the original settings', async ({ page }) => {
  const { created, queued } = await partialBatch(page);
  expect(created).toHaveLength(2); expect(queued).toHaveLength(2);
  expect(created.every(request => request.saveOnStop === true)).toBe(true);
  expect(new Set(queued.map(item => item.key)).size).toBe(2);
  for (const item of queued) {
    expect(item.key).toMatch(/^[a-f0-9-]{36}$/);
    expect(item.body).toEqual(created[0]);
  }
  const feedback = page.locator('.notification-toast').filter({ hasText: 'Запущено устройств: 1' });
  await expect(feedback).toContainText('2/2');
  await expect(feedback).not.toContainText('Повторите отправку');
});

test('an unknown partial Android create is never retried or converted into queued work', async ({ page }) => {
  const { created, queued } = await partialBatch(page, true);
  expect(created).toHaveLength(2); expect(queued).toHaveLength(0);
  await expect(page.locator('.notification-toast').filter({ hasText: 'Запущено 1 из 3' })).toBeVisible();
});

for (const lostReply of [1, 2, 3]) test('queue retry keeps Android request keys after losing reply ' + lostReply + ' on LAN HTTP', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined }));
  const keys: string[] = [];
  let starts = 0;
  await page.route('**/api/sessions', route => {
    if (route.request().method() !== 'POST') return route.continue();
    starts++;
    return route.fulfill({ status: 409, json: { error: { code: 'no_free_slots', message: 'No free slots' } } });
  });
  await page.route('**/api/queue', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: { entries: [], maxEntries: 3 } });
    const key = route.request().headers()['idempotency-key']!;
    keys.push(key);
    if (keys.length === lostReply) return route.abort('timedout');
    return route.fulfill({ status: 201, json: { id: 'queued-' + key, expiresAt: new Date(Date.now() + 60000).toISOString() } });
  });
  await page.goto('/');
  await page.locator('.session-card').first().getByRole('button', { name: 'Ещё такой же' }).click();
  const dialog = page.getByRole('dialog', { name: 'Новая сессия' });
  await openLaunchSection(dialog, 'connection');
  await dialog.getByLabel('Количество устройств').fill('3');
  await dialog.getByRole('button', { name: 'Запустить ×3' }).click();
  await expect(dialog).toContainText('Подтверждено заявок в очереди: ' + (lostReply - 1) + ' из 3');
  expect(keys).toHaveLength(lostReply);
  await dialog.getByRole('button', { name: 'Встать в очередь' }).click();
  await expect(dialog).toHaveCount(0);
  expect(starts).toBe(1);
  expect(keys).toHaveLength(4);
  expect(new Set(keys).size).toBe(3);
  expect(keys[lostReply]).toBe(keys[lostReply - 1]);
  for (const key of keys) expect(key).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
});
