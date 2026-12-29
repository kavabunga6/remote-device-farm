import { viewportCase } from './viewport';
import { expect, test } from '@playwright/test';
import messages from '../../shared/messages.json' with { type: 'json' };

for (const [width, theme] of [[390, 'dark'], [1366, 'light']] as const) {
  test('Android reports only safe APK errors ' + width + ' ' + theme, viewportCase(width), async ({ page }, info) => {
    const id = '12345678-aaaa-4bbb-8ccc-000000000001';
    await page.setViewportSize({ width, height: 850 });
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: { theme, fontScale: 1.25, fontFamily: 'system' } } }));
    await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
    await page.route('**/api/sessions/' + id, async route => {
      const { session } = await (await route.fetch()).json();
      await route.fulfill({ json: { session: { ...session, id, capabilities: ['files', 'install', 'video'] } } });
    });
    const failures = [
      ['apk_abi_mismatch', 422, 'api.apk_abi_mismatch'],
      ['apk_install_failed', 422, 'api.install_failed'],
      ['upload_storage_full', 507, 'api.upload_storage_full'],
      ['upload_agent_upgrade_required', 409, 'api.upload_agent_upgrade_required'],
    ] as const;
    let index = 0;
    await page.route('**/api/sessions/' + id + '/files', async route => {
      const [code, status] = failures[index++];
      expect(route.request().headers()['x-rdf-file-size']).toBe('4');
      await route.fulfill({ status, json: { error: { code, message: 'adb error in /tmp/private-name.apk' } } });
    });
    await page.goto('/#/session/' + id);
    for (const [, , key] of failures) {
      await page.locator('.viewer-panel input[type=file][multiple]').setInputFiles({
        name: 'Android-demo.apk', mimeType: 'application/vnd.android.package-archive', buffer: Buffer.from('mock'),
      });
      const toast = page.locator('.notification-error').filter({ hasText: messages[key].ru });
      await expect(toast).toBeInViewport({ ratio: 0.99 });
      await expect(toast).toContainText('Android-demo.apk');
      await expect(toast).not.toContainText('private-name');
      expect(await toast.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    }
    await page.screenshot({ path: info.outputPath('android-errors.png') });
  });
}
