import { expect, test } from '@playwright/test';
import { fixture, id, permissions } from './browser-session-fixture';

for (const denied of ['sessions.control', 'sessions.files', 'sessions.console', 'all']) test(`owner can end a rental without ${denied} and without WebDriver disclosure`, async ({ page }) => {
  const granted = denied === 'all' ? ['sessions.view', 'sessions.stop'] : permissions.filter(permission => permission !== denied);
  const h = await fixture(page, { permissions: granted }); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-video canvas')).toBeVisible();
  await expect(page.locator('.browser-endpoint, .browser-connection')).toHaveCount(0);
  await expect(page.locator('.browser-session')).not.toContainText(`/api/sessions/${id}/webdriver`);
  await page.locator('.session-heading').getByRole('button', { name: 'End session', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'End session', exact: true }).click();
  await expect.poll(() => h.state.released).toBe(true); expect(h.commands).toEqual([]); expect(h.android).toEqual([]);
});

for (const options of [
  { owner: 'different-owner' }, { access: 'view' }, { access: 'control' },
  { owner: 'different-owner', access: 'control', permissions: [...permissions, 'sessions.manageAll'] },
  { permissions: permissions.filter(permission => permission !== 'sessions.stop') },
]) test(`release remains restricted ${JSON.stringify(options)}`, async ({ page }) => {
  const h = await fixture(page, options); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toBeVisible();
  await expect(page.locator('.session-heading').getByRole('button', { name: 'End session', exact: true })).toHaveCount(0);
  expect(h.state.released).toBe(false); expect(h.commands).toEqual([]);
});

test('manageAll can end a non-shared rental without WebDriver permissions', async ({ page }) => {
  const h = await fixture(page, { owner: 'different-owner', permissions: ['sessions.view', 'sessions.stop', 'sessions.manageAll'] });
  await page.goto(`/#/session/${id}`); await expect(page.locator('.browser-endpoint')).toHaveCount(0);
  await page.locator('.session-heading').getByRole('button', { name: 'End session', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'End session', exact: true }).click();
  await expect.poll(() => h.state.released).toBe(true); expect(h.commands).toEqual([]);
});

test('key buttons use local Tab navigation and the focused desktop forwards Enter and Tab', async ({ page }) => {
  const h = await fixture(page, { mode: 'manual' }); await page.goto(`/#/session/${id}`);
  const enter = page.getByRole('button', { name: 'Enter', exact: true }); await expect(enter).toBeDisabled();
  await page.getByRole('button', { name: 'Connect', exact: true }).click(); await expect(enter).toBeEnabled();
  const keys = () => h.inputs.filter(input => input.kind === 'key');
  await enter.focus(); await page.keyboard.press('Tab'); await expect(page.getByRole('button', { name: 'Tab', exact: true })).toBeFocused();
  expect(keys()).toHaveLength(0);
  await page.keyboard.press('Shift+Tab'); await expect(enter).toBeFocused(); expect(keys()).toHaveLength(0);
  for (const [label, value] of [['Enter', 'Enter'], ['Tab', 'Tab'], ['Backspace', 'Backspace'], ['Esc', 'Escape']]) {
    const before = keys().length;
    await expect(page.getByRole('button', { name: label, exact: true })).toBeEnabled();
    await page.getByRole('button', { name: label, exact: true }).focus(); await page.keyboard.press('Enter');
    await expect.poll(() => keys().length).toBe(before + 1);
    expect(keys().at(-1)).toEqual({ driverId: 'current-manual', kind: 'key', key: value });
  }
  const pointerCount = () => h.inputs.filter(input => input.kind === 'click').length;
  await expect(page.locator('.browser-video')).toBeEnabled();
  await page.locator('.browser-video').focus(); await page.keyboard.press('Enter');
  expect(pointerCount()).toBe(0); await expect.poll(() => keys().map(input => input.key)).toEqual(['Enter', 'Tab', 'Backspace', 'Escape', 'Enter']);
  await page.keyboard.press('Tab'); await expect.poll(() => keys().at(-1)?.key).toBe('Tab');
  await expect(page.locator('.browser-video')).toBeFocused();
});
