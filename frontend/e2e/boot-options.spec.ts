import { includeViewport } from './viewport';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { selectDeviceView } from './device-workspace';

const id = 'cbd55091-aaaa-bbbb-cccc-000000000001';
const profile = {
  id: 'preview-37', name: 'Android 17', image: 'registry/rdf-emulator@sha256:' + 'b'.repeat(64), deviceType: 'mobile',
  cpu: 4, memoryMb: 4096, diskGb: 8, enabled: true, emulatorParams: '', abi: 'x86_64',
};

async function appearance(page: Page, theme: string) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/api/me/preferences*', route => route.fulfill({ json: {
    preferences: { theme, fontScale: theme === 'dark' ? 1.25 : 1, fontFamily: 'system', defaultAdbKeyId: null },
  }}));
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
}
async function inspect(group: Locator, page: Page, testInfo: TestInfo, tag: string) {
  for (const width of [1440, 390]) {
    if (!includeViewport(width)) continue;
    await page.setViewportSize({ width, height: 980 });
    await page.evaluate(() => document.fonts.ready);
    await group.scrollIntoViewIfNeeded();
    const geometry = await group.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const controls = Array.from(element.querySelectorAll('input,button,select'), node => node.getBoundingClientRect())
        .filter(rect => rect.width > 0).map(({ top, bottom, left, right, height }) => ({ top, bottom, left, right, height }));
      return { bounds: [bounds.left, bounds.right], overflow: element.scrollWidth - element.clientWidth, controls };
    });
    expect(geometry.bounds[0]).toBeGreaterThanOrEqual(0);
    expect(geometry.bounds[1]).toBeLessThanOrEqual(width);
    expect(geometry.overflow).toBeLessThanOrEqual(1);
    if (tag === 'options') {
      const differences = await group.locator('label').evaluateAll(labels => labels.map(label => {
        const input = label.querySelector('input')!.getBoundingClientRect();
        const title = label.querySelector('strong')!.getBoundingClientRect();
        return Math.abs((input.top + input.bottom - title.top - title.bottom) / 2);
      }));
      for (const diff of differences) expect(diff).toBeLessThanOrEqual(1);
    }
    const [first, second] = geometry.controls;
    expect(Math.abs(first.height - second.height)).toBeLessThanOrEqual(1);
    if (tag === 'options' || second.top >= first.bottom) {
      expect(Math.abs(first.left - second.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(first.right - second.right)).toBeLessThanOrEqual(1);
    } else {
      expect(Math.abs(first.top - second.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(first.bottom - second.bottom)).toBeLessThanOrEqual(1);
    }
    await group.screenshot({ path: testInfo.outputPath(tag + '-' + width + '.png') });
  }
}

for (const theme of ['light', 'dark']) {
  test('boot choices reset and reach the correct launch API · ' + theme, async ({ page }, info) => {
    await appearance(page, theme);
    const busy = theme === 'dark';
    const requests: unknown[] = [];
    await page.route('**/api/profiles', route => route.fulfill({ json: { profiles: [profile] } }));
    await page.route('**/api/hosts', async route => {
      const data = await (await route.fetch()).json();
      for (const host of data.hosts) {
        host.usedSlots = busy ? host.slots : 0;
        host.lastSeenAt = new Date().toISOString();
        host.metrics = { ...host.metrics, androidSnapshots: true };
      }
      await route.fulfill({ json: data });
    });
    for (const endpoint of ['sessions', 'queue']) await page.route('**/api/' + endpoint, route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: endpoint === 'queue' ? { entries: [], maxEntries: 5 } : { sessions: [] } });
      expect(endpoint).toBe(busy ? 'queue' : 'sessions');
      requests.push(route.request().postDataJSON().launchOptions);
      return route.fulfill({ status: 409, json: { error: { code: 'snapshot_unavailable' } } });
    });
    await page.goto('/#/overview');
    const modal = page.getByRole('dialog');
    const opts = modal.locator('.create-boot-section');
    const open = async () => {
      await page.getByRole('button', { name: 'Новая сессия', exact: true }).first().click();
      await modal.locator('#create-settings-toggle').click();
      await expect(opts).not.toHaveAttribute('open');
      await opts.locator('summary').click();
      await expect(opts.locator('input:checked')).toHaveCount(0);
    };
    await open();
    await opts.locator('[name=quickBoot]').check();
    await inspect(opts, page, info, 'options');
    await modal.locator('.create-reset').click();
    await expect(opts.locator('input:checked')).toHaveCount(0);
    await opts.locator('[name=snapshots]').check();
    await modal.locator('.create-session-close').click();
    await open();
    const submit = modal.locator('button[type=submit]');
    await opts.locator('[name=quickBoot]').check();
    await opts.locator('[name=snapshots]').check();
    await modal.locator('.create-advanced-settings > summary').click();
    await modal.locator('#launch-params').fill('-no-snapshot');
    await expect(submit).toBeDisabled();
    await modal.locator('#launch-params').fill('');
    await submit.click();
    await expect.poll(() => requests).toEqual([{ quickBoot: true, snapshots: true, emulatorParams: '' }]);
    await expect(modal.locator('.create-error')).toBeVisible();
  });

  test('saved sessions require an explicit boot choice and snapshot confirmation · ' + theme, async ({ page }, info) => {
    await appearance(page, theme);
    const starts: unknown[] = [];
    const saved = { id, name: 'QA Android', profileId: profile.id, profileName: profile.name, hostId: 'h1',
      requestId: id, persistent: true, snapshots: true, quickBoot: true, state: 'off' };
    await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: [] } }));
    await page.route('**/api/virtual-devices**', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { devices: [saved] } });
      expect(route.request().url().endsWith('/start')).toBe(true);
      starts.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error: { code: 'device_busy' } } });
    });
    await page.goto('/#/overview');
    const card = page.locator('.saved-session');
    const mode = card.getByRole('combobox');
    const launch = card.getByRole('button', { name: 'Запустить', exact: true });
    const base = { saveOnStop: true, expectedRequestId: id };
    await expect(mode).toHaveValue('cold');
    await launch.click();
    await expect.poll(() => starts).toEqual([base]);
    await mode.focus();
    await mode.press('ArrowDown');
    await expect(mode).toHaveValue('quick');
    await launch.click();
    await expect.poll(() => starts[1]).toEqual({ ...base, quickBoot: true });
    await mode.selectOption('snapshot');
    const name = card.getByRole('textbox');
    for (const value of ['../test', '-start', '_no', 'x'.repeat(33), 'два']) {
      await name.fill(value);
      await expect(launch).toBeDisabled();
    }
    await inspect(card, page, info, 'resume');
    await name.fill('qa-1');
    page.once('dialog', dialog => dialog.dismiss());
    await launch.click();
    expect(starts).toHaveLength(2);
    page.once('dialog', dialog => dialog.accept());
    await launch.click();
    await expect.poll(() => starts[2]).toEqual({ ...base, snapshot: 'qa-1' });
    await page.reload();
    await expect(mode).toHaveValue('cold');
  });

  test('snapshots only load on open and mutations are confirmed · ' + theme, async ({ page }, info) => {
    await appearance(page, theme);
    const writes: unknown[] = [];
    let reads = 0;
    const entries = ['seed', 'a', 'b', 'c'];
    for (const path of ['sessions', 'sessions/' + id]) await page.route('**/api/' + path, async route => {
      const body = await (await route.fetch()).json();
      const session = body.session ?? body.sessions[0];
      session.snapshots = true;
      session.diskMode = 'temporary';
      await route.fulfill({ json: body });
    });
    await page.route('**/api/sessions/' + id + '/snapshots', route => {
      if (route.request().method() === 'GET') {
        reads++;
        return route.fulfill({ json: { snapshots: entries } });
      }
      const body = route.request().postDataJSON();
      writes.push(body);
      if (body.action === 'save') entries.push(body.name);
      else entries.splice(entries.indexOf(body.name), 1);
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto('/#/session/' + id);
    await selectDeviceView(page, 'tools');
    await page.locator('#tool-tab-info').click();
    const card = page.locator('.session-snapshots');
    await expect(card).toBeVisible();
    expect(reads).toBe(0);
    await card.locator('summary').click();
    const input = card.getByRole('textbox');
    const save = card.getByRole('button', { name: 'Сохранить', exact: true });
    await input.fill('seed');
    await expect(save).toBeDisabled();
    await input.fill('x'.repeat(32));
    await inspect(card, page, info, 'manager');
    await save.click();
    await expect(input).toBeDisabled();
    const remove = card.getByRole('button', { name: 'Удалить seed' });
    await expect(remove).toBeEnabled();
    page.once('dialog', dialog => dialog.dismiss());
    await remove.click();
    expect(writes).toHaveLength(1);
    page.once('dialog', dialog => dialog.accept());
    await remove.click();
    await expect(input).toBeEnabled();
    expect(writes).toEqual([{ action: 'save', name: 'x'.repeat(32) }, { action: 'delete', name: 'seed' }]);
  });
}
