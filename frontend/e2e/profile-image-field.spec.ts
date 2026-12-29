import { viewportCase } from './viewport';
import { expect, test, type Page } from '@playwright/test';

const endpoint = '**/api/admin/image-management/registry';
const repository = 'registry.example.test:5000/rdf-emulator';
const digest = (id: string) => 'sha256:' + id.repeat(64);
const tag = '36.1-google_apis-x86_64';
const current = repository + ':' + tag + '@' + digest('a');
const custom = 'images.example.test:5000/project/custom:qa-8';
const items = [
  { digest: digest('b'), tags: [], package: 'system-images;android-35;default;arm64-v8a', uses: [] },
  { digest: digest('a'), tags: [tag], package: 'system-images;android-36.1;google_apis;x86_64',
    uses: [{ kind: 'catalog', image: current }] },
  { digest: digest('c'), tags: ['qa-arm64'], package: null, uses: [] },
];
const inventory = { supported: true, repository, items, maintenance: false };

async function openProfile(page: Page, edit = false) {
  await page.goto('/#/admin/profiles');
  await page.locator(edit ? '.admin-profile-row .card-primary-action' : '.admin-profile-heading-actions button.primary').first().click();
  const dialog = page.locator('.profile-modal');
  await expect(dialog).toBeVisible();
  return { dialog, field: dialog.getByRole('combobox', { name: 'Docker-образ', exact: true }),
    list: dialog.getByRole('listbox'), toggle: dialog.locator('.profile-image-toggle') };
}

async function captureWrites(page: Page) {
  const writes: Record<string, unknown>[] = [];
  await page.route(/\/api\/admin\/profiles(?:\/[a-z\d-]+)?$/, async route => {
    if (!['POST', 'PATCH'].includes(route.request().method())) return route.fallback();
    writes.push(route.request().postDataJSON());
    await route.fulfill({ json: { profile: writes.at(-1) } });
  });
  return writes;
}

test('published images can be searched and pinned without changing other profile fields', async ({ page }) => {
  const writes = await captureWrites(page);
  let reads = 0;
  await page.route(endpoint, route => { reads++; return route.fulfill({ json: inventory }); });
  const { dialog, field, list, toggle } = await openProfile(page);
  await dialog.getByLabel('ID профиля').fill('qa-image');
  await dialog.getByLabel('Название', { exact: true }).fill('QA Device');
  await dialog.getByLabel('Версия Android', { exact: true }).fill('16');
  expect(reads).toBe(0);
  await toggle.click();
  await expect(field).toBeFocused();
  await expect(list.getByRole('option')).toHaveCount(3);
  await expect(list.getByRole('option').first()).toContainText('Android 16 · Google APIs');
  await expect(dialog.locator('.profile-image-source')).toContainText('Registry (3)');
  await field.fill('API 36.1 x86');
  await expect(list.getByRole('option')).toHaveCount(1);
  await expect(dialog.locator('.profile-image-source')).toContainText('Registry (1)');
  await field.press('ArrowDown');
  await expect(field).toHaveAttribute('aria-activedescendant', /-images-0$/);
  await field.press('Enter');
  await expect(list).toBeHidden();
  await expect(field).toHaveValue(current);
  expect(writes).toEqual([]);
  await field.click();
  await expect(list.getByRole('option')).toHaveCount(3);
  await expect(list.getByRole('option', { selected: true })).toHaveCount(1);
  await field.press('Escape');
  await expect(field).toBeFocused();
  await expect(list).toBeHidden();
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden();
  expect(reads).toBe(1);
  expect(writes).toEqual([expect.objectContaining({ id: 'qa-image', name: 'QA Device', androidVersion: '16', image: current })]);
});

test('editing accepts an untagged build by digest and an arbitrary replacement after filtering', async ({ page }) => {
  const writes = await captureWrites(page);
  await page.route(endpoint, route => route.fulfill({ json: inventory }));
  const { dialog, field, list, toggle } = await openProfile(page, true);
  const original = await field.inputValue();
  await field.click();
  await expect(list.getByRole('option')).toHaveCount(3);
  await expect(field).toHaveValue(original);
  await field.fill('bbbbbbbb');
  await list.getByRole('option', { name: /Android 15/ }).click();
  await expect(field).toHaveValue(repository + '@' + digest('b'));
  await toggle.click();
  await field.fill('QA-ARM64');
  await expect(list.getByRole('option')).toHaveCount(1);
  await field.press('ArrowUp');
  await field.press('Enter');
  await expect(field).toHaveValue(repository + '@' + digest('c'));
  await field.fill(custom);
  await expect(dialog.getByRole('status')).toContainText('Совпадений нет');
  await field.press('Tab');
  await expect(list).toBeHidden();
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([expect.objectContaining({ image: custom })]);
});

test('manual editing survives a failed lookup, retry, late result and keyboard dismissal', async ({ page }) => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let reads = 0;
  await page.route(endpoint, async route => {
    if (++reads === 1) return route.fulfill({ status: 503, json: {} });
    await gate;
    return route.fulfill({ json: inventory });
  });
  const { field, dialog, list } = await openProfile(page);
  await field.click();
  await expect(dialog.getByRole('status')).toContainText('Не удалось загрузить список');
  await field.press('Escape');
  await field.click();
  await expect(dialog.getByRole('status')).toContainText('Загрузка');
  await field.fill(custom);
  finish();
  await expect(dialog.getByRole('status')).toContainText('Совпадений нет');
  await expect(field).toHaveValue(custom);
  await field.press('Escape');
  await expect(list).toBeHidden();
  await expect(dialog).toBeVisible();
  await field.press('Escape');
  await expect(dialog).toBeHidden();
  expect(reads).toBe(2);
});

test('Enter cannot submit a search term before the registry responds or before a choice', async ({ page }) => {
  const writes = await captureWrites(page);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  await page.route(endpoint, async route => {
    await gate;
    return route.fulfill({ json: inventory });
  });
  const { field, dialog, list } = await openProfile(page, true);
  await field.fill('36');
  await expect(dialog.getByRole('status')).toContainText('Загрузка');
  try {
    await field.press('ArrowDown');
    await field.press('Enter');
    await expect(dialog).toBeVisible();
    await expect(field).toHaveValue('36');
    expect(writes).toEqual([]);
  } finally { finish(); }
  await expect(list.getByRole('option')).toHaveCount(1);
  await field.press('ArrowDown');
  await field.press('Enter');
  await expect(field).toHaveValue(current);
  await field.fill(custom);
  await field.press('Enter');
  await expect(field).toHaveValue(custom);
  await expect(dialog).toBeVisible();
  expect(writes).toEqual([]);
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([expect.objectContaining({ image: custom })]);
});

for (const supported of [true, false]) {
  test('manual address works with ' + (supported ? 'an empty registry' : 'an external registry'), async ({ page }) => {
    const writes = await captureWrites(page);
    await page.route(endpoint, route => route.fulfill({ json: { supported, repository: supported ? repository : null, items: [] } }));
    const { dialog, field } = await openProfile(page, true);
    await field.fill(custom);
    await expect(dialog.getByRole('status')).toContainText(supported ? 'Образов пока нет' : 'встроенного Registry');
    await dialog.locator('button[type="submit"]').click();
    await expect(dialog).toBeHidden();
    expect(writes).toEqual([expect.objectContaining({ image: custom })]);
  });
}

test('profile managers without images.view can type without querying the registry', async ({ page }) => {
  const writes = await captureWrites(page);
  let reads = 0;
  await page.route('**/api/me', route => route.fulfill({ json: { user: {
    id: 'u1', username: 'operator', role: 'user', permissions: ['sessions.view', 'profiles.view', 'profiles.manage'],
  } } }));
  await page.route(endpoint, route => { reads++; return route.fulfill({ json: inventory }); });
  const { dialog, toggle } = await openProfile(page, true);
  await expect(toggle).toHaveCount(0);
  await dialog.getByRole('textbox', { name: 'Docker-образ' }).fill(custom);
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([expect.objectContaining({ image: custom })]);
  expect(reads).toBe(0);
});

for (const [theme, width, height, fontScale, language] of [
  ['light', 1440, 900, 1, 'ru'], ['dark', 1366, 768, 1.25, 'ru'],
  ['light', 390, 844, 1, 'ru'], ['dark', 390, 844, 1, 'ru'],
  ['light', 1280, 780, 1.5, 'de'], ['dark', 1280, 800, 1, 'ar'],
] as const) {
  test('registry field and popup alignment · ' + [theme, width, fontScale, language].join('/'), viewportCase(width), async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(value => localStorage.setItem('rdf.language', value), language);
    await page.route('**/api/me/preferences', route => route.fulfill({ json: {
      preferences: { theme, fontFamily: 'system', fontScale, defaultAdbKeyId: null },
    } }));
    const longTag = 'qa-' + 'long-name-'.repeat(10);
    await page.route(endpoint, route => route.fulfill({ json: { ...inventory, items: [
      ...items, { digest: digest('d'), package: null, tags: [longTag], uses: [] },
      ...Array.from('ef123456789', id => ({ ...items[1], digest: digest(id), uses: [] })),
    ] } }));
    const { dialog, toggle, list } = await openProfile(page);
    await expect(page.locator('html')).toHaveAttribute('lang', language);
    await expect(page.locator('html')).toHaveAttribute('data-effective-theme', theme);
    await page.evaluate(() => document.fonts.ready);
    const field = dialog.locator('.profile-image-input input');
    const measure = () => dialog.evaluate(element => {
      const area = element.querySelector('.profile-editor-fields')!;
      const boxes = Array.from(area.querySelectorAll('input'), node => node.getBoundingClientRect());
      const [id, name, android, image] = boxes;
      const arrow = area.querySelector('.profile-image-toggle svg')!.getBoundingClientRect();
      const rtl = getComputedStyle(area).direction === 'rtl';
      const hasColumns = getComputedStyle(area).gridTemplateColumns.split(' ').length === 2;
      const drift = (a: DOMRect, b: DOMRect) => Math.max(Math.abs(a.top - b.top), Math.abs(a.bottom - b.bottom));
      return {
        aligned: hasColumns ? Math.max(drift(id, name), drift(android, image), Math.abs(image.left - name.left),
          Math.abs(image.right - name.right)) : Math.max(...boxes.map(box => Math.abs(box.left - id.left) + Math.abs(box.right - id.right))),
        arrowOffset: rtl ? arrow.left - image.left : image.right - arrow.right,
        arrowCenter: Math.abs(arrow.top + arrow.height / 2 - image.top - image.height / 2),
        padding: parseFloat(getComputedStyle(area.querySelector('.profile-image-input input')!).paddingInlineEnd),
        overflow: area.scrollWidth - area.clientWidth, height: area.getBoundingClientRect().height,
      };
    });
    const first = await measure();
    expect(first.aligned).toBeLessThanOrEqual(1);
    expect(first.arrowCenter).toBeLessThanOrEqual(1);
    expect(first.arrowOffset).toBeGreaterThanOrEqual(12);
    expect(first.arrowOffset).toBeLessThanOrEqual(16);
    expect(first.padding).toBeGreaterThanOrEqual(first.arrowOffset + 22);
    expect(first.overflow).toBeLessThanOrEqual(1);
    await toggle.click();
    await expect(list.getByRole('option')).toHaveCount(15);
    const popup = dialog.locator('.profile-image-popup');
    await expect(popup).toBeInViewport({ ratio: 0.99 });
    expect(await measure()).toEqual(first);
    const rect = (await field.boundingBox())!, menu = (await popup.boundingBox())!;
    const body = (await dialog.locator('.profile-editor-body').boundingBox())!;
    expect(menu.y).toBeGreaterThanOrEqual(body.y);
    expect(menu.y + menu.height).toBeLessThanOrEqual(body.y + body.height);
    expect(Math.abs(rect.width - menu.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(rect.x - menu.x)).toBeLessThanOrEqual(1);
    expect(Math.min(Math.abs(menu.y - rect.y - rect.height - 6), Math.abs(rect.y - menu.y - menu.height - 6))).toBeLessThanOrEqual(1);
    expect(await popup.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('profile-image-list.png'), animations: 'disabled' });
    await field.press('ArrowUp');
    await expect(list.getByRole('option').last()).toBeInViewport();
    await field.press('Enter');
    await expect(field).toHaveValue(repository + '@' + digest('9'));
    expect(await measure()).toEqual(first);
    await page.screenshot({ path: testInfo.outputPath('profile-image-chosen.png'), animations: 'disabled' });
  });
}

test.describe('touch input', { tag: '@narrow' }, () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 660 } });

  test('a tap picks the touched image when the menu opens above the field', async ({ page }) => {
    await page.route(endpoint, route => route.fulfill({ json: inventory }));
    const { dialog, field, list, toggle } = await openProfile(page);
    await toggle.tap();
    await expect(list.getByRole('option')).toHaveCount(3);
    const menu = (await dialog.locator('.profile-image-popup').boundingBox())!;
    expect(menu.y + menu.height).toBeLessThan((await field.boundingBox())!.y);
    await list.getByRole('option').first().tap();
    await expect(list).toBeHidden();
    await expect(field).toHaveValue(current);
  });
});

test('keyboard sequences never save a search or replace a manual address without a selection', async ({ page }) => {
  const writes = await captureWrites(page);
  await page.route(endpoint, route => route.fulfill({ json: inventory }));
  const { field, list, toggle } = await openProfile(page, true);
  await field.click();
  await expect(list.getByRole('option')).toHaveCount(3);
  const refs = [current, repository + '@' + digest('b'), repository + '@' + digest('c')];
  let seed = 49013;
  for (let step = 0; step < 12; step++) {
    seed = seed * 16807 % 2147483647;
    const manual = custom + '-' + step;
    await field.fill(manual);
    await field.press(step % 2 ? 'Escape' : 'Enter');
    await expect(field).toHaveValue(manual);
    await expect(list).toBeHidden();
    await toggle.click();
    let index = -1;
    for (let move = 0; move < 1 + seed % 5; move++) {
      const down = Boolean(seed & (1 << move));
      await field.press(down ? 'ArrowDown' : 'ArrowUp');
      index = down ? (index + 1) % refs.length : index <= 0 ? refs.length - 1 : index - 1;
      await expect(field).toHaveAttribute('aria-activedescendant', new RegExp('-images-' + index + '$'));
      await expect(field).toHaveValue(manual);
    }
    const pick = step % 3 !== 0;
    await field.press(pick ? 'Enter' : 'Escape');
    await expect(field).toHaveValue(pick ? refs[index] : manual);
    await expect(list).toBeHidden();
    expect(writes).toEqual([]);
  }
});
