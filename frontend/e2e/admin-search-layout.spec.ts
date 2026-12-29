import { includeViewport } from './viewport';
import { expect, test } from '@playwright/test';

const groups = [
  ['sessions', '.admin-session-list > .admin-search'],
  ['nodes', '#adm-nodes .admin-filter-bar'],
  ['users', '.admin-filter-bar'],
  ['profiles', '.admin-profiles-toolbar'],
  ['images', '.image-controls'],
  ['journal?tab=application', '.application-log-toolbar'],
] as const;

for (const [theme, language, fontScale] of [
  ['light', 'ru', 1], ['dark', 'de', 1.25], ['dark', 'ar', 1],
] as const) {
  test('admin search stays aligned with filters · ' + language, async ({ page }, info) => {
    await page.addInitScript(lang => localStorage.setItem('rdf.language', lang), language);
    await page.route('**/api/me/preferences', route => route.fulfill({ json: {
      preferences: { theme, fontScale, fontFamily: 'system', defaultAdbKeyId: null },
    } }));
    await page.route('**/api/hosts', async route => {
      const body = await (await route.fetch()).json();
      body.hosts.push({ ...body.hosts[0], id: 'h2', name: 'lab-gpu' });
      await route.fulfill({ json: body });
    });
    await page.route('**/api/admin/image-management/**', route => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path.endsWith('/registry') ? {
        supported: true, repository: 'registry.example.org/android', items: [], maintenance: false,
      } : path.endsWith('/policy') ? { policy: null } : { items: [] } });
    });
    for (const [path, selector] of groups) {
      await page.goto('/#/admin/' + path);
      const group = page.locator(selector);
      const search = group.getByRole('searchbox');
      await expect(search).toHaveAccessibleName(/.+/);
      await search.fill('a');
      await page.evaluate(() => document.fonts.ready);
      for (const width of [1440, 390]) {
        if (!includeViewport(width)) continue;
        await page.setViewportSize({ width, height: 950 });
        await group.scrollIntoViewIfNeeded();
        const metrics = await search.evaluate(node => {
          const field = node.getBoundingClientRect();
          const icon = node.parentElement!.querySelector('svg')!.getBoundingClientRect();
          const rtl = getComputedStyle(node).direction === 'rtl';
          const pad = parseFloat(getComputedStyle(node).paddingInlineStart);
          const inset = rtl ? field.right - icon.right : icon.left - field.left;
          const root = node.closest('.admin-filter-bar,.admin-profiles-toolbar,.image-controls,.application-log-toolbar') ?? node.parentElement!;
          const peers = Array.from(root.querySelectorAll('select,button,.admin-profiles-more-filters>summary'),
            control => control.getBoundingClientRect()).filter(box => box.height && box.bottom > field.top && box.top < field.bottom);
          return {
            overflow: root.scrollWidth - root.clientWidth, left: field.left, right: field.right, inset, gap: pad - inset - icon.width,
            center: Math.abs((icon.top + icon.bottom - field.top - field.bottom) / 2),
            errors: peers.map(box => Math.max(Math.abs(box.top - field.top), Math.abs(box.bottom - field.bottom))),
          };
        });
        expect(metrics.overflow, path).toBeLessThanOrEqual(1);
        expect(metrics.left, path).toBeGreaterThanOrEqual(0);
        expect(metrics.right, path).toBeLessThanOrEqual(width);
        expect(metrics.inset, path).toBeGreaterThanOrEqual(10);
        expect(metrics.center, path).toBeLessThanOrEqual(1);
        expect(metrics.gap, path).toBeGreaterThanOrEqual(6);
        expect(Math.max(0, ...metrics.errors), path + ' · ' + width).toBeLessThanOrEqual(1);
        await group.screenshot({ animations: 'disabled', path: info.outputPath(path.split('?')[0] + '-' + width + '.png') });
      }
      await search.press('Escape');
      await expect(search).toHaveValue('');
    }
  });
}
