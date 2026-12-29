import { includeViewport } from './viewport';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { selectDeviceView } from './device-workspace';

const id = 'cbd55091-aaaa-bbbb-cccc-000000000001';
const name = 'x'.repeat(32);
const saved = {
  id, name: 'Android 16', profileId: 'a11-gpu', profileName: 'Android 16', hostId: 'h1',
  requestId: id, persistent: true, snapshots: true, quickBoot: true, state: 'off',
};
const storage = {
  usedBytes: 5_500_000_000, snapshotBytes: 2_500_000_000, quickBootBytes: 1_000_000_000,
  snapshots: [{ name, usedBytes: 1_500_000_000 }], measuredAt: '2026-01-03T08:12:00Z',
};

async function appearance(page: Page, theme: string) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/api/me/preferences*', route => route.fulfill({ json: {
    preferences: { theme, fontScale: theme === 'dark' ? 1.25 : 1, fontFamily: 'system', defaultAdbKeyId: null },
  }}));
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
}

async function inspect(group: Locator, info: TestInfo, tag: string) {
  const page = group.page();
  for (const width of [1440, 900, 390]) {
    if (!includeViewport(width)) continue;
    await page.setViewportSize({ width, height: 980 });
    await page.evaluate(() => document.fonts.ready);
    await group.scrollIntoViewIfNeeded();
    const metrics = await group.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      const buttons = Array.from(node.querySelectorAll('.session-card-actions button, .snapshot-row button'),
        button => button.getBoundingClientRect()).map(({ left, right, top, bottom, height }) => ({ left, right, top, bottom, height }));
      const overflow = Array.from(node.querySelectorAll('.storage-summary, dl, .snapshot-row, .snapshot-entry'),
        row => row.scrollWidth - row.clientWidth);
      return { overflow: Math.max(...overflow, node.scrollWidth - node.clientWidth), left: bounds.left, right: bounds.right, buttons };
    });
    expect(metrics.left).toBeGreaterThanOrEqual(0);
    expect(metrics.right).toBeLessThanOrEqual(width);
    expect(metrics.overflow).toBeLessThanOrEqual(1);
    const [first, ...others] = metrics.buttons;
    for (const button of others) {
      expect(Math.abs(first.height - button.height)).toBeLessThanOrEqual(1);
      const axis = button.top >= first.bottom ? ['left', 'right'] as const : ['top', 'bottom'] as const;
      for (const key of axis) expect(Math.abs(first[key] - button[key])).toBeLessThanOrEqual(1);
    }
    await group.screenshot({ path: info.outputPath(tag + '-' + width + '.png') });
  }
}

for (const theme of ['light', 'dark']) {
  test('saved usage includes snapshots and does not change boot settings · ' + theme, async ({ page }, info) => {
    await appearance(page, theme);
    await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: [] } }));
    await page.route('**/api/virtual-devices', route => route.fulfill({ json: { devices: [
      { ...saved, storage }, { ...saved, id: 'legacy', name: 'Android 12' },
    ] } }));
    await page.goto('/#/overview');
    const cards = page.locator('.saved-session');
    const card = cards.first();
    await expect(card.locator('.storage-summary strong')).toHaveText('На диске 5,5 ГБ');
    await expect(card.locator('.storage-summary small')).toHaveText('из них снимки 2,5 ГБ');
    await expect(card.locator('time')).toHaveAttribute('datetime', storage.measuredAt);
    await expect(cards.last().locator('.storage-summary')).toHaveText('На диске —');
    await expect(cards.last().locator('time, .storage-details')).toHaveCount(0);
    await card.locator('.storage-details summary').click();
    await expect(card.locator('dd')).toHaveText(['1 ГБ', '1,5 ГБ']);
    await expect(card.getByRole('combobox')).toHaveValue('cold');
    await inspect(card, info, 'saved');
  });

  test('live snapshots refresh sizes with the inventory and keep deletion controls aligned · ' + theme, async ({ page }, info) => {
    await appearance(page, theme);
    for (const path of ['sessions', 'sessions/' + id]) await page.route('**/api/' + path, async route => {
      const body = await (await route.fetch()).json();
      (body.session ?? body.sessions[0]).snapshots = true;
      await route.fulfill({ json: body });
    });
    let measured = true;
    await page.route('**/api/sessions/' + id + '/snapshots', route => route.fulfill({ json: {
      snapshots: [name, 'blank', 'unknown'], snapshotSizes: measured ? { [name]: 500_000_000, blank: 0 } : undefined,
    } }));
    await page.goto('/#/session/' + id);
    await selectDeviceView(page, 'tools');
    await page.locator('#tool-tab-info').click();
    const panel = page.locator('.session-snapshots');
    await panel.locator('summary').click();
    await expect(panel.locator('.snapshot-entry small')).toHaveText(['500 МБ', '0 Б', '—']);
    await inspect(panel, info, 'live');
    measured = false;
    await panel.locator('summary').click();
    await panel.locator('summary').click();
    await expect(panel.locator('.snapshot-entry small')).toHaveText(['—', '—', '—']);
  });
}

test('invalid, missing and boundary storage samples never round unknown to zero', async ({ page }) => {
  const values = [undefined, null, -1, 0.1, Number.MAX_SAFE_INTEGER + 1, 0, 1, 999, 1000, 1e6, 1e9, Number.MAX_SAFE_INTEGER];
  let seed = 0x54f047c;
  for (let i = 0; i < 16; ++i) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    values.push((i % 2 ? 1 : -1) * seed);
  }
  await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: [] } }));
  await page.route('**/api/virtual-devices', route => route.fulfill({ json: {
    devices: values.map((usedBytes, i) => ({ ...saved, id: String(i), storage: { usedBytes } })),
  } }));
  await page.goto('/#/overview');
  const results = page.locator('.storage-summary strong');
  await expect(results).toHaveCount(values.length);
  const labels = await results.allTextContents();
  for (const [i, value] of values.entries()) {
    if (typeof value !== 'number' || value < 0 || !Number.isSafeInteger(value)) expect(labels[i]).toBe('На диске —');
    else if (!value) expect(labels[i]).toMatch(/0\sБ$/);
    else expect(labels[i]).not.toMatch(/(—| 0\sБ)$/);
  }
});
