import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { selectDeviceView } from './device-workspace';

const sessionId = 'cbd55091-aaaa-bbbb-cccc-000000000001';
const preset = { id: 'ad71b749-2412-47db-b4aa-2107f5a37bd3', name: 'Lab', protocol: 'socks5' };
const endpoint = { host: '8.8.8.8', port: 3128 };
const auth = { username: 'test-login', password: 'unit-test-only' };
const variants = [
  { width: 1440, theme: 'light', fontScale: 1, lang: 'ru' },
  { width: 1280, theme: 'dark', fontScale: 1.25, lang: 'en' },
  { width: 1366, theme: 'light', fontScale: 1, lang: 'ar' },
  { width: 1920, theme: 'dark', fontScale: 1.25, lang: 'ru' },
];

async function prepare(page: Page, variant: typeof variants[number]) {
  const { theme, fontScale, lang, width } = variant;
  await page.setViewportSize({ width, height: 960 });
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme as 'light' | 'dark' });
  await page.addInitScript(language => localStorage.setItem('rdf.language', language), lang);
  await page.route('**/api/me/preferences*', route => route.fulfill({ json: {
    preferences: { theme, fontScale, fontFamily: 'system', defaultAdbKeyId: null },
  }}));
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  await page.route('**/api/android-proxies', route => route.fulfill({ json: { proxies: [preset] } }));
}

async function fill(group: Locator, protocol = 'socks5') {
  const fields = group.locator('.android-proxy-fields');
  const row = fields.locator('.android-proxy-endpoint');
  await row.locator('select').selectOption(protocol);
  await row.locator('input').first().fill(endpoint.host);
  await row.locator('input').last().fill(String(endpoint.port));
  await fields.getByRole('checkbox').check();
  await fields.locator('input[autocomplete=off]').last().fill(auth.username);
  await fields.locator('input[type=password]').fill(auth.password);
}

async function layout(group: Locator, info: TestInfo, tag: string) {
  await group.scrollIntoViewIfNeeded();
  const geometry = await group.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const rows = Array.from(el.querySelectorAll('.android-proxy-row')).map(row =>
      Array.from(row.querySelectorAll('input,select')).map(field => field.getBoundingClientRect().toJSON()));
    const checks = Array.from(el.querySelectorAll('.android-proxy-check')).map(check => {
      const [input, text] = Array.from(check.children).map(c => c.getBoundingClientRect());
      return Math.abs(input.top + input.bottom - text.top - text.bottom) / 2;
    });
    return { rows, checks, overflow: el.scrollWidth - el.clientWidth, left: rect.left, right: rect.right, width: innerWidth };
  });
  expect(geometry.left).toBeGreaterThanOrEqual(-1);
  expect(geometry.right).toBeLessThanOrEqual(geometry.width + 1);
  expect(geometry.overflow).toBeLessThanOrEqual(1);
  for (const diff of geometry.checks) expect(diff).toBeLessThanOrEqual(1);
  expect(geometry.rows).toHaveLength(2);
  const height = geometry.rows[0][0].height;
  for (const row of geometry.rows) {
    for (const [i, control] of row.entries()) {
      expect(Math.abs(control.height - height)).toBeLessThanOrEqual(1);
      expect(control.width).toBeGreaterThan(70);
      if (!i) continue;
      const previous = row[i - 1];
      if (control.top >= previous.bottom) {
        expect(Math.abs(previous.left - control.left)).toBeLessThanOrEqual(1);
        expect(Math.abs(previous.right - control.right)).toBeLessThanOrEqual(1);
      } else {
        expect(Math.abs(previous.top - control.top)).toBeLessThanOrEqual(1);
        expect(Math.max(previous.left - control.right, control.left - previous.right)).toBeGreaterThanOrEqual(7);
      }
    }
  }
  await group.screenshot({ path: info.outputPath(tag + '.png'), animations: 'disabled' });
  await group.page().screenshot({ path: info.outputPath(tag + '-page.png'), animations: 'disabled' });
}

async function launchDialog(page: Page, variant: typeof variants[number], defaultNetwork?: 'offline' | { presetId: string }, restricted = false) {
  await prepare(page, variant);
  const busy = variant.theme === 'dark';
  const requests: Record<string, unknown>[] = [];
  const profile = { id: 'test-37', name: 'Android 17', image: 'registry/rdf-emulator@sha256:' + 'b'.repeat(64),
    deviceType: 'mobile', cpu: 4, memoryMb: 4096, diskGb: 8, enabled: true, emulatorParams: '', abi: 'x86_64', defaultNetwork };
  const profiles = restricted ? [
    { ...profile, launchOverridesAllowed: true },
    { ...profile, id: 'locked', name: 'Locked', launchOverridesAllowed: false, defaultNetwork: 'offline' },
    { ...profile, id: 'direct', name: 'Direct', launchOverridesAllowed: false, defaultNetwork: 'direct' },
  ] : [profile];
  if (restricted) await page.route('**/api/me', route => route.fulfill({ json: {
    user: { id: 'u1', username: 'qa', role: 'user', permissions: ['sessions.view', 'sessions.create', 'sessions.launchOptions'] },
  } }));
  await page.route('**/api/profiles', route => route.fulfill({ json: { profiles } }));
  await page.route('**/api/hosts', async route => {
    const data = await (await route.fetch()).json();
    for (const host of data.hosts) {
      host.usedSlots = busy ? host.slots : 0;
      host.lastSeenAt = new Date().toISOString();
      host.metrics = { ...host.metrics, androidProxyOnly: true, androidSnapshots: true };
    }
    await route.fulfill({ json: data });
  });
  for (const path of ['sessions', 'queue']) await page.route('**/api/' + path, route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: path === 'queue' ? { entries: [] } : { sessions: [] } });
    expect(path).toBe(busy ? 'queue' : 'sessions');
    requests.push(route.request().postDataJSON().launchOptions);
    return route.fulfill({ status: 409, json: { error: { code: 'android_proxy_unavailable', message: 'Test' } } });
  });
  await page.goto('/#/overview');
  await page.locator('button').filter({ hasText: variant.lang === 'en' ? 'New session' : variant.lang === 'ar' ? /جلسة جديدة/ : 'Новая сессия' }).first().click();
  const modal = page.locator('.create-session-modal');
  if (restricted) await modal.locator('.profile-picker select').selectOption('test-37');
  await modal.locator('#create-settings-toggle').click();
  const group = modal.locator('.android-proxy-launch');
  await group.locator('summary').click();
  return { modal, group, requests };
}

for (const [variant, network] of [[variants[0], 'offline'], [variants[1], { presetId: preset.id }]] as const) {
  test('profile network can be overridden for a single launch · ' + variant.theme, async ({ page }) => {
    const { modal, group, requests } = await launchDialog(page, variant, network);
    const checkbox = group.getByRole('checkbox').first();
    await expect(checkbox).toBeChecked();
    await expect(group.locator('.android-proxy-fields > label select')).toHaveValue(network === 'offline' ? network : network.presetId);
    const submit = modal.locator('.modal-actions button[type=submit]');
    await submit.click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0]).toMatchObject({ proxyOnly: true, ...(network !== 'offline' && { proxy: network }) });
    if (network === 'offline') expect(requests[0]).not.toHaveProperty('proxy');
    await checkbox.uncheck();
    await submit.click();
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1]).toMatchObject({ proxyOnly: false });
    expect(requests[1]).not.toHaveProperty('proxy');
  });
}

test('a restricted profile never sends a stale proxy or silently allows direct access', async ({ page }) => {
  const { modal, group, requests } = await launchDialog(page, variants[0], undefined, true);
  const select = modal.locator('.profile-picker select');
  const submit = modal.locator('.modal-actions button[type=submit]');
  const confirm = modal.locator('.create-launch-blocker button');
  for (const id of ['locked', 'direct']) {
    await select.selectOption('test-37');
    if (!await group.locator('summary').evaluate(el => el.parentElement?.hasAttribute('open'))) {
      await group.locator('summary').click();
    }
    await group.getByRole('checkbox').first().check();
    await group.locator('.android-proxy-fields > label select').selectOption('manual');
    await fill(group);
    await select.selectOption(id);
    await expect(submit).toBeDisabled();
    await expect(group.locator('input[type=password]')).toHaveCount(0);
    await expect(confirm).toHaveText(id === 'locked' ? 'Без интернета' : 'Прямой доступ');
    await confirm.click();
    await submit.click();
    await expect.poll(() => requests.length).toBe(id === 'locked' ? 1 : 2);
    expect(requests.at(-1)).not.toHaveProperty('proxy');
    expect(Boolean(requests.at(-1)?.proxyOnly)).toBe(id === 'locked');
  }
  expect(JSON.stringify(requests)).not.toContain(auth.password);
});

test('profile editor stores a route or preset id without copying credentials', async ({ page }, info) => {
  await prepare(page, variants[0]);
  const changes: Record<string, unknown>[] = [];
  await page.route('**/api/admin/profiles/*', route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    changes.push(route.request().postDataJSON());
    return route.fulfill({ json: { profile: changes.at(-1) } });
  });
  await page.goto('/#/admin/profiles');
  for (const value of ['offline', preset.id, 'direct']) {
    await page.locator('.admin-profile-row .card-primary-action').first().click();
    const dialog = page.locator('.profile-modal');
    const network = dialog.locator('select[aria-describedby=profile-network-help]');
    await network.selectOption(value);
    await expect(network).toHaveValue(value);
    if (value === preset.id) {
      await network.evaluate(field => field.scrollIntoView({ block: 'center' }));
      await page.screenshot({ path: info.outputPath('profile-network.png') });
    }
    await dialog.locator('button[type="submit"]').click();
    await expect(dialog).toHaveCount(0);
    expect(changes.at(-1)?.defaultNetwork).toEqual(value === preset.id ? { presetId: preset.id } : value);
  }
  expect(JSON.stringify(changes)).not.toContain(auth.password);
});

for (const variant of variants.filter(v => v.lang === 'ru')) {
  test('Network reflects the effective preset, manual change and loss of confirmation · ' + variant.theme, async ({ page }, info) => {
    await prepare(page, variant);
    const path = '**/api/sessions/' + sessionId;
    let active: Record<string, unknown> = {
      configured: true, protocol: 'socks5', selection: { presetId: preset.id, name: 'Исходный маршрут' },
    };
    let failed = false;
    const methods: string[] = [];
    await page.route(path, async route => {
      const data = await (await route.fetch()).json();
      data.session.launchOptions = { proxyOnly: true, emulatorParams: '-netspeed hsdpa -netdelay umts' };
      data.session.networkEnabled = true;
      return route.fulfill({ json: data });
    });
    await page.route(path + '/env', route => route.fulfill({ json: {
      env: { networkConditions: { speed: 'hsdpa', delay: 'umts' }, proxy: null, battery: null },
    } }));
    await page.route(path + '/proxy*', route => {
      methods.push(route.request().method());
      if (failed) return route.fulfill({ status: 503, json: { error: { code: 'android_proxy_unconfirmed' } } });
      if (route.request().method() === 'PUT') {
        active = { configured: true, protocol: 'http', selection: { ...endpoint, hasCredentials: true } };
      }
      return route.fulfill({ json: active });
    });
    await page.goto('/#/session/' + sessionId);
    await selectDeviceView(page, 'tools');
    await page.getByRole('tab', { name: 'Среда', exact: true }).click();
    const card = page.locator('.env-card').filter({ has: page.locator('summary strong').filter({ hasText: /^Сеть$/ }) });
    const badges = card.locator('summary .env-card-badge');
    await expect(card).not.toHaveAttribute('open', '');
    await expect(badges).toHaveText(['Настроен прокси SOCKS5', '3G']);
    await expect(card.locator('summary')).not.toContainText('Исходный маршрут');
    const reads = methods.length;
    await card.locator('summary').click();
    const state = card.locator('.env-proxy-state');
    const edit = state.locator('button[aria-haspopup=dialog]');
    await expect(card.getByRole('combobox', { name: 'Профиль сети' })).toHaveValue('3g');
    await expect(state).toContainText('Исходный маршрут · SOCKS5');
    expect(methods.length).toBe(reads);
    await card.scrollIntoViewIfNeeded();
    const [field, button] = await card.locator('.env-select-row').first().locator('select,button').evaluateAll(nodes =>
      nodes.map(node => node.getBoundingClientRect().toJSON()));
    expect(Math.abs(field.height - button.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(field.top - button.top)).toBeLessThanOrEqual(1);
    await expect.poll(() => state.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await card.screenshot({ path: info.outputPath('network-' + variant.theme + '.png') });
    await edit.click();
    const modal = page.locator('.android-proxy-dialog');
    const source = modal.locator('.android-proxy-fields > label select');
    await expect(source).toHaveValue(preset.id);
    await expect(source.locator('option:checked')).toHaveText('Исходный маршрут · SOCKS5');
    await source.selectOption('manual');
    await fill(modal, 'http');
    await modal.locator('button[type=submit]').click();
    await expect(modal.locator('.android-proxy-status')).toContainText(endpoint.host);
    await page.keyboard.press('Escape');
    await expect(state).toContainText(endpoint.host + ':' + endpoint.port + ' · HTTP');
    await expect(badges).toHaveText(['Настроен прокси HTTP', '3G']);
    await expect(card.locator('summary')).not.toContainText(endpoint.host);
    await expect(state).toContainText('Прокси требует авторизации');
    await edit.click();
    await expect(source).toHaveValue('manual');
    await expect(modal.locator('.android-proxy-endpoint input').first()).toHaveValue(endpoint.host);
    await expect(modal.locator('.android-proxy-endpoint input').last()).toHaveValue(String(endpoint.port));
    await expect(modal.getByRole('checkbox')).toBeChecked();
    await expect(modal.locator('input[type=password]')).toHaveValue('');
    await layout(modal, info, 'restored-' + variant.theme);
    failed = true;
    await page.keyboard.press('Escape');
    await expect(state).toContainText('Состояние прокси неизвестно');
    await expect(badges).toHaveText(['Состояние прокси неизвестно', '3G']);
    await expect(state).not.toContainText(endpoint.host);
    await card.locator('summary').click();
    failed = false;
    active = { configured: true, protocol: 'socks5', selection: { presetId: preset.id, name: 'Другой маршрут' } };
    await card.locator('summary').click();
    await expect(badges).toHaveText(['Настроен прокси SOCKS5', '3G']);
    await expect(state).toContainText('Другой маршрут · SOCKS5');
    expect(methods.filter(m => m !== 'GET')).toEqual(['PUT']);
  });
}

for (const variant of [variants[0]!, variants[3]!]) {
  test('Network heading separates proxy and speed in split view · ' + variant.theme, async ({ page }, info) => {
    await prepare(page, variant);
    const path = '**/api/sessions/' + sessionId;
    await page.route(path, async route => {
      const data = await (await route.fetch()).json();
      Object.assign(data.session, { launchOptions: { proxyOnly: true }, networkEnabled: true, proxyStatusKnown: true });
      await route.fulfill({ json: data });
    });
    await page.route(path + '/env', route => route.fulfill({ json: {
      env: { networkConditions: { profile: 'full' }, proxy: null, battery: null },
    } }));
    await page.route(path + '/proxy*', route => route.fulfill({ json: {
      configured: true, protocol: 'socks5', selection: { ...endpoint, hasCredentials: false },
    } }));
    await page.goto('/#/session/' + sessionId);
    await page.locator('[data-workspace-choice=split]').click();
    await page.getByRole('tab', { name: 'Среда', exact: true }).click();
    const summary = page.locator('.env-card > summary').filter({ hasText: 'Сеть' });
    await expect(summary.locator('.env-card-badge')).toHaveText(['Настроен прокси SOCKS5', 'Без ограничений']);
    await page.evaluate(() => document.fonts.ready);
    for (const stage of ['collapsed', 'expanded']) {
      if (stage === 'expanded') await summary.click();
      await summary.scrollIntoViewIfNeeded();
      const layout = await summary.evaluate(el => {
        const [title, proxy, speed] = Array.from(el.querySelectorAll('strong, .env-card-badge'), n => n.getBoundingClientRect());
        const center = (r: DOMRect) => r.y + r.height / 2;
        return { overflow: el.scrollWidth - el.clientWidth, title: Math.abs(center(title!) - center(proxy!)),
          delta: Math.abs(center(proxy!) - center(speed!)), gap: speed!.left - proxy!.right, wrap: speed!.top - proxy!.bottom };
      });
      expect(layout.overflow).toBeLessThanOrEqual(1);
      expect(layout.title).toBeLessThanOrEqual(1);
      if (layout.delta <= 1) expect(layout.gap).toBeGreaterThanOrEqual(7);
      else expect(layout.wrap).toBeGreaterThanOrEqual(3);
      await summary.screenshot({ path: info.outputPath('heading-' + stage + '.png') });
    }
  });
}

for (const variant of variants) {
  const name = variant.theme + ' ' + variant.width + ' ' + variant.lang;
  test('edit protected route, switch protocol, remove auth and clear · ' + name, async ({ page }, info) => {
    await prepare(page, variant);
    const writes: unknown[] = [];
    let status: { configured: boolean; protocol?: string; selection?: object } = { configured: false };
    await page.route('**/api/sessions/' + sessionId, async route => {
      const data = await (await route.fetch()).json();
      data.session.launchOptions = { proxyOnly: true };
      data.session.networkEnabled = status.configured;
      await route.fulfill({ json: data });
    });
    await page.route('**/api/sessions/' + sessionId + '/proxy*', route => {
      const req = route.request();
      if (req.method() !== 'DELETE') expect(new URL(req.url()).searchParams.get('details')).toBe('1');
      if (req.method() === 'PUT') {
        const { proxy } = req.postDataJSON();
        writes.push(proxy);
        status = { configured: true, protocol: proxy.protocol ?? preset.protocol, selection: proxy.presetId
          ? { presetId: preset.id, name: preset.name } : { host: proxy.host, port: proxy.port, hasCredentials: !!proxy.username } };
      } else if (req.method() === 'DELETE') {
        writes.push(null); status = { configured: false };
      }
      return route.fulfill({ json: status });
    });
    await page.goto('/#/session/' + sessionId);
    await expect(page.locator('html')).toHaveAttribute('data-effective-theme', variant.theme);
    if (variant.lang === 'ar') await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await page.locator('.device-control[aria-haspopup=dialog]').last().click();
    const modal = page.locator('.android-proxy-dialog');
    const submit = modal.locator('button[type=submit]');
    const clear = modal.locator('footer button[type=button]');
    await expect(clear).toBeDisabled();
    await expect(submit).toBeDisabled();
    const source = modal.locator('.android-proxy-fields > label select');
    await expect(source).toHaveValue('offline');
    await source.selectOption('manual');
    await fill(modal);
    const offline = await modal.locator('.android-proxy-status').innerText();
    await layout(modal, info, 'session');
    await submit.click();
    await expect(modal.locator('.android-proxy-status')).toContainText('SOCKS5');
    await expect(modal.locator('.android-proxy-endpoint select')).toHaveValue('socks5');
    await expect(modal.locator('.android-proxy-endpoint input').first()).toHaveValue(endpoint.host);
    await expect(modal.getByRole('checkbox')).toBeChecked();
    await expect(modal.locator('input[type=password]')).toHaveValue('');
    await expect(modal.locator('input[autocomplete=off]').last()).toHaveValue('');
    await expect(submit).toBeDisabled();
    await fill(modal, 'http');
    await modal.getByRole('checkbox').uncheck();
    await expect(modal.locator('input[type=password]')).toHaveCount(0);
    await submit.click();
    await expect(modal.locator('.android-proxy-status')).toContainText('HTTP');
    await modal.locator('.android-proxy-fields > label select').selectOption(preset.id);
    await expect(modal.locator('.android-proxy-endpoint')).toHaveCount(0);
    await submit.click();
    await expect(modal.locator('.android-proxy-status')).toContainText('SOCKS5');
    await expect(source).toHaveValue(preset.id);
    await clear.click();
    // The button is also disabled during DELETE, when Escape must not close the dialog.
    await expect(modal.locator('form')).toHaveAttribute('aria-busy', 'false');
    await expect(modal.locator('.android-proxy-status')).toHaveText(offline);
    await expect(source).toHaveValue('offline');
    await expect(clear).toBeDisabled();
    expect(writes).toEqual([{ protocol: 'socks5', ...endpoint, ...auth }, { protocol: 'http', ...endpoint }, { presetId: preset.id }, null]);
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(auth.password);
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    if (variant.width === 1440) {
      await selectDeviceView(page, 'tools');
      await expect(page.getByRole('tab', { name: 'Трафик' })).toHaveCount(0);
      await page.getByRole('tab', { name: 'Среда', exact: true }).click();
      const summary = page.locator('.env-card').filter({ has: page.locator('summary strong').filter({ hasText: /^Сеть$/ }) }).locator('summary');
      await expect(summary).toContainText('Без интернета');
      await expect(summary).not.toContainText(/SOCKS5|Без ограничений/);
      await summary.click();
      await expect(page.locator('.env-proxy-fields')).toHaveCount(0);
      await expect(page.locator('.env-proxy-state')).toContainText('Без интернета');
      await page.locator('.env-proxy button[aria-haspopup=dialog]').click();
      await expect(modal).toBeVisible();
    }
  });

  test('protected launch carries only the chosen fields · ' + name, async ({ page }, info) => {
    const { modal, group, requests } = await launchDialog(page, variant);
    const isolated = group.getByRole('checkbox').first();
    await isolated.check();
    const quickBoot = modal.locator('input[name=quickBoot]');
    await expect(quickBoot).toBeDisabled();
    await isolated.uncheck();
    await expect(quickBoot).toBeEnabled();
    await isolated.check();
    const source = group.locator('.android-proxy-fields > label select');
    await expect(source).toHaveValue('offline');
    await source.selectOption('manual');
    await fill(group, 'http');
    await layout(group, info, 'launch');
    const submit = modal.locator('.modal-actions button[type=submit]');
    await submit.click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0]).toMatchObject({ proxyOnly: true, proxy: { protocol: 'http', ...endpoint, ...auth } });
    await source.selectOption(preset.id);
    await submit.click();
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1]).toMatchObject({ proxyOnly: true, proxy: { presetId: preset.id } });
    await source.selectOption('offline');
    await submit.click();
    await expect.poll(() => requests.length).toBe(3);
    expect(requests[2]).toMatchObject({ proxyOnly: true });
    expect(requests[2]).not.toHaveProperty('proxy');
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(auth.password);
  });
}

for (const variant of variants) {
  test(`administrators can edit proxy endpoints safely at ${variant.width} ${variant.lang}`, async ({ page }, info) => {
    await prepare(page, variant);
    let item = { ...preset, ...endpoint, hasCredentials: true, revision: 'a'.repeat(64) };
    const writes: unknown[] = [];
    await page.route('**/api/admin/android-proxies**', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { proxies: [item] } });
      expect(route.request().method()).toBe('PUT');
      expect(route.request().url()).toMatch(new RegExp(preset.id + '$'));
      const data = route.request().postDataJSON();
      writes.push(data);
      if (writes.length === 3) return route.fulfill({ status: 409, json: { error: 'android_proxy_stale', message: 'Conflict' } });
      item = { ...item, name: data.name, protocol: data.proxy.protocol, host: data.proxy.host, port: data.proxy.port,
        revision: String(writes.length).repeat(64), hasCredentials: data.credentials !== 'clear' };
      return route.fulfill({ json: { proxy: item } });
    });
    await page.goto('/#/admin/settings');
    const sections = page.locator('details.server-settings');
    await expect(sections).toHaveCount(2);
    const first = sections.first(), second = sections.last();
    const name = second.locator('form input').first();
    await name.fill('Draft');
    await first.locator('summary').press('Enter');
    await expect(first.locator('form')).toBeHidden();
    await expect(name).toBeVisible();
    await second.locator('summary').press('Space');
    await expect(name).toBeHidden();
    await page.screenshot({ path: info.outputPath('collapsed.png') });
    await second.locator('summary').click();
    await expect(name).toHaveValue('Draft');
    const row = second.locator('li');
    await expect(row.locator('code')).toHaveText('8.8.8.8:3128');
    const edit = row.locator('button').first();
    await expect(edit).toBeEnabled();
    await second.screenshot({ path: info.outputPath('presets.png') });
    const dimensions = await row.locator('button').evaluateAll(elements => elements.map(el => {
      const r = el.getBoundingClientRect(), i = el.querySelector('svg')!.getBoundingClientRect();
      return [r.y, r.height, r.width, Math.abs(r.top + r.bottom - i.top - i.bottom) / 2, Math.abs(r.left + r.right - i.left - i.right) / 2];
    }));
    expect(dimensions[0].slice(0, 3)).toEqual(dimensions[1].slice(0, 3));
    expect(Math.max(...dimensions.flatMap(d => d.slice(3)))).toBeLessThanOrEqual(1);
    await edit.click();
    const dialog = page.locator('dialog.proxy-preset-editor');
    const save = dialog.locator('button[type=submit]');
    const authFields = dialog.locator('.android-proxy-row').last().locator('input');
    await expect(authFields.first()).toHaveValue('');
    await expect(authFields.last()).toHaveValue('');
    await expect(save).toBeDisabled();
    await layout(dialog, info, 'edit');
    await dialog.locator('input').first().fill('Lab 2');
    await save.click();
    await expect(row).toContainText('Lab 2');
    expect(writes[0]).toEqual({ name: 'Lab 2', proxy: { protocol: preset.protocol, ...endpoint }, credentials: 'keep', revision: 'a'.repeat(64) });
    await edit.click();
    await dialog.locator('select').selectOption('http');
    await dialog.locator('.android-proxy-endpoint input').first().fill('1.1.1.1');
    await expect(save).toBeDisabled();
    await authFields.first().fill(auth.username);
    await expect(save).toBeDisabled();
    await authFields.last().fill(auth.password);
    await expect(save).toBeEnabled();
    await dialog.locator('input[type=checkbox]').uncheck();
    await save.click();
    expect(writes[1]).toEqual({ name: 'Lab 2', proxy: { protocol: 'http', host: '1.1.1.1', port: 3128 },
      credentials: 'clear', revision: '1'.repeat(64) });
    await expect(row.locator('code')).toHaveText('1.1.1.1:3128');
    await edit.click();
    await dialog.locator('input[type=checkbox]').check();
    await authFields.first().fill(auth.username);
    await authFields.last().fill(auth.password);
    await save.click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    expect(writes[2]).toMatchObject({ credentials: 'replace', proxy: auth });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(name).toHaveValue('Draft');
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(auth.password);
  });
}

test('admin can add and remove a preset without disclosing its password', async ({ page }, info) => {
  await prepare(page, variants[0]);
  const writes: unknown[] = [];
  let proxies: typeof preset[] = [];
  await page.route('**/api/android-proxies', route => route.fulfill({ json: { proxies } }));
  await page.route('**/api/admin/android-proxies**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      proxies: proxies.map(item => ({ ...item, ...endpoint, hasCredentials: true, revision: 'a'.repeat(64) })),
    } });
    if (route.request().method() === 'POST') {
      writes.push(route.request().postDataJSON());
      proxies = [preset];
      return route.fulfill({ status: 201, json: { proxy: preset } });
    }
    expect(route.request().headers()['if-match']).toBe('"' + 'a'.repeat(64) + '"');
    writes.push(route.request().method());
    proxies = [];
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/#/admin/settings');
  const panel = page.locator('.android-proxy-settings');
  await panel.getByLabel('Название', { exact: true }).fill(preset.name);
  await fill(panel);
  await layout(panel, info, 'admin');
  await panel.getByRole('button', { name: 'Добавить прокси' }).click();
  await expect(panel.locator('li')).toHaveCount(1);
  await expect(panel.locator('input[type=password]')).toHaveCount(0);
  await panel.getByRole('button', { name: /Удалить прокси/ }).click();
  await panel.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(panel.locator('li')).toHaveCount(0);
  expect(writes).toEqual([{ name: preset.name, proxy: { protocol: 'socks5', ...endpoint, ...auth } }, 'DELETE']);
});
