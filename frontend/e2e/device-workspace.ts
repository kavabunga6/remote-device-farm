import type { Page } from '@playwright/test';

export async function selectDeviceView(page: Page, mode: 'screen' | 'tools') {
  await page.locator('.workspace-quick-views').click();
  await page.locator('[data-workspace-choice=' + mode + ']').click();
}

export async function openDeviceActions(page: Page) {
  if (!await page.locator('.session-options + .session-menu').isVisible()) await page.locator('.session-options').click();
}
