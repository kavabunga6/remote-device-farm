import { expect, test, type Page } from '@playwright/test';

const id = (char: string) => 'sha256:' + char.repeat(64);
const stage = 'qa-staging:boot-37.0-' + 'e'.repeat(12);
const primary = 'registry.example/rdf-emulator:37.0';
const graphics = 'graphics-qa:36.1';
const container = 'c'.repeat(64);
const item = {
  package: 'system-images;android-36.1;google_apis;x86_64', sizeBytes: 8264000000,
  tags: [], digests: [], containers: [], uses: [], blockers: [],
  firstSeenAt: '2026-01-02T00:00:00Z', lastUsedAt: null,
};
const leaf = { ...item, id: id('a'), addedBytes: 1024, parentId: id('b') };
const parents = ['b', 'd'].map(char => ({ ...item, id: id(char), intermediate: true, addedBytes: 2048 }));
const protectedImages = [
  { ...item, id: id('e'), package: 'system-images;android-37.0;google_apis;x86_64',
    tagRemoval: { tags: [stage], revision: 'a'.repeat(64) },
    tags: [primary, stage], digests: ['qa-staging@' + id('e')], blockers: ['foreignAlias'] },
  { ...item, id: id('f'), tags: [graphics], containers: [container], blockers: ['container', 'foreignAlias'],
    containerDetails: [{ id: container, name: 'shared-display', running: true, sharedXorg: true }] },
];

async function cachePage(page: Page, theme: 'dark' | 'light', width: number, language = 'ru', fontScale = 1, lastTag = false) {
  const [tagged, display] = protectedImages;
  const target = lastTag ? { ...tagged, tags: [stage] } : tagged;
  await page.setViewportSize({ width, height: width > 1600 ? 1200 : 900 });
  await page.addInitScript(lang => localStorage.setItem('rdf.language', lang), language);
  await page.route('**/api/me/preferences', route => route.fulfill({ json: {
    preferences: { theme, fontFamily: 'system', fontScale, defaultAdbKeyId: null },
  } }));
  const posted: Record<string, unknown>[] = [];
  let done = false;
  await page.route('**/api/admin/image-management/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON();
    if (path.endsWith('/registry')) return route.fulfill({ json: {
      supported: true, repository: 'registry.example/rdf-emulator', items: [], maintenance: false,
    } });
    if (path.endsWith('/policy')) return route.fulfill({ json: { policy: {
      registryEnabled: false, registryKeep: 3, registryDays: 30, cacheEnabled: false, cacheDays: 30, cacheMaxGb: 0, intervalHours: 24,
    } } });
    if (path.endsWith('/preview')) return route.fulfill({ json: { plan: {
      ...body, token: 'preview', items: body.action === 'untag' ? [target] : [leaf, ...parents], blocked: false,
    } } });
    if (path.endsWith('/jobs')) {
      if (body) { posted.push(body); return route.fulfill({ json: { id: 'test-job' } }); }
      if (!posted.length) return route.fulfill({ json: { items: [] } });
      // Simulate the final DELETE while the job status is still in flight.
      // An inventory fetched in parallel would return stale data forever.
      await new Promise(resolve => setTimeout(resolve, 120));
      done = true;
      const job = { id: 'test-job', hostId: posted[0].hostId, scope: 'cache', state: 'done',
        createdAt: '2026-01-05T00:00:00Z', result: { removed: [leaf.id, ...parents.map(image => image.id)] } };
      if (posted[0].action === 'untag') return route.fulfill({ json: { items: [
        { ...job, tag: stage, result: { untagged: true, removed: lastTag ? [target.id] : [], failed: [] } },
      ] } });
      return route.fulfill({ json: { items: [job, {
        ...job, id: 'earlier', state: 'failed', errorCode: 'partial', result: { removed: [], failed: [id('6')] },
      }] } });
    }
    if (done && posted[0].action === 'untag') {
      const kept = { ...target, tags: [primary], digests: [], tagRemoval: undefined, blockers: [] };
      return route.fulfill({ json: { items: lastTag ? [leaf, display] : [leaf, kept, display] } });
    }
    return route.fulfill({ json: { items: done ? protectedImages : [leaf, target, display] } });
  });
  await page.goto('/#/admin/images');
  await page.locator('.image-tabs button').nth(1).click();
  const rows = page.locator('.image-inventory-table tbody tr');
  await expect(rows).toHaveCount(3);
  await expect(page.locator('html')).toHaveAttribute('data-effective-theme', theme);
  await page.evaluate(() => document.fonts.ready);
  return { rows, posted };
}

for (const [theme, width, language, scale] of [
  ['light', 1920, 'ru', 1.25], ['dark', 1366, 'ru', 1], ['light', 1280, 'en', 1],
] as const) {
  test('node cache exposes concrete Docker dependencies on desktop ' + theme + ' ' + width, async ({ page }, testInfo) => {
    const { rows, posted } = await cachePage(page, theme, width, language, scale);
    const tagged = rows.nth(1), display = rows.last();
    await expect(display.locator('.image-display-name')).toContainText('Android 16');
    await expect(display.locator('.image-protection-preview')).toContainText('Xorg');
    await expect(tagged.locator('.image-protection-preview')).not.toContainText('Xorg');
    for (const row of [tagged, display]) {
      await expect(row.getByRole('checkbox')).toBeDisabled();
      await row.locator('.image-protection-button').click();
      await expect(row.locator('.image-protection-details summary')).toBeFocused();
      await expect(row.locator('.image-protection-list')).toBeVisible();
    }
    await expect(tagged.locator('.image-protection-list code')).toHaveText([stage]);
    await expect(display.locator('.image-protection-list')).toContainText(graphics);
    await expect(display.locator('.image-protection-list')).toContainText('shared-display');
    await expect(display.locator('.image-protection-list')).toContainText('Xorg');
    await expect(display.locator('.image-protection-list')).toContainText(language === 'ru'
      ? 'ещё одно имя того же образа' : 'another name for the same image');
    await expect(display.locator('.image-cache-tag button')).toHaveCount(0);
    await expect(display.locator('.image-container-ref code')).toHaveAttribute('title', container);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    expect(posted).toHaveLength(0);
    const geometry = await page.locator('.image-management').evaluate(root => {
      const boxes = (selector: string) => [...root.querySelectorAll(selector)].map(e => e.getBoundingClientRect());
      const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
      const fields = boxes('.image-controls select, .image-controls input');
      const actions = boxes('.image-action-cell button');
      const code = root.querySelector('.image-cache-tag code')!;
      const tagHeight = code.getBoundingClientRect().height;
      const style = getComputedStyle(code);
      const lines = (tagHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / parseFloat(style.lineHeight);
      return {
        lines, overflow: root.scrollWidth - root.clientWidth,
        clipped: [...root.querySelectorAll('.image-protection-list, .image-protection-list code')].some(e => e.scrollWidth > e.clientWidth + 1),
        height: spread(fields.map(box => box.height)), top: spread(fields.map(box => box.top)),
        buttons: spread(actions.map(box => box.height)), right: spread(actions.map(box => box.right)),
      };
    });
    expect(geometry.clipped).toBe(false);
    expect(geometry.lines).toBeLessThanOrEqual(2.05);
    for (const value of [geometry.overflow, geometry.height, geometry.top, geometry.buttons, geometry.right]) expect(value).toBeLessThanOrEqual(1);
    await page.locator('.image-management').screenshot({ path: testInfo.outputPath('cache-details.png'), animations: 'disabled' });
    for (const search of ['Xorg', 'shared-display', container.slice(0, 12)]) {
      await page.locator('.image-controls input').fill(search);
      await expect(rows).toHaveCount(1);
      await expect(rows.first().locator('.image-display-name')).toContainText('Android 16');
    }
  });
}

test('workload names distinguish a session, a validator and a misleading Docker container name', async ({ page }) => {
  const { rows } = await cachePage(page, 'dark', 1366);
  const names = ['rdf-android', 'rdf-check', 'rdf-read-ahead', 'rdf-xorg-misleading-name'];
  const copies = names.map((name, i) => ({
    ...item, id: id(String(i)), containers: [container], blockers: ['container'],
    containerDetails: [{ id: container, name, running: true, sharedXorg: false, workload: ['emulator', 'image-validation', 'read-ahead'][i] }],
  }));
  await page.route('**/api/admin/image-management/cache/*', route => route.fulfill({ json: { items: copies } }));
  await page.locator('.image-refresh').click();
  await expect(page.locator('.image-protection-preview')).toHaveText(['Эмулятор', 'Проверка образа', 'Подготовка образа к запуску', 'Используется контейнером']);
  await page.locator('.image-controls input').fill('Проверка образа');
  await expect(rows).toHaveCount(1);
  await rows.first().locator('.image-protection-button').click();
  await expect(rows.first().locator('.image-container-ref code')).toContainText('rdf-check');
});

test('a newly protected cache copy never offers profile deletion', async ({ page }) => {
  const { rows, posted } = await cachePage(page, 'light', 1440);
  await page.route('**/api/admin/image-management/preview', route => route.fulfill({ json: { plan: {
    ...route.request().postDataJSON(), token: 'blocked', blocked: true,
    items: [{ ...leaf, blockers: ['reference', 'cacheChild'], dependentIds: [id('5')],
      uses: [{ kind: 'profile', id: 'phone', name: 'Phone', image: 'registry/rdf-emulator:phone' }] }],
  } } }));
  await rows.first().locator('.image-action-cell button').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.locator('.image-protection-list')).toContainText(id('5'));
  await expect(dialog.locator('.image-protection-list')).toContainText('docker image ls');
  await expect(dialog.locator('.image-profile-impact')).toHaveCount(0);
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Выполнить очистку', exact: true })).toBeDisabled();
  expect(posted).toHaveLength(0);
});

test('cache preview covers intermediate IDs and final history cannot leave stale rows', async ({ page }, testInfo) => {
  const { rows, posted } = await cachePage(page, 'dark', 1440);
  await rows.first().locator('.image-action-cell button').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.locator('.image-added-size')).toContainText('5');
  await dialog.locator('.image-parent-list summary').click();
  await expect(dialog.locator('.image-parent-list code')).toHaveText(parents.map(parent => parent.id));
  await dialog.screenshot({ path: testInfo.outputPath('cache-plan.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: 'Выполнить очистку', exact: true }).click();
  await expect(rows).toHaveCount(2);
  expect(posted).toHaveLength(1);
  expect(posted[0].ids).toEqual([leaf.id]);
  expect(posted[0].items).toBeUndefined();
  await page.locator('.image-tabs button').last().click();
  const receipts = page.locator('.image-job-receipt');
  await expect(receipts).toHaveCount(2);
  await receipts.first().locator('summary').click();
  await expect(receipts.first().locator('code')).toHaveText([leaf.id, ...parents.map(parent => parent.id)]);
  await receipts.last().locator('summary').click();
  await expect(receipts.last().locator('code')).toHaveText([id('6')]);
  await page.locator('.image-management').screenshot({ path: testInfo.outputPath('cache-history.png'), animations: 'disabled' });
});

for (const [theme, width, scale, lastTag] of [
  ['light', 1920, 1.25, false], ['dark', 1366, 1, true],
] as const) {
  test('confirm a cache tag on one node only ' + theme, async ({ page }, testInfo) => {
    const { rows, posted } = await cachePage(page, theme, width, 'ru', scale, lastTag);
    const target = rows.nth(1);
    const node = await page.locator('.image-node-field select').inputValue();
    await rows.last().locator('.image-protection-button').click();
    await expect(rows.last().locator('.image-cache-tag button')).toHaveCount(0);
    await target.locator('.image-protection-button').click();
    const action = target.getByRole('button', { name: 'Снять тег · ' + stage });
    await expect(action).toBeEnabled();
    const offset = await target.locator('.image-cache-tag').evaluate(row => {
      const center = (selector: string) => {
        const box = row.querySelector(selector)!.getBoundingClientRect();
        return box.y + box.height / 2;
      };
      return Math.abs(center('code') - center('button'));
    });
    expect(offset).toBeLessThanOrEqual(1);
    await action.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.locator('.image-tag-target')).toHaveText(stage);
    await expect(dialog.locator('.image-tag-preview')).toContainText(id('e'));
    await expect(dialog.locator('.image-tag-preview')).not.toContainText('qa-staging@');
    if (lastTag) await expect(dialog.locator('.image-tag-warning')).toContainText('последняя ссылка');
    else await expect(dialog.locator('.image-tag-preview')).toContainText(primary);
    await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(posted).toHaveLength(0);
    await action.click();
    const confirm = dialog.getByRole('button', { name: 'Снять тег', exact: true });
    await expect(confirm).toBeEnabled();
    await page.evaluate(() => document.fonts.ready);
    await dialog.screenshot({ path: testInfo.outputPath('cache-untag-' + theme + '.png'), animations: 'disabled' });
    const deviation = await dialog.evaluate(root => {
      const [a, b] = [...root.querySelectorAll('footer button')].map(e => e.getBoundingClientRect());
      const overflow = [...root.querySelectorAll('.image-dialog-body, .image-tag-preview, code')].map(e => e.scrollWidth - e.clientWidth);
      return Math.max(Math.abs(a.top - b.top), Math.abs(a.bottom - b.bottom), ...overflow);
    });
    expect(deviation).toBeLessThanOrEqual(1);
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(rows).toHaveCount(lastTag ? 2 : 3);
    if (!lastTag) await expect(target.getByRole('checkbox')).toBeEnabled();
    expect(posted).toEqual([{ action: 'untag', scope: 'cache', hostId: node, tag: stage, ids: [id('e')], token: 'preview' }]);
    await page.locator('.image-tabs button').last().click();
    const history = page.locator('.image-history-table');
    await expect(history.locator('.image-job-tag')).toHaveText(stage);
    await expect(history).toContainText('Тег снят');
    await expect(history.locator('.image-job-receipt')).toHaveCount(lastTag ? 1 : 0);
    if (lastTag) await expect(history.locator('.image-job-receipt code')).toHaveText(id('e'));
  });
}

test('a stale untag confirmation needs a new preview and cannot submit twice', async ({ page }) => {
  const { rows } = await cachePage(page, 'dark', 1440);
  let jobs = 0;
  await page.route('**/api/admin/image-management/jobs', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    jobs++;
    await route.fulfill({ status: 409, json: { error: 'changed', message: 'changed' } });
  });
  await rows.nth(1).locator('.image-protection-button').click();
  await rows.nth(1).locator('.image-cache-tag button').click();
  const dialog = page.getByRole('alertdialog');
  const confirm = dialog.locator('footer .danger');
  await confirm.click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(confirm).toBeDisabled();
  await dialog.locator('footer .outline').click();
  expect(jobs).toBe(1);
});

for (const [theme, width, scale] of [['light', 1920, 1.25], ['dark', 1366, 1]] as const) {
  test('selected cleanup shows live progress without rescanning Docker ' + theme, async ({ page }, testInfo) => {
    const { rows } = await cachePage(page, theme, width, 'ru', scale);
    const preview = Promise.withResolvers<void>(), submit = Promise.withResolvers<void>();
    let reads = 0, submissions = 0, confirmed = 0, statusRequests = 0;
    const items = [leaf, ...parents];
    await page.route('**/api/admin/image-management/cache/*', route => {
      reads++;
      return route.fulfill({ json: { items: confirmed === 3 ? protectedImages : [leaf, ...protectedImages] } });
    });
    await page.route('**/api/admin/image-management/preview', async route => {
      await preview.promise;
      return route.fulfill({ json: { plan: { ...route.request().postDataJSON(), token: 'proof', items, blocked: false } } });
    });
    await page.route('**/api/admin/image-management/jobs', async route => {
      if (route.request().method() === 'POST') {
        submissions++;
        expect(route.request().postDataJSON().ids).toEqual([leaf.id]);
        await submit.promise;
        return route.fulfill({ status: 202, json: { id: 'real-job', state: 'queued' } });
      }
      statusRequests++;
      const state = confirmed === 3 ? 'done' : confirmed > 0 ? 'running' : 'queued';
      return route.fulfill({ json: { items: [{
        id: 'real-job', scope: 'cache', hostId: 'h1', state, stage: confirmed ? 'deleting' : 'queued',
        totalItems: items.length, createdAt: new Date(Date.now() - 15000).toISOString(),
        result: { removed: items.slice(0, confirmed).map(x => x.id), failed: [] },
      }] } });
    });
    const trigger = page.locator('.image-selection-actions .danger-outline');
    await page.locator('.image-select-all input').check();
    await trigger.click();
    const progress = page.getByRole('dialog', { name: 'Ход очистки' });
    const confirm = page.getByRole('alertdialog');
    await expect(progress).toContainText('Проверяем образы и зависимости');
    await expect(progress).toContainText('Выбрано 1');
    await expect(progress.locator('progress')).not.toHaveAttribute('value');
    await expect(confirm).toHaveCount(0);
    expect(submissions).toBe(0);
    await progress.screenshot({ path: testInfo.outputPath('checking-' + theme + '.png'), animations: 'disabled' });
    preview.resolve();
    await confirm.locator('.danger').click();
    await expect(progress).toContainText('Проверяем план');
    await page.keyboard.press('Escape');
    await expect(progress).toBeVisible();
    submit.resolve();
    await expect(progress).toContainText('В очереди');
    await expect(progress).toContainText('Удалено 0 из 3');
    await expect.poll(() => statusRequests).toBeGreaterThan(0);
    confirmed = 1;
    await expect(progress).toContainText('Удалено 1 из 3');
    await expect(progress.locator('progress')).toHaveAttribute('value', '1');
    await expect(progress.locator('progress')).toHaveAttribute('max', '3');
    await progress.screenshot({ path: testInfo.outputPath('progress-' + theme + '.png'), animations: 'disabled' });
    const delta = await progress.evaluate(root => {
      const centers = (selector: string) => [...root.querySelectorAll(selector)].map(n => {
        const rect = n.getBoundingClientRect();
        return rect.y + rect.height / 2;
      });
      const deviation = (v: number[]) => Math.max(...v) - Math.min(...v);
      return Math.max(root.scrollWidth - root.clientWidth,
        ...[...root.querySelectorAll('.image-dialog-body,.image-progress-row')].map(n => n.scrollWidth - n.clientWidth),
        deviation(centers('header > *')), deviation(centers('.image-progress-stage > *')));
    });
    expect(delta).toBeLessThanOrEqual(1);
    await progress.getByRole('button', { name: 'Свернуть' }).click();
    await expect(progress).toHaveCount(0);
    await expect(rows.first().getByRole('checkbox')).toBeDisabled();
    confirmed = 2;
    await page.locator('.image-process button').click();
    await expect(progress).toContainText('Удалено 2 из 3');
    expect(reads).toBe(0);
    if (theme === 'light') await progress.getByRole('button', { name: 'Свернуть' }).click();
    confirmed = 3;
    if (theme === 'light') await page.locator('.image-refresh').click();
    await expect(progress).toHaveCount(0);
    await expect(rows).toHaveCount(2);
    expect(reads).toBe(1);
    expect(submissions).toBe(1);
  });
}

test('cancelled preview cannot reopen over a new confirmation or submit any job', async ({ page }) => {
  const { rows, posted } = await cachePage(page, 'light', 1280);
  const old = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  let previews = 0;
  await page.route('**/api/admin/image-management/preview', async route => {
    const first = ++previews === 1;
    if (first) { started.resolve(); await old.promise; }
    await route.fulfill({ json: { plan: {
      ...route.request().postDataJSON(), token: 'proof', items: first ? [leaf, ...parents] : [leaf], blocked: false,
    } } });
  });
  const button = rows.first().locator('.image-action-cell button');
  await button.click();
  await started.promise;
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await button.click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('Образов к удалению: 1');
  old.resolve();
  await expect(confirm.locator('.image-parent-list')).toHaveCount(0);
  await confirm.locator('footer .outline').click();
  expect(posted.length).toBe(0);
});

test('reopened progress keeps the last checkpoint through a failed status read', async ({ page }) => {
  await cachePage(page, 'dark', 1440);
  let status = 'running', offline = false;
  await page.route('**/api/admin/image-management/jobs', async route => {
    expect(route.request().method()).toBe('GET');
    if (offline) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    return route.fulfill({ json: { items: [{
      id: 'existing', hostId: 'h1', scope: 'cache', state: status, stage: 'deleting', totalItems: 10,
      result: { removed: [leaf.id], failed: [] }, createdAt: new Date().toISOString(),
    }] } });
  });
  await page.reload();
  await page.locator('.image-process button').click();
  const progress = page.locator('.image-progress-dialog');
  await expect(progress).toContainText('Удалено 1 из 10');
  offline = true;
  await expect(progress.getByRole('alert')).toContainText('Пробуем ещё раз');
  await expect(progress).toContainText('Удалено 1 из 10');
  offline = false;
  status = 'done';
  await expect(progress).toHaveCount(0);
});
