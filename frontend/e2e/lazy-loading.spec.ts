import { expect, test, type Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('rdf.language', 'en'));
});

async function holdModule(page: Page, name: string) {
  let release!: () => void, requested!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { requested = resolve; });
  await page.route(`**/src/${name}.tsx*`, async route => {
    requested();
    await gate;
    await route.continue();
  });
  return { release, started };
}

async function addRentableDevice(page: Page) {
  await page.route('**/api/hosts', async route => {
    const body = await (await route.fetch()).json();
    body.hosts = body.hosts.map((host: object) => ({
      ...host, status: 'online', disabled: false, lastSeenAt: new Date().toISOString(),
      providers: [{ kind: 'emulator', platform: 'android', status: 'ready' }, { kind: 'browser', platform: 'web', status: 'ready' }],
      devices: [{ kind: 'browser', platform: 'web', id: 'lazy-browser', state: 'free', model: 'Chromium' }, { kind: 'usb-android', platform: 'android', id: 'lazy-loading-phone', model: 'Test phone', state: 'free', reason: null }],
    }));
    await route.fulfill({ json: body });
  });
}

test('a delayed page keeps navigation available and mounts after its module arrives', async ({ page }) => {
  const pending = await holdModule(page, 'TokenManager');
  try {
    await page.goto('/#/tokens');
    await pending.started;
    await expect(page.locator('main .loading-box[role="status"]')).toBeVisible();
    await expect(page.locator('.sidebar')).toBeVisible();
    pending.release();
    await expect(page.locator('.token-section').first()).toBeVisible();
    await expect(page.locator('main .loading-box[role="status"]')).toHaveCount(0);
  } finally { pending.release(); }
});

for (const feature of [
  { name: 'Dashboard', route: '/#/overview' },
  { name: 'SessionView', route: '/#/session/cbd55091-aaaa-bbbb-cccc-000000000001' },
  { name: 'TokenManager', route: '/#/tokens' },
]) {
  test(`a rejected ${feature.name} import preserves the shell and navigation clears the page error`, async ({ page }) => {
    await page.route(`**/src/${feature.name}.tsx*`, route => route.abort('failed'));
    await page.goto(feature.route);
    const error = page.locator('main').getByRole('alert');
    await expect(error).toContainText('Could not complete the request');
    await expect(error.getByRole('button', { name: 'Reload', exact: true })).toBeVisible();
    await expect(error).not.toContainText(/\.tsx|Failed to fetch|TypeError/);
    await expect(page.locator('.sidebar')).toBeVisible();
    // Hash navigation (including Back/Forward) must recover without the sidebar's refresh handler.
    await page.evaluate(() => { window.location.hash = '/account'; });
    await expect(page.locator('.settings-nav')).toBeVisible();
    await expect(page.locator('main').getByRole('alert')).toHaveCount(0);
  });
}

test('page recovery reloads the document instead of retrying a cached rejected lazy promise', async ({ page }) => {
  const resource = '**/src/TokenManager.tsx*';
  await page.route(resource, route => route.abort('failed'));
  await page.goto('/#/tokens');
  const reload = page.locator('main').getByRole('button', { name: 'Reload', exact: true });
  await expect(reload).toBeVisible();
  await page.unroute(resource);
  await reload.click();
  await expect(page.locator('.token-section').first()).toBeVisible();
  expect(await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type)).toBe('reload');
});

test('inventory refresh does not remount the active page boundary', async ({ page }) => {
  await page.goto('/#/tokens');
  const section = page.locator('.token-section').first();
  await section.locator('.token-heading-actions button').click();
  const name = section.locator('input').first();
  await name.fill('Keep this unsaved draft');
  await page.route('**/api/navigation-counts', route => route.fulfill({ json: { counts: { sessions: 123 } } }));
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refreshed;
  await expect(page.locator('.sidebar a[href="#/overview"][data-counted] small')).toHaveText('123');
  await expect(name).toHaveValue('Keep this unsaved draft');
});

test('a rejected login import has a safe reload action', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: { user: null } }));
  await page.route('**/src/Login.tsx*', route => route.fulfill({
    contentType: 'application/javascript', body: "throw new Error('private login module details');",
  }));
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Could not complete the request');
  await expect(page.getByRole('button', { name: 'Reload', exact: true })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('private login module details');
});

for (const feature of [
  { name: 'CreateSessionModal', trigger: 'Android', title: 'New session' },
  { name: 'ResourceRequestModal', trigger: 'Browser', title: 'Browser' },
]) {
  for (const cancel of ['Escape', 'button', 'backdrop']) {
    test(`pending ${feature.name} traps focus, cancels by ${cancel}, and ignores late completion`, async ({ page }) => {
      await addRentableDevice(page);
      const pending = await holdModule(page, feature.name);
      try {
        await page.goto('/');
        const trigger = page.getByRole('button', { name: feature.trigger, exact: true });
        await trigger.click();
        await pending.started;
        const dialog = page.getByRole('dialog', { name: feature.title, exact: true });
        const close = dialog.getByRole('button', { name: 'Cancel', exact: true });
        await expect(dialog.getByRole('status')).toBeVisible();
        await expect(dialog).toHaveAttribute('aria-modal', 'true');
        await expect(close).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(close).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(close).toBeFocused();
        await expect(page.locator('.overview-sessions')).toBeVisible();
        await expect(page.locator('.sidebar')).toBeVisible();
        if (cancel === 'Escape') await page.keyboard.press('Escape');
        else if (cancel === 'button') await close.click();
        else await page.locator('.modal-backdrop').click({ position: { x: 5, y: 5 } });
        await expect(dialog).toHaveCount(0);
        await expect(trigger).toBeFocused();
        pending.release();
        // Wait for evaluation, not merely the response, before checking the cancelled state.
        await page.evaluate(async name => { await import(`/src/${name}.tsx`); }, feature.name);
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(trigger).toBeFocused();
      } finally { pending.release(); }
    });
  }

  test(`failed ${feature.name} stays cancellable and never exposes module error details`, async ({ page }) => {
    await addRentableDevice(page);
    await page.route(`**/src/${feature.name}.tsx*`, route => route.fulfill({
      contentType: 'application/javascript', body: "throw new Error('private modal module details');",
    }));
    await page.goto('/');
    const trigger = page.getByRole('button', { name: feature.trigger, exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: feature.title, exact: true });
    await expect(dialog.getByRole('alert')).toContainText('Could not complete the request');
    await expect(dialog).not.toContainText('private modal module details');
    const reload = dialog.getByRole('button', { name: 'Reload', exact: true });
    await expect(reload).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(reload).toBeFocused();
    await expect(page.locator('.overview-sessions')).toBeVisible();
    await expect(page.locator('.sidebar')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
}

test('pending Browser parameters show a loading dialog and navigation cancels the original click', async ({ page }) => {
  await addRentableDevice(page);
  const pending = await holdModule(page, 'ResourceRequestModal');
  try {
    await page.goto('/');
    const trigger = page.getByRole('button', { name: 'Browser', exact: true });
    await trigger.click(); await pending.started;
    await expect(trigger).toBeDisabled();
    await expect(page.getByRole('dialog', { name: 'Browser', exact: true })).toBeVisible();
    await expect(page.locator('.loading-dialog')).toBeVisible();
    await page.evaluate(() => { location.hash = '/account'; });
    await expect(page).toHaveURL(/#\/account$/);
    pending.release();
    await page.evaluate(async () => { await import('/src/ResourceRequestModal.tsx'); });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveURL(/#\/account$/);
  } finally { pending.release(); }
});

test('resolving a pending modal removes the loading shell and its focus trap', async ({ page }) => {
  const pending = await holdModule(page, 'CreateSessionModal');
  try {
    await page.goto('/');
    const trigger = page.getByRole('button', { name: 'Android', exact: true });
    await trigger.click();
    await pending.started;
    await expect(page.locator('.loading-dialog')).toBeVisible();
    pending.release();
    const dialog = page.locator('.create-session-modal');
    await expect(dialog).toBeVisible();
    await expect(page.locator('.loading-dialog')).toHaveCount(0);
    await dialog.getByRole('tab').last().click();
    await expect(dialog.getByRole('tab').last()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await page.locator('.side-profile').click();
    await expect(page.locator('.settings-nav')).toBeVisible();
  } finally { pending.release(); }
});
