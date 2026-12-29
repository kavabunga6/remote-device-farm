import { includeViewport } from './viewport';
import { test, expect } from '@playwright/test';

const current = 'sha256:' + 'b'.repeat(64), previous = 'sha256:' + 'a'.repeat(64), token = 'c'.repeat(64);
for (const theme of ['light', 'dark'] as const) {
  test('image rollback names exact affected profiles, confirms once and aligns actions · ' + theme, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript(() => localStorage.setItem('rdf.language', 'ru'));
    let submitted = 0;
    const image = { tags: ['stable'], package: 'system-images;android-36.1;google_apis;x86_64', sizeBytes: 2 ** 31, blockers: [], known: true };
    const uses = [{ kind: 'profile', id: 'a', name: 'Android 16 · Google APIs · Планшет', image: 'registry/rdf-emulator:stable@' + current },
      { kind: 'profile', id: 'b', name: 'Android 16 · Google APIs · Телефон', image: 'registry/rdf-emulator:stable@' + current }];
    const rollback = { digest: previous, builtAt: '2026-10-25T10:00:00Z', profiles: ['a','b'], token };
    await page.route('**/api/admin/image-management/registry', route => route.fulfill({ json: {
      supported: true, repository: 'registry/rdf-emulator', maintenance: false, items: [
        { ...image, digest: current, uses: submitted ? [] : uses, rollback: submitted ? undefined : rollback },
        { ...image, digest: previous, tags: [], uses: submitted ? uses : [] },
      ],
    } }));
    await page.route('**/api/admin/image-management/rollback', route => {
      expect(route.request().method()).toBe('POST');
      expect(route.request().postDataJSON()).toEqual({ digest: current, token });
      submitted++;
      return route.fulfill({ json: { updated: ['a','b'], digest: previous } });
    });
    await page.goto('/#/admin/images');
    const trigger = page.getByRole('button', { name: 'Откатить сборку' });
    await trigger.click();
    const confirm = page.getByRole('alertdialog');
    await expect(confirm.getByText(previous)).toBeVisible();
    await expect(confirm.getByText(current)).toBeVisible();
    await expect(confirm.getByText(uses[0].name)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    expect(submitted).toBe(0);
    await trigger.click();
    for (const width of [1440, 960, 390]) {
      if (!includeViewport(width)) continue;
      await page.setViewportSize({ width, height: 850 });
      await page.evaluate(async w => { document.documentElement.style.fontSize = w === 1440 ? '16px' : '20px'; await document.fonts.ready; }, width);
      const geometry = await confirm.evaluate(element => {
        const [cancel, submit] = [...element.querySelectorAll('button')].map(button => button.getBoundingClientRect());
        const rect = element.getBoundingClientRect();
        return [Math.abs(cancel.top - submit.top), Math.abs(cancel.bottom - submit.bottom),
          ...Array.from(element.querySelectorAll('button'), button => button.scrollHeight - button.clientHeight),
          element.scrollWidth - element.clientWidth, -rect.left, rect.right - innerWidth];
      });
      expect(Math.max(...geometry)).toBeLessThanOrEqual(1);
      await page.screenshot({path: info.outputPath('rollback-' + width + '.png')});
    }
    await confirm.getByRole('button', { name: 'Откатить сборку' }).click();
    await expect(confirm).toHaveCount(0);
    await expect(trigger).toHaveCount(0);
    expect(submitted).toBe(1);
  });
}
