import { includeViewport, viewportCase } from './viewport';
import { selectDeviceView, openDeviceActions } from './device-workspace';
import { expect, test } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const sessionId = 'cbd55091-aaaa-bbbb-cccc-000000000001';

test('slow response notice expires at the original deadline across page reloads and respects GPU and container limits', async ({ page }) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  const launch = { deviceKind: 'emulator', gpuMode: 'software', launchOptions: { cpu: 9, guestCores: 2 },
    startedAt: new Date(now - 120_000).toISOString() };
  await page.route('**/api/sessions/' + sessionId, async route => {
    const body = await (await route.fetch()).json();
    Object.assign(body.session, launch);
    await route.fulfill({ json: body });
  });
  const badge = page.locator('.session-slow-start');
  await page.goto('/#/session/' + sessionId);
  await expect(badge).toHaveText('Первые 3 минуты отклик может быть медленным');
  await page.clock.fastForward(30_000);
  await page.reload();
  await expect(badge).toBeVisible();
  await page.clock.fastForward(30_000);
  await expect(badge).toHaveCount(0);
  launch.startedAt = new Date(now + 60_000).toISOString();
  for (const [gpuMode, cpu] of [['software', 10], ['nvidia', 9], ['software', 9]] as const) {
    launch.gpuMode = gpuMode;
    launch.launchOptions.cpu = cpu;
    await page.reload();
    await expect(page.locator('.session-heading[data-compact]')).toBeVisible();
    await expect(badge).toHaveCount(gpuMode === 'software' && cpu === 9 ? 1 : 0);
  }
});

for (const [theme, fontScale] of [['light', 1], ['dark', 1.25]] as const) {
  test(`startup header keeps its two rows clear and session details in view in ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: { theme, fontScale, fontFamily: 'system' } } }));
    await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
    await page.route('**/api/sessions/' + sessionId, async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.session.state = 'starting';
      data.session.startupProgress = { stage: 'booting' };
      data.session.label = theme === 'dark' ? 'Android 11 · Pixel' : 'Android 16 · Google APIs (API 36.1) · Длинное название сессии';
      await route.fulfill({ response, json: data });
    });
    await page.goto('/#/session/' + sessionId);
    await expect(page.locator('.session-startup-progress')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const header = page.locator('.session-heading');
    for (const width of [1440, 1024, 390, 320]) {
      if (!includeViewport(width)) continue;
      await page.setViewportSize({ width, height: 820 });
      const layout = await header.evaluate(el => {
        const rect = (selector: string) => el.querySelector(selector)!.getBoundingClientRect();
        const back = rect('.back-link');
        const status = rect('.status-badge');
        const details = rect('.session-metadata summary');
        const controls = Array.from(el.querySelectorAll('.rename-button,.session-actions-toggle,.session-top-actions>.button,.session-more-actions>summary'),
          node => node.getBoundingClientRect()).filter(box => box.width);
        return {
          gap: status.top - back.bottom,
          titleOffset: Math.max(...controls.flatMap(box => [Math.abs(box.top - back.top), Math.abs(box.bottom - back.bottom)])),
          statusOffset: Math.max(Math.abs(status.top - details.top), Math.abs(status.bottom - details.bottom)),
        };
      });
      expect(layout.gap, String(width)).toBeGreaterThanOrEqual(12);
      expect(layout.titleOffset, String(width)).toBeLessThanOrEqual(1);
      expect(layout.statusOffset, String(width)).toBeLessThanOrEqual(1);
      await header.locator('.session-metadata summary').click();
      await expect(header.locator('.session-metadata-body')).toBeInViewport({ ratio: 1 });
      await page.keyboard.press('Escape');
    }
    await header.locator('.rename-button').click();
    const [save, cancel] = await header.locator('.rename-form button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().width));
    expect(Math.abs(save - cancel)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  });
}

for (const [width, height, theme, scale] of [[1366, 768, 'light', 1], [1920, 1080, 'dark', 1], [1366, 800, 'dark', 1.25], [1920, 1080, 'light', 1.25], [390, 844, 'light', 1], [390, 844, 'dark', 1.25]] as const) {
  test(`compact session header keeps every layout within ${width}x${height} ${theme} ${scale}`, viewportCase(width), async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: theme });
    await page.route('**/api/me/preferences*', route => route.fulfill({ json: { preferences: { theme, fontFamily: 'system', fontScale: scale, defaultAdbKeyId: null } } }));
    await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
    const startedAt = new Date(Date.now() - 10_000).toISOString();
    await page.route('**/api/sessions/' + sessionId, async route => {
      const response = await route.fetch();
      const data = await response.json();
      Object.assign(data.session, { deviceKind: 'emulator', gpuMode: 'software', launchOptions: { cpu: 9 }, startedAt });
      data.session.label = 'Проверка длинного названия сессии и выравнивания всех элементов';
      data.session.audioEnabled = true;
      data.session.idleExpiresAt = new Date(Date.now() + 3600000).toISOString();
      await route.fulfill({ response, json: data });
    });
    await page.goto('/#/session/' + sessionId);
    await expect(page.getByRole('button', { name: 'Включить или выключить звук Android', exact: true })).toBeEnabled();
    await page.evaluate(() => document.fonts.ready);
    await expect(page.locator('.session-media-badge[data-media=video]')).toHaveAttribute('data-state', 'live');
    await expect(page.locator('.device-audio[data-media=audio]')).toHaveAttribute('data-state', 'waiting');
    const badge = page.locator('.session-slow-start > span');
    await expect(badge).toBeInViewport({ ratio: 1 });
    const position = await badge.evaluate(el => {
      const box = el.getBoundingClientRect();
      const title = document.querySelector('.session-title-top')!.getBoundingClientRect();
      const buttons = document.querySelector('.workspace-mode-bar')!.getBoundingClientRect();
      return { overflow: Math.max(el.scrollWidth - el.clientWidth, document.documentElement.scrollWidth - innerWidth),
        adjacent: box.left >= title.right && box.right <= buttons.left,
        below: box.top >= Math.max(title.bottom, buttons.bottom) };
    });
    expect(position.overflow).toBeLessThanOrEqual(1);
    expect(width > 650 ? position.adjacent : position.below).toBe(true);
    await page.screenshot({ path: `../.tmp-ui/media-status/${width}-${theme}-${scale}-initial.png` });
    const geometry = await page.locator('.session-layout').evaluate(element => {
      const selectors = ['.session-title-row','.device-status','.device-identity','.stream-fps','.device-audio','.session-media-badge[data-media=video]','.adb-title-badge','.session-metadata','.workspace-mode-bar'];
      return Object.fromEntries(selectors.map(selector => {
        const node = element.querySelector(selector)!; const rect = node.getBoundingClientRect();
        return [selector, { x:rect.x,y:rect.y,width:rect.width,height:rect.height }];
      }));
    });
    writeFileSync(`../.tmp-ui/media-status/${width}-${theme}-${scale}-geometry.json`, JSON.stringify(geometry,null,2));
    const header = page.locator('.session-heading');
    const modes = page.getByRole('group', { name: 'Компоновка сессии' });
    await expect(modes.getByRole('button', { name: 'Рядом', exact: true })).toBeVisible();
    await expect(modes.getByRole('button', { name: 'Стол', exact: true })).toBeVisible();
    await expect(modes.getByRole('button', { name: 'Поверх кадра', exact: true })).toHaveCount(0);
    await expect(modes.getByRole('button', { name: 'Док снизу', exact: true })).toHaveCount(0);
    await expect.poll(() => modes.getByRole('button').evaluateAll(buttons => {
      const heights = buttons.map(button => button.getBoundingClientRect().height);
      return Math.max(...heights) - Math.min(...heights);
    })).toBeLessThanOrEqual(1);
    if (width > 650) await expect.poll(() => header.evaluate(el => el.getBoundingClientRect().height)).toBeLessThanOrEqual(74 * scale);
    await expect.poll(() => page.evaluate(() => {
      const align = (selectors: string) => {
        const rects = Array.from(document.querySelectorAll(selectors), el => el.getBoundingClientRect());
        const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
        return Math.max(spread(rects.map(rect => rect.top)), spread(rects.map(rect => rect.bottom)), spread(rects.map(rect => rect.height)));
      };
      return Math.max(align('.back-link,.workspace-mode-buttons,.session-options,.session-top-actions > .button'),
        align('.workspace-mode-buttons > button'), align('.device-status .session-badge,.device-identity,.stream-fps'),
        innerWidth > 650 ? align('.device-status,.session-tool-tabs-strip') : 0);
    })).toBeLessThanOrEqual(1);

    for (const name of ['Экран', 'Инструменты', 'Рядом']) {
      if (name !== 'Рядом') await modes.locator('.workspace-quick-views').click();
      await modes.getByRole('button', { name, exact: true }).click();
      await expect(page.getByRole('heading', { level: 1 })).toBeInViewport();
      if (width > 650) await expect.poll(() => page.evaluate(() => {
        const panels = [...document.querySelectorAll('.viewer-panel,.terminal-panel')];
        return Math.max(...panels.filter(el => el.getBoundingClientRect().height > 0).map(el => el.getBoundingClientRect().bottom));
      })).toBeLessThanOrEqual(height - 6);
      if (width > 650) expect(await page.evaluate(() => scrollY)).toBe(0);
      if (name !== 'Инструменты') {
        const controls = page.locator('.device-controls');
        const position = await controls.evaluate(el => {
          const rail = el.getBoundingClientRect();
          const stage = el.parentElement!.querySelector('.viewer-stage')!.getBoundingClientRect();
          return { leftGap: stage.left - rail.right, topGap: stage.top - rail.top, bottomGap: stage.bottom - rail.bottom, overflow: el.scrollWidth - el.clientWidth };
        });
        expect(Math.max(Math.abs(position.leftGap), Math.abs(position.topGap), Math.abs(position.bottomGap), position.overflow)).toBeLessThanOrEqual(1);
        await expect(controls).toHaveCSS('overflow-y', 'auto');
        await controls.getByRole('button').last().scrollIntoViewIfNeeded();
        await expect(controls.getByRole('button').last()).toBeInViewport();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    }

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: `../.tmp-ui/media-status/${width}-${theme}-${scale}.png` });
    const before = await page.locator('.workspace-grid').evaluate(el => el.getBoundingClientRect().top);
    await page.locator('.session-metadata summary').click();
    await expect(page.locator('.session-metadata-body')).toContainText('Трансляция');
    await expect(page.locator('.session-metadata-body')).toContainText('Звук');
    const metadata = (await page.locator('.session-metadata-body').boundingBox())!;
    const heading = (await header.boundingBox())!;
    expect(metadata.y).toBeGreaterThanOrEqual(heading.y + heading.height);
    expect(metadata.x + metadata.width).toBeLessThanOrEqual(heading.x + heading.width + 1);
    expect(await page.locator('.workspace-grid').evaluate(el => el.getBoundingClientRect().top)).toBe(before);
    await page.locator('.session-metadata summary').click();
    await openDeviceActions(page);
    await page.getByRole('button', { name: 'Переименовать сессию' }).click();
    await expect(page.getByRole('textbox', { name: 'Название сессии', exact: true })).toBeInViewport();
    if (width > 650) expect(await header.evaluate(el => el.getBoundingClientRect().height)).toBeLessThanOrEqual(74 * scale);
    await page.getByRole('textbox', { name: 'Название сессии', exact: true }).press('Escape');

    const connection = page.locator('.session-media-badge[data-media=video]');
    if (width > 650) await connection.click();
    else await connection.press('Enter');
    const transport = page.locator('#session-transport');
    await expect(transport).toBeVisible();
    await expect(transport).toBeInViewport({ ratio: 1 });
    await expect(transport).toHaveCSS('appearance', 'none');
    await expect(transport).toHaveCSS('background-image', /linear-gradient/);
    expect(await transport.evaluate(el => parseFloat(getComputedStyle(el).paddingInlineEnd))).toBeGreaterThanOrEqual(40);
    await page.keyboard.press('Escape');
    await expect(transport).toBeHidden();
  });
}

test('a saved bottom dock opens Side by Side and Desk can become default', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const storageKey = 'rdf-session-default-view:u1';
  await page.addInitScript(key => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, 'dock');
  }, storageKey);
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  await page.goto('/#/session/' + sessionId);
  const layout = page.locator('.session-layout');
  const defaultButton = layout.locator('.workspace-default-view');
  await expect(layout).toHaveAttribute('data-workspace-mode', 'split');
  await expect(defaultButton).toHaveAttribute('aria-pressed', 'true');
  await selectDeviceView(page, 'tools');
  await expect(layout).toHaveAttribute('data-workspace-mode', 'tools');
  await expect(defaultButton).toBeDisabled();

  await layout.getByRole('button', { name: 'Стол', exact: true }).click();
  await expect(layout).toHaveAttribute('data-workspace-mode', 'desk');
  const deskDefault = layout.locator('.floating-desk-default');
  await expect(deskDefault).toBeEnabled();
  await deskDefault.click();
  expect(await page.evaluate(key => localStorage.getItem(key), storageKey)).toBe('desk');
  await page.evaluate(id => sessionStorage.removeItem(`rdf-session-view:u1:${id}`), sessionId);
  await page.reload();
  await expect(layout).toHaveAttribute('data-workspace-mode', 'desk');
  await expect(deskDefault).toHaveAttribute('aria-pressed', 'true');
});

test('ADB settings keep connection commands accessible from the compact header', async ({ page, context }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  await page.goto('/#/session/' + sessionId);
  const adb = page.getByRole('button', { name: 'Настроить ADB-подключение', exact: true });
  await expect(adb).toHaveText('ADB');
  await expect(adb).toHaveAttribute('aria-description', 'ADB-порт открыт');
  await adb.click();
  const menu = page.getByRole('group', { name: 'Доступ ADB', exact: true });
  await expect(menu).toBeVisible();
  const command = await menu.locator('.adb-copy-command code').innerText();
  await menu.getByRole('button', { name: /^Скопировать команду adb connect/ }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(command);
  await expect(menu.locator('.adb-copy-command')).toContainText('Скопировано');
  await menu.getByRole('button', { name: 'Закрыть настройки ADB' }).click();
  await expect(menu).toHaveCount(0);
  await openDeviceActions(page);
  await page.getByRole('button', { name: /Поделиться/ }).click();
  await expect(page.getByRole('dialog', { name: 'Доступ к сессии' })).toBeVisible();
});


test('Android mute sends its key while stream audio uses the audio API', async ({ page }) => {
  const inputs: Record<string, unknown>[] = [];
  const audioRequests: Record<string, unknown>[] = [];
  let audioEnabled = false;
  let currentSession: Record<string, unknown> = {};
  await page.exposeFunction('recordSessionInput', (data: Record<string, unknown>) => inputs.push(data));
  await page.addInitScript(() => {
    let Socket = window.WebSocket;
    Object.defineProperty(window, 'WebSocket', {
      configurable: true, get: () => Socket,
      set: (Next: typeof WebSocket) => {
        const Wrapped = function(url: string | URL, protocols?: string | string[]) {
          const socket = new Next(url, protocols);
          const send = socket.send.bind(socket);
          socket.send = data => {
            if (typeof data === 'string') {
              const message = JSON.parse(data);
              if (message.type === 'input') void (window as unknown as { recordSessionInput: (value: unknown) => Promise<void> }).recordSessionInput(message);
            }
            send(data);
          };
          return socket;
        };
        Object.setPrototypeOf(Wrapped, Next);
        Socket = Wrapped as unknown as typeof WebSocket;
      },
    });
  });
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  await page.route('**/api/sessions/' + sessionId, async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.session.audioEnabled = audioEnabled;
    data.session.idleExpiresAt = new Date(Date.now() + 3600000).toISOString();
    currentSession = data.session;
    await route.fulfill({ response, json: data });
  });
  await page.route('**/api/sessions/' + sessionId + '/input', async route => {
    inputs.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/sessions/' + sessionId + '/audio', async route => {
    const data = route.request().postDataJSON();
    audioRequests.push(data);
    audioEnabled = data.enabled;
    await route.fulfill({ json: { session: { ...currentSession, audioEnabled } } });
  });
  await page.goto('/#/session/' + sessionId);
  const androidMute = page.getByRole('button', { name: 'Включить или выключить звук Android', exact: true });
  await expect(androidMute).toBeEnabled();
  await androidMute.click();
  await expect.poll(() => inputs).toEqual([expect.objectContaining({ type: 'input', kind: 'key', keyCode: 164, epoch: expect.any(String), seq: 1, deadline: expect.any(Number) })]);
  expect(audioRequests).toEqual([]);
  const audio = page.locator('.device-audio[data-media=audio]');
  await expect(audio).toHaveAttribute('data-state', 'disabled');
  await page.getByRole('button', { name: 'Включить звук трансляции', exact: true }).click();
  await expect.poll(() => audioRequests).toEqual([{ enabled: true }]);
  await expect(audio).toHaveAttribute('data-state', 'waiting');
  expect(inputs).toHaveLength(1);
  await page.getByRole('button', { name: 'Выключить звук трансляции', exact: true }).click();
  await expect.poll(() => audioRequests).toEqual([{ enabled: true }, { enabled: false }]);
  await expect(audio).toHaveAttribute('data-state', 'disabled');
  expect(inputs).toHaveLength(1);
});
