import { expect, test } from '@playwright/test';

test('overview defers other pages and an interrupted load does not replace the new page', async ({ page }) => {
  const requests = new Set<string>();
  page.on('request', request => requests.add(new URL(request.url()).pathname));
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  await page.route('**/src/ImageManagement.tsx*', async route => {
    await gate;
    await route.continue();
  });
  await page.goto('/#/overview');
  await expect(page.locator('.overview-sessions')).toBeVisible();
  for (const component of ['AdminTools', 'ImageManagement', 'AdminJournal', 'NodeManagement', 'AdminOps',
    'RoleManagement', 'ServerSettings', 'UserSettingsPage', 'TokenManager', 'AdbKeysPage']) {
    expect(requests.has('/src/' + component + '.tsx'), component).toBe(false);
  }
  const loaded = page.waitForEvent('requestfinished', request =>
    new URL(request.url()).pathname === '/src/ImageManagement.tsx');
  try {
    await page.locator('a[href="#/admin/images"]').click();
    await expect(page.locator('#admin-panel-images [role="status"]')).toBeVisible();
    await expect.poll(() => requests.has('/src/ImageManagement.tsx')).toBe(true);
    await page.locator('.side-nav a[href="#/tokens"]').click();
    await expect(page.locator('.token-section').first()).toBeVisible();
  } finally { resume(); }
  await loaded;
  await expect(page.locator('.token-section').first()).toBeVisible();
  await expect(page.locator('.image-management')).toHaveCount(0);
  await page.locator('a[href="#/admin/images"]').click();
  await expect(page.locator('.image-management')).toBeVisible();
  expect(requests.has('/src/AdminJournal.tsx')).toBe(false);
});

test('a failed admin import offers recovery and leaves the other sections usable', async ({ page }) => {
  await page.route('**/src/ImageManagement.tsx*', route => route.abort());
  await page.goto('/#/admin/images');
  await expect(page.locator('#admin-panel-images [role="alert"] button')).toBeVisible();
  await page.locator('a[href="#/admin/roles"]').click();
  await expect(page.locator('.role-management')).toBeVisible();
  await expect(page.locator('main [role="alert"]')).toHaveCount(0);

  await page.unroute('**/src/ImageManagement.tsx*');
  await page.locator('a[href="#/admin/images"]').click();
  // React.lazy caches the rejection until the document reloads.
  await page.locator('#admin-panel-images [role="alert"] button').click();
  await expect(page.locator('.image-management')).toBeVisible();
});
