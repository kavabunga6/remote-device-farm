import type { Locator } from '@playwright/test';

export async function openLaunchSection(dialog: Locator, section: 'connection' | 'storage') {
  if (!await dialog.locator('.create-settings').evaluate(element => (element as HTMLDetailsElement).open)) await dialog.locator('#create-settings-toggle').click();
  const group = dialog.locator('.create-' + section + '-section');
  if (!await group.evaluate(element => (element as HTMLDetailsElement).open)) await group.locator(':scope > summary').click();
}
