import { test, expect } from '@playwright/test';

for (const [width, theme, fontScale] of [[1366, 'light', 1], [1728, 'dark', 1.25]] as const) {
  test(`remove a node only after confirmation at ${width} ${theme}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/api/me/preferences*', route => route.fulfill({ json: {
      preferences: { theme, fontScale, fontFamily: 'system', defaultAdbKeyId: null },
    } }));
    let deletes = 0;
    await page.route('**/api/hosts', async route => {
      const { hosts: [base] } = await (await route.fetch()).json();
      const names = ['Compute node with a long display name', 'Busy node', 'Builder'];
      const hosts = names.map((name, i) => ({ ...base, id: 'node-' + i, name, displayName: name,
        usedSlots: i === 1 ? 1 : 0, imageBuilder: i === 2, status: i === 1 ? 'online' : 'offline' }));
      return route.fulfill({ json: { hosts: deletes >= 2 ? hosts.slice(1) : hosts } });
    });
    await page.route('**/api/admin/hosts/node-0', route => {
      expect(route.request().method()).toBe('DELETE');
      deletes++;
      return deletes === 1 ? route.fulfill({ status: 409, json: { error: 'node_in_use', message: 'Busy' } })
        : route.fulfill({ json: { ok: true } });
    });
    await page.goto('/#/admin/nodes');
    const actions = page.locator('.host-card-action button');
    await expect(actions).toHaveCount(3);
    await page.screenshot({ path: info.outputPath('nodes.png') });
    const dialog = page.getByRole('alertdialog');
    const confirm = dialog.locator('button.danger');
    for (const index of [1, 2, 0]) {
      await actions.nth(index).click();
      await expect(dialog).toContainText('node-' + index);
      if (index) await expect(confirm).toBeDisabled();
      if (index === 2) {
        await dialog.getByRole('checkbox').check();
        await expect(confirm).toBeEnabled();
        await dialog.screenshot({path: info.outputPath('builder.png')});
      }
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }
    expect(deletes).toBe(0);
    await actions.first().click();
    await dialog.screenshot({ path: info.outputPath('confirm.png') });
    await confirm.click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(actions).toHaveCount(3);
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(actions).toHaveCount(2);
    expect(deletes).toBe(2);
  });
}

test('view-only users cannot remove an agent', async ({ page }) => {
  await page.route('**/api/me', async route => {
    const { user } = await (await route.fetch()).json();
    return route.fulfill({ json: { user: { ...user, permissions: ['nodes.view'] } } });
  });
  await page.goto('/#/admin/nodes');
  await expect(page.locator('.node-overview').first()).toBeVisible();
  await expect(page.locator('.host-card-action')).toHaveCount(0);
});
