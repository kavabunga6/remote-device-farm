import { expect, test, type Page } from '@playwright/test';
import { fixture, id, permissions } from './browser-session-fixture';

async function toolControlMetrics(page: Page) {
  const snapshots = [];
  for (const id of ['browser-controls', 'browser-webdriver']) {
    await page.locator('#tool-tab-' + id).click();
    const panel = page.locator('#tool-panel-' + id); await expect(panel.locator('input')).toBeVisible();
    snapshots.push(await panel.evaluate(element => {
      const input = element.querySelector('input')!, style = getComputedStyle(input), rect = input.getBoundingClientRect();
      const mismatches: number[] = [];
      for (const selector of ['.browser-text', '.browser-endpoint', '.browser-screen-controls']) {
        const controls = [...element.querySelectorAll(selector + ' input,' + selector + ' button')].map(control => control.getBoundingClientRect());
        for (let i = 0; i < controls.length; i++) for (const next of controls.slice(i + 1)) {
          const current = controls[i];
          if (Math.min(current.bottom, next.bottom) - Math.max(current.top, next.top) > 1)
            mismatches.push(Math.abs(current.top - next.top), Math.abs(current.bottom - next.bottom));
        }
      }
      return { input: { left: rect.left, right: rect.right, height: rect.height, border: parseFloat(style.borderTopWidth),
        borderStyle: style.borderTopStyle, radius: parseFloat(style.borderTopLeftRadius), padding: parseFloat(style.paddingInlineStart) }, mismatches };
    }));
  }
  return { inputs: snapshots.map(value => value.input), mismatches: snapshots.flatMap(value => value.mismatches) };
}

test('fresh browser viewer keeps live video opaque and controls styled before any Android chunk', async ({ page }, testInfo) => {
  const legacyLoads: string[] = [];
  page.on('request', request => {
    if (/\/(?:SessionView|CreateSessionModal)\.(?:tsx|css)(?:\?|$)/.test(request.url())) legacyLoads.push(request.url());
  });
  const h = await fixture(page);
  await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Live video');
  await expect(page.locator('.browser-video')).toBeDisabled();
  await expect(page.locator('.browser-navigation,.browser-address,.browser-go')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Page address', exact: true })).toHaveCount(0);
  for (const name of ['Back', 'Forward', 'Reload page', 'Go']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  const metrics = await toolControlMetrics(page);
  const rendered = { ...await page.locator('.browser-session').evaluate(element => {
    const video = element.querySelector('.browser-video')!, canvas = video.querySelector('canvas')!;
    return { videoOpacity: getComputedStyle(video).opacity, canvasOpacity: getComputedStyle(canvas).opacity,
      videoFilter: getComputedStyle(video).filter, canvasFilter: getComputedStyle(canvas).filter,
      headingRem: parseFloat(getComputedStyle(element.querySelector('h1')!).fontSize) / parseFloat(getComputedStyle(document.documentElement).fontSize) };
  }), ...metrics };
  await testInfo.attach('fresh-browser-styles', { body: JSON.stringify(rendered, null, 2), contentType: 'application/json' });
  await page.screenshot({ path: testInfo.outputPath('fresh-browser-viewer.png'), fullPage: true, animations: 'disabled' });
  expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]); expect(h.android).toEqual([]);
  expect(legacyLoads).toEqual([]);
  expect(rendered.videoOpacity).toBe('1'); expect(rendered.canvasOpacity).toBe('1');
  expect(rendered.videoFilter).toBe('none'); expect(rendered.canvasFilter).toBe('none');
  expect(rendered.headingRem).toBeLessThanOrEqual(2);
  expect(rendered.inputs).toHaveLength(2);
  for (const input of rendered.inputs) {
    expect(input.border).toBeGreaterThanOrEqual(1); expect(input.borderStyle).toBe('solid');
    expect(input.radius).toBeGreaterThanOrEqual(6); expect(input.padding).toBeGreaterThanOrEqual(10);
    expect(input.height).toBeGreaterThanOrEqual(40);
  }
});

test('a large browser screen uses the feasible viewport before secondary tools', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 2560, height: 1440 });
  const h = await fixture(page); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Live video');
  await page.evaluate(() => document.fonts.ready);
  const geometry = await page.locator('.browser-screen').evaluate(element => {
    const box = (node: Element) => {
      const { x, y, width, height, bottom, right } = node.getBoundingClientRect(); return { x, y, width, height, bottom, right };
    };
    const canvas = element.querySelector('canvas')!, style = getComputedStyle(element);
    const toolbars = [...element.querySelectorAll(':scope > .browser-toolbar,:scope > .browser-viewer-toolbar')];
    const availableWidth = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const availableHeight = element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
      - toolbars.reduce((height, toolbar) => height + toolbar.getBoundingClientRect().height, 0);
    const secondary = document.querySelector('.browser-tools')!;
    return { screen: box(element), canvas: box(canvas), secondary: box(secondary), availableWidth, availableHeight,
      feasibleWidth: Math.min(availableWidth, availableHeight * 16 / 9), viewportHeight: innerHeight };
  });
  await testInfo.attach('screen-first-geometry', { body: JSON.stringify(geometry, null, 2), contentType: 'application/json' });
  if (geometry.feasibleWidth > 1280) expect(geometry.canvas.width).toBeGreaterThan(1280);
  expect(Math.abs(geometry.canvas.width / geometry.canvas.height - 16 / 9)).toBeLessThan(.01);
  expect(Math.abs(geometry.canvas.width - geometry.feasibleWidth)).toBeLessThanOrEqual(3);
  expect(geometry.canvas.bottom).toBeLessThanOrEqual(geometry.viewportHeight + 1);
  expect(geometry.screen.width).toBeGreaterThan(geometry.secondary.width);
  expect(geometry.screen.right).toBeLessThanOrEqual(geometry.secondary.x + 1);
  await page.screenshot({ path: testInfo.outputPath('screen-first-2560.png'), animations: 'disabled' });
  expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]); expect(h.android).toEqual([]);
});

test('Browser Desk hides farm chrome, persists its shared window and camera controls, and exits by keyboard or mouse', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const h = await fixture(page); await page.goto(`/#/session/${id}`);
  const layout = page.locator('.browser-session'), desk = layout.locator('.workspace-grid[data-desk]');
  const scene = desk.locator('.session-floating-canvas'), device = scene.locator('[data-window=device]');
  const dimensions = () => device.evaluate((element: HTMLElement) => ({
    x: Math.round(parseFloat(element.style.left)), y: Math.round(parseFloat(element.style.top)),
    width: Math.round(parseFloat(element.style.width)), height: Math.round(parseFloat(element.style.height)),
  }));
  const origin = () => scene.evaluate(element => {
    const { x, y } = element.getBoundingClientRect(); return { x: Math.round(x), y: Math.round(y) };
  });
  const drag = async (selector: string, dx: number, dy: number) => {
    const box = (await scene.locator(selector).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 6 }); await page.mouse.up();
  };
  await expect(page.locator('.browser-video canvas')).toBeVisible();
  await page.locator('.browser-video canvas').evaluate(element => element.setAttribute('data-retained-video', 'true'));
  await layout.locator('[data-workspace-choice=desk]').click();
  await expect(layout).toHaveAttribute('data-desk');
  await expect(desk).toBeVisible(); await expect(scene.locator('[data-window=tools]')).toBeVisible();
  await expect(page.locator('.sidebar')).toBeHidden(); await expect(page.locator('.topbar')).toBeHidden();
  const area = (await desk.boundingBox())!;
  expect(area.x).toBe(0); expect(area.y).toBe(0); expect(area.width).toBe(1920); expect(area.height).toBe(1080);
  await expect(page.locator('.browser-video canvas')).toHaveAttribute('data-retained-video', 'true');
  await expect.poll(async () => (await dimensions()).width).toBeGreaterThan(100);
  const initial = await dimensions();
  await drag('button[data-window-move=device]', 72, 48);
  await expect.poll(async () => (await dimensions()).x - initial.x).toBeGreaterThan(40);
  const moved = await dimensions(); expect(moved.y - initial.y).toBeGreaterThan(20);
  await drag('[data-window-resize=device][data-direction=e]', 100, 0);
  await expect.poll(async () => (await dimensions()).width - moved.width).toBeGreaterThan(40);
  const resized = await dimensions();
  await layout.locator('.desk-zoom-in').click(); await expect(desk).toHaveAttribute('data-desk-zoom', '1.1');
  const camera = await origin();
  await page.mouse.move(16, 200); await page.mouse.down({ button: 'right' });
  await page.mouse.move(106, 260, { steps: 5 }); await page.mouse.up({ button: 'right' });
  await expect.poll(origin).toEqual({ x: camera.x + 90, y: camera.y + 60 });
  const panned = await origin();
  await page.screenshot({ path: testInfo.outputPath('browser-desk.png'), animations: 'disabled' });
  await page.reload(); await expect(desk).toBeVisible(); await expect(desk).toHaveAttribute('data-desk-zoom', '1.1');
  await expect.poll(dimensions).toEqual(resized); await expect.poll(origin).toEqual(panned);
  await expect(page.locator('.sidebar')).toBeHidden();
  await page.keyboard.press('Escape'); await expect(layout).not.toHaveAttribute('data-desk');
  await expect(layout.locator('[data-workspace-choice=desk]')).toBeVisible(); await expect(page.locator('.sidebar')).toBeVisible();
  await layout.locator('[data-workspace-choice=desk]').click(); await expect(desk).toBeVisible();
  await layout.locator('.desk-command-exit').click(); await expect(layout).not.toHaveAttribute('data-desk');
  await page.reload(); await expect(layout.locator('[data-workspace-choice=desk]')).toBeVisible();
  await expect(layout).not.toHaveAttribute('data-desk');
  expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]); expect(h.android).toEqual([]);
});

test('a narrow Desk browser window contains its toolbar and keeps a visible native-aspect canvas', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const h = await fixture(page); await page.goto(`/#/session/${id}`);
  await page.locator('[data-workspace-choice=desk]').click();
  const device = page.locator('.browser-session [data-window=device]');
  const width = () => device.evaluate((element: HTMLElement) => parseFloat(element.style.width));
  await expect.poll(width).toBeGreaterThan(320);
  const initialWidth = await width(), handle = (await device.locator('[data-window-resize=device][data-direction=e]').boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2); await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 320 - initialWidth, handle.y + handle.height / 2, { steps: 10 });
  await page.mouse.up(); await expect.poll(width).toBe(320);
  const geometry = await device.evaluate(element => {
    const box = (node: Element) => {
      const { left, right, top, bottom, width, height } = node.getBoundingClientRect(); return { left, right, top, bottom, width, height };
    };
    return { screen: box(element), canvas: box(element.querySelector('canvas')!),
      controls: [...element.querySelectorAll('.browser-toolbar button,.browser-toolbar input')].map(box) };
  });
  expect(geometry.canvas.height).toBeGreaterThan(0);
  expect(Math.abs(geometry.canvas.width / geometry.canvas.height - 16 / 9)).toBeLessThan(.01);
  for (const control of [...geometry.controls, geometry.canvas]) {
    expect(control.left).toBeGreaterThanOrEqual(geometry.screen.left - 1); expect(control.right).toBeLessThanOrEqual(geometry.screen.right + 1);
    expect(control.top).toBeGreaterThanOrEqual(geometry.screen.top - 1); expect(control.bottom).toBeLessThanOrEqual(geometry.screen.bottom + 1);
  }
  const summary = page.locator('.browser-tools > .session-tool-tabs-strip');
  const summaryBox = (await summary.boundingBox())!;
  for (const button of await summary.locator(':scope > button,:scope > .floating-desk-actions button').all()) {
    const box = (await button.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(summaryBox.x); expect(box.x + box.width).toBeLessThanOrEqual(summaryBox.x + summaryBox.width);
    expect(box.y).toBeGreaterThanOrEqual(summaryBox.y); expect(box.y + box.height).toBeLessThanOrEqual(summaryBox.y + summaryBox.height);
  }
  const toolControls = await page.locator('.browser-tools .browser-text').evaluate(element => ({
    input: element.querySelector('input')!.getBoundingClientRect().height,
    submit: element.querySelector('button')!.getBoundingClientRect().height,
    scale: parseFloat(getComputedStyle(document.documentElement).fontSize) / 16,
  }));
  expect(Math.abs(toolControls.input - toolControls.submit)).toBeLessThanOrEqual(1);
  expect(toolControls.input).toBeGreaterThanOrEqual(40 * toolControls.scale);
  expect(toolControls.input).toBeLessThanOrEqual(66 * toolControls.scale);
  await page.screenshot({ path: testInfo.outputPath('browser-desk-320.png'), animations: 'disabled' });
  expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]); expect(h.android).toEqual([]);
});

test('Browser starts the confirmed profile and attaches manual control once', async ({ page }) => {
  const h = await fixture(page); await page.goto('/');
  await expect(page.locator('.session-card .session-meta').first()).toContainText('Chromium / 130 / managed');
  await page.getByRole('button', { name: 'Browser', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Browser', exact: true });
  await expect(dialog).toBeVisible();
  expect(h.resourceRequests).toHaveLength(0);
  await dialog.locator('button[type=submit]').click();
  await expect(page.locator('.browser-session')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Browser', exact: true })).toHaveCount(0);
  await expect(page.locator('.browser-session')).toContainText('Live video');
  expect(h.rentals).toEqual([]);
  expect(h.resourceRequests).toHaveLength(1);
  expect(h.resourceRequests[0].body).toEqual({ selector: { kind: 'browser', browserName: 'chromium', browserVersion: '130', browserProfile: 'managed' } });
  expect(h.resourceRequests[0].key).toBeTruthy();
  expect(h.session).toMatchObject({ browserName: 'chromium', browserVersion: '130', browserProfile: 'managed', deviceId: 'chromium-slot' });
  await expect(page.locator('.browser-heading h1')).toContainText('Chromium / 130 / managed');
  await expect(page.locator('.browser-video')).toBeEnabled();
  expect(h.commands.filter(command => command.path === '/session')).toHaveLength(1);
  expect(h.inputs).toEqual([]); expect(h.android).toEqual([]);
  expect(h.streams.length).toBeGreaterThan(0); expect(h.streamMessages.every(message => ['ping', 'request-keyframe'].includes(message.type))).toBe(true);
});

test('Browser remains discoverable without ready resources', async ({ page }) => {
  const h = await fixture(page, { ready: false }); await page.goto('/');
  await expect(page.locator('#page-heading-actions').getByRole('button')).toHaveText(['Android', 'Browser']);
  await expect(page.getByRole('button', { name: 'Browser', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Browser', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Browser', exact: true });
  await expect(modal).toContainText('No matching resources are advertised in the catalogue yet.');
  await expect(modal.locator('button[type=submit]')).toBeDisabled();
  await expect(modal.getByRole('button', { name: 'Retry', exact: true })).toBeEnabled();
  expect(h.rentals).toEqual([]); expect(h.resourceRequests).toEqual([]);
});

test('manual binding forwards native address-bar clicks, typed text and Enter without duplicate navigation', async ({ page }) => {
  const h = await fixture(page); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Live video');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const video = page.locator('.browser-video'); await expect(video).toBeEnabled();
  expect(h.commands.filter(command => command.path === '/session')).toHaveLength(1);
  expect(h.commands.find(command => command.path === '/session')!.body).toEqual({ capabilities: { alwaysMatch: {} } });
  const canvas = page.locator('.browser-video canvas'), box = (await canvas.boundingBox())!;
  const pointer = { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height * 60 / 720) };
  await page.mouse.click(pointer.x, pointer.y);
  await expect.poll(() => h.inputs.at(-1)?.kind).toBe('click');
  expect(h.inputs.at(-1)).toMatchObject({ driverId: 'current-manual', kind: 'click' });
  expect(Math.abs(h.inputs.at(-1).x - Math.floor((pointer.x - box.x) * 1280 / box.width))).toBeLessThanOrEqual(1);
  expect(Math.abs(h.inputs.at(-1).y - Math.floor((pointer.y - box.y) * 720 / box.height))).toBeLessThanOrEqual(1);
  await expect(video).toBeFocused();
  await page.keyboard.type('ya.ru'); await page.keyboard.press('Enter');
  await expect.poll(() => h.inputs.filter(input => input.kind === 'text').map(input => input.text).join('')).toBe('ya.ru');
  await expect.poll(() => h.inputs.at(-1)).toEqual({ driverId: 'current-manual', kind: 'key', key: 'Enter' });
  expect(h.commands.some(command => command.method === 'POST' && /\/(?:url|back|forward|refresh)$/.test(command.path))).toBe(false);
  await page.locator('#tool-tab-browser-controls').click();
  await page.locator('.browser-text input').fill('private temporary text'); await page.getByRole('button', { name: 'Send text', exact: true }).click();
  await expect.poll(() => h.inputs.at(-1)).toEqual({ driverId: 'current-manual', kind: 'text', text: 'private temporary text' });
  await expect(page.locator('.browser-text input')).toHaveValue('');
  await page.getByRole('button', { name: 'Backspace', exact: true }).click();
  await expect.poll(() => h.inputs.at(-1)?.key).toBe('Backspace');
  expect(h.commands.some(command => /actions|screenshot|element/.test(command.path))).toBe(false);
  await page.locator('#tool-tab-browser-webdriver').click();
  await expect(page.getByRole('textbox', { name: 'WebDriver endpoint', exact: true })).toHaveValue(new URL(`/api/sessions/${id}/webdriver`, page.url()).href);
  expect(h.android).toEqual([]);
});

test('native keyboard requires Connect and never captures typing from farm text fields', async ({ page }) => {
  const h = await fixture(page); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-video')).toBeDisabled();
  await page.keyboard.type('not sent'); await page.keyboard.press('Enter');
  expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.locator('.browser-video')).toBeEnabled();
  await page.locator('#tool-tab-browser-controls').click();
  const text = page.locator('.browser-text input'); await text.focus(); await page.keyboard.type('local draft'); await page.keyboard.press('Backspace');
  await expect(text).toHaveValue('local draf'); expect(h.inputs).toEqual([]);
  expect(h.android).toEqual([]);
});

test('native wheel scrolls the browser at its pointer and never scrolls the farm while a command is pending', async ({ page }) => {
  const h = await fixture(page); await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#/session/${id}`); await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const video = page.locator('.browser-video'); await expect(video).toBeEnabled();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const actions: any[] = [];
  await page.route(`**/api/sessions/${id}/webdriver/session/current-manual/execute/sync`, route => route.fulfill({ json: { value: {
    screenX: 0, screenY: 0, outerWidth: 1280, outerHeight: 720, innerWidth: 1280, innerHeight: 635,
    devicePixelRatio: 1, screenWidth: 1280, screenHeight: 720,
  } } }));
  await page.route(`**/api/sessions/${id}/webdriver/session/current-manual/actions`, async route => {
    actions.push(route.request().postDataJSON());
    if (actions.length === 1) await pending;
    await route.fallback();
  });
  await page.evaluate(() => {
    (window as any).__browserWheels = [];
    window.addEventListener('wheel', event => {
      if (!(event.target instanceof Element) || !event.target.closest('.browser-video')) return;
      setTimeout(() => (window as any).__browserWheels.push({ trusted: event.isTrusted, prevented: event.defaultPrevented,
        clientX: event.clientX, clientY: event.clientY }), 0);
    }, { capture: true });
  });
  try {
    const canvas = page.locator('.browser-video canvas'); await canvas.scrollIntoViewIfNeeded();
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + box.width / 4, box.y + box.height * .6);
    const scrollPosition = () => page.evaluate(() => {
      const positions: { x: number; y: number }[] = [{ x: scrollX, y: scrollY }];
      for (let node: Element | null = document.querySelector('.browser-video'); node; node = node.parentElement)
        positions.push({ x: node.scrollLeft, y: node.scrollTop });
      return positions;
    });
    const before = await scrollPosition();
    await page.mouse.wheel(0, 120); await expect.poll(() => actions.length).toBe(1);
    const wheel = actions[0].actions[0];
    expect(wheel.type).toBe('wheel'); expect(wheel.actions).toHaveLength(1);
    expect(wheel.actions[0]).toMatchObject({ type: 'scroll', origin: 'viewport', deltaX: 0, deltaY: 120, duration: 0 });
    await expect.poll(() => page.evaluate(() => (window as any).__browserWheels.length)).toBe(1);
    const pointer = await page.evaluate(() => (window as any).__browserWheels[0]);
    // Native wheel coordinates are rounded to CSS pixels before frame scaling.
    expect(Math.abs(wheel.actions[0].x - Math.floor((pointer.clientX - box.x) * 1280 / box.width))).toBeLessThanOrEqual(1);
    expect(Math.abs(wheel.actions[0].y - (Math.floor((pointer.clientY - box.y) * 720 / box.height) - 85))).toBeLessThanOrEqual(1);
    await page.mouse.wheel(0, 240);
    await expect.poll(() => page.evaluate(() => (window as any).__browserWheels.length)).toBe(2);
    expect(await page.evaluate(() => (window as any).__browserWheels.map(({ trusted, prevented }: { trusted: boolean; prevented: boolean }) => ({ trusted, prevented })))).toEqual([
      { trusted: true, prevented: true }, { trusted: true, prevented: true },
    ]);
    expect(await scrollPosition()).toEqual(before);
    expect(actions).toHaveLength(1);
    release();
    await expect.poll(() => actions.length).toBe(2);
    expect(actions[1].actions[0].actions[0]).toMatchObject({ type: 'scroll', deltaY: 240 });
    await expect(video).toBeEnabled();
    await expect.poll(() => h.commands.filter(command => command.path.endsWith('/actions')).length).toBe(2);
    await page.mouse.wheel(0, -120); await expect.poll(() => actions.length).toBe(3);
    expect(actions[2].actions[0].actions[0]).toMatchObject({ type: 'scroll', deltaY: -120 });
    expect(h.inputs.filter(input => input.kind === 'scroll')).toEqual([]);
    expect(h.android).toEqual([]);
  } finally { release(); }
});

test('automation remains observable before and after explicit unavailable manual connection', async ({ page }) => {
  const h = await fixture(page, { mode: 'automation' }); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Live video'); expect(h.commands).toEqual([]);
  const subscriptions = h.streams.length;
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.locator('.browser-session [role=alert]')).toContainText('automation');
  await expect(page.locator('.browser-session')).toContainText('Live video');
  await expect(page.locator('.browser-video canvas')).toBeVisible();
  expect(h.commands.map(command => command.path)).toEqual(['/status']); expect(h.inputs).toEqual([]); expect(h.streams).toHaveLength(subscriptions);
});

test('a view-only owner receives undimmed live pixels without manual authority or WebDriver commands', async ({ page }) => {
  const h = await fixture(page, { permissions: ['sessions.view'] });
  await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Live video');
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
  const video = page.locator('.browser-video');
  await expect(video).toBeDisabled();
  const opacity = await video.evaluate(element => {
    let opacity = 1;
    for (let node: Element | null = element; node; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
    return opacity;
  });
  expect(opacity).toBe(1);
  expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]); expect(h.android).toEqual([]);
});

for (const options of [{ owner: 'other' }, { access: 'view' }, { access: 'control' }]) test(`shared or unauthorized viewer cannot subscribe ${JSON.stringify(options)}`, async ({ page }) => {
  const h = await fixture(page, options); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session [role=alert]')).toContainText('Session unavailable');
  expect(h.streams).toEqual([]); expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]);
});

test('without sessions.view the app does not open a browser subscription', async ({ page }) => {
  const h = await fixture(page, { permissions: permissions.filter(permission => permission !== 'sessions.view') });
  await page.goto(`/#/session/${id}`); await expect(page.locator('.browser-session')).toHaveCount(0);
  expect(h.streams).toEqual([]); expect(h.commands).toEqual([]);
});

for (const status of [401, 403, 409, 500]) test(`safe manual error ${status} does not expose diagnostics`, async ({ page }) => {
  const h = await fixture(page); await page.goto(`/#/session/${id}`);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const video = page.locator('.browser-video'); await expect(video).toBeEnabled(); await video.focus();
  h.state.fail = status; await page.keyboard.press('Enter');
  if (status === 401) await expect(page.getByRole('region', { name: 'Sign in', exact: true })).toBeVisible();
  else await expect(page.locator('.browser-session [role=alert]')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('http://private');
  if ([401, 403].includes(status)) await expect(page.locator('.browser-video, .browser-endpoint')).toHaveCount(0);
  else await expect(page.locator('.browser-session')).toContainText('Live video');
});

for (const [width, height, theme, scale, language] of [
  [1024, 900, 'light', 1, 'en'], [1024, 900, 'dark', 1, 'en'],
  [1280, 800, 'light', 1, 'en'], [1280, 800, 'dark', 1, 'en'],
  [1920, 1080, 'light', 1, 'en'], [1920, 1080, 'dark', 1, 'en'],
  [2560, 1440, 'light', 1, 'en'], [2560, 1440, 'dark', 1, 'en'],
  [1280, 1000, 'dark', 1.5, 'de'], [1920, 1080, 'light', 1.5, 'ar'],
  [390, 1000, 'light', 1, 'en'], [390, 1000, 'dark', 1.5, 'ar'],
] as const) test(`browser desktop layout ${width} ${theme} ${scale} ${language}`, async ({ page }, testInfo) => {
  const legacyLoads: string[] = [];
  page.on('request', request => { if (/\/(?:SessionView|CreateSessionModal)\.(?:tsx|css)(?:\?|$)/.test(request.url())) legacyLoads.push(request.url()); });
  await page.setViewportSize({ width, height });
  const h = await fixture(page, { theme, scale, language }); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-video canvas')).toBeVisible();
  await expect(page.locator('.browser-screen')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('.browser-video')).toBeDisabled();
  await expect(page.locator('html')).toHaveAttribute('lang', language);
  await expect(page.locator('html')).toHaveAttribute('data-effective-theme', theme);
  await expect.poll(() => page.locator('html').evaluate(element => parseFloat(getComputedStyle(element).fontSize) / 16)).toBe(scale);
  await page.evaluate(() => document.fonts.ready);
  const metrics = await toolControlMetrics(page);
  const geometry = await page.locator('.browser-session').evaluate(element => {
    const box = (node: Element) => {
      const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
      return { left, right, top, bottom, width, height };
    };
    const mismatches: number[] = [];
    for (const selector of ['.browser-toolbar']) {
      const controls = [...element.querySelectorAll(selector + ' input,' + selector + ' button')].map(box);
      for (let index = 0; index < controls.length; index++) for (const next of controls.slice(index + 1)) {
        const current = controls[index];
        if (Math.min(current.bottom, next.bottom) - Math.max(current.top, next.top) > 1) {
          mismatches.push(Math.abs(current.top - next.top), Math.abs(current.bottom - next.bottom));
        }
      }
    }
    const video = element.querySelector('.browser-video')!;
    let effectiveVideoOpacity = 1;
    for (let node: Element | null = video; node; node = node.parentElement) effectiveVideoOpacity *= Number(getComputedStyle(node).opacity);
    return { ...box(element), overflow: element.scrollWidth - element.clientWidth,
      documentOverflow: document.documentElement.scrollWidth - innerWidth, direction: getComputedStyle(element).direction,
      workspaceDirection: getComputedStyle(element.querySelector('.browser-workspace')!).direction,
      headingRem: parseFloat(getComputedStyle(element.querySelector('h1')!).fontSize) / parseFloat(getComputedStyle(document.documentElement).fontSize),
      video: box(video), canvas: box(video.querySelector('canvas')!), screen: box(element.querySelector('.browser-screen')!),
      tools: box(element.querySelector('.browser-tools')!),
      toolbarControls: [...element.querySelectorAll('.browser-toolbar button,.browser-toolbar input')].map(box),
      effectiveVideoOpacity, videoFilter: getComputedStyle(video).filter, mismatches };
  });
  await testInfo.attach('browser-layout', { body: JSON.stringify(geometry, null, 2), contentType: 'application/json' });
  await page.screenshot({ path: testInfo.outputPath('browser-viewer.png'), fullPage: true, animations: 'disabled' });
  expect(geometry.left).toBeGreaterThanOrEqual(0); expect(geometry.right).toBeLessThanOrEqual(width);
  expect(geometry.overflow).toBeLessThanOrEqual(1); expect(geometry.documentOverflow).toBeLessThanOrEqual(1);
  expect(geometry.video.right).toBeLessThanOrEqual(width); expect(geometry.video.left).toBeGreaterThanOrEqual(0);
  expect(geometry.effectiveVideoOpacity).toBe(1); expect(geometry.videoFilter).toBe('none');
  expect(geometry.canvas.height).toBeGreaterThan(0);
  expect(Math.abs(geometry.canvas.width / geometry.canvas.height - 16 / 9)).toBeLessThan(.01);
  if (geometry.width <= 850) {
    expect(geometry.screen.width).toBeGreaterThanOrEqual(geometry.tools.width - 1);
    expect(geometry.screen.bottom).toBeLessThanOrEqual(geometry.tools.top + 1);
  } else {
    expect(geometry.screen.width).toBeGreaterThan(geometry.tools.width);
    // localization.css keeps device coordinates LTR while the tool contents use RTL.
    expect(geometry.workspaceDirection).toBe('ltr');
    expect(geometry.screen.right).toBeLessThanOrEqual(geometry.tools.left + 1);
  }
  for (const control of geometry.toolbarControls) {
    expect(control.top).toBeGreaterThanOrEqual(geometry.screen.top - 1);
    expect(control.bottom).toBeLessThanOrEqual(geometry.screen.bottom + 1);
  }
  expect(geometry.headingRem).toBeLessThanOrEqual(2);
  for (const delta of [...geometry.mismatches, ...metrics.mismatches]) expect(delta).toBeLessThanOrEqual(1);
  expect(metrics.inputs).toHaveLength(2);
  for (const input of metrics.inputs) {
    expect(input.border).toBeGreaterThanOrEqual(1); expect(input.radius).toBeGreaterThanOrEqual(6);
    expect(input.padding).toBeGreaterThanOrEqual(10); expect(input.height).toBeGreaterThanOrEqual(40);
    expect(input.left).toBeGreaterThanOrEqual(0); expect(input.right).toBeLessThanOrEqual(width);
  }
  expect(geometry.direction).toBe(language === 'ar' ? 'rtl' : 'ltr');
  expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]); expect(h.android).toEqual([]); expect(legacyLoads).toEqual([]);
});

for (const field of ['leaseExpiresAt', 'expiresAt', 'idleExpiresAt'] as const) test(`hidden tab expiry revokes ${field}`, async ({ page }) => {
  await page.clock.install(); const h = await fixture(page, { mode: 'manual' }); h.session[field] = new Date(await page.evaluate(() => Date.now()) + 5000).toISOString();
  await page.goto(`/#/session/${id}`); await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.locator('.browser-video')).toBeEnabled(); const reads = h.state.metadataReads, inputs = h.inputs.length;
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.fastForward(6000); await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeDisabled();
  await expect(page.locator('.browser-video')).toBeDisabled(); await page.keyboard.press('Enter');
  expect(h.inputs).toHaveLength(inputs); expect(h.state.metadataReads).toBe(reads);
});

test('frozen video, hidden documents and revoked manual control cannot receive native keyboard input', async ({ page }) => {
  await page.clock.install(); const h = await fixture(page, { mode: 'manual' });
  await page.goto(`/#/session/${id}`); await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const video = page.locator('.browser-video'); await expect(video).toBeEnabled(); await video.focus();
  await page.keyboard.press('Enter'); await expect.poll(() => h.inputs.length).toBe(1);
  h.state.stalled = true; await page.clock.runFor(4300);
  await page.keyboard.type('x'); await page.keyboard.press('Enter'); expect(h.inputs).toHaveLength(1);
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.keyboard.press('Backspace'); expect(h.inputs).toHaveLength(1);
  h.state.stalled = false;
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect(video).toBeEnabled(); await video.focus(); h.state.fail = 409;
  await page.keyboard.press('Enter'); await expect.poll(() => h.inputs.length).toBe(2); await expect(video).toBeDisabled();
  await page.keyboard.type('not sent'); await page.keyboard.press('Enter'); expect(h.inputs).toHaveLength(2);
  await expect(page.locator('.browser-session iframe, .browser-screen img')).toHaveCount(0);
});

for (const variant of [
  { name: 'regular', width: 1920, height: 1080, theme: 'light', language: 'en', scale: 1, desk: false },
  { name: 'Desk', width: 1920, height: 1080, theme: 'dark', language: 'en', scale: 1, desk: true },
  { name: 'enlarged RTL', width: 1280, height: 1000, theme: 'dark', language: 'ar', scale: 1.5, desk: false },
]) test(`closed manual browser in ${variant.name} needs explicit reopening on the same rental`, async ({ page }, testInfo) => {
  await page.clock.install(); await page.setViewportSize({ width: variant.width, height: variant.height });
  const h = await fixture(page, variant); await page.goto(`/#/session/${id}`);
  await page.locator('.browser-connect').click(); await expect(page.locator('.browser-video')).toBeEnabled();
  const creates = () => h.commands.filter(command => command.method === 'POST' && command.path === '/session');
  expect(creates()).toHaveLength(1);
  if (variant.desk) await page.locator('[data-workspace-choice=desk]').click();
  const identity = { id: h.session.id, hostId: h.session.hostId, deviceId: h.session.deviceId };
  h.state.closed = true; await page.clock.runFor(3000);
  const closed = page.locator('.browser-closed'), reopen = page.locator('.browser-reopen');
  await expect(closed).toBeVisible(); await expect(reopen).toBeEnabled();
  await expect(page.locator('.browser-video')).toBeDisabled(); await expect(page.locator('.browser-connect')).toHaveCount(0);
  const centering = await closed.evaluate(element => {
    const overlay = element.getBoundingClientRect(), area = element.closest('.browser-video-area')!.getBoundingClientRect();
    const button = element.querySelector('button')!.getBoundingClientRect();
    return { x: (overlay.left + overlay.right - area.left - area.right) / 2,
      y: (overlay.top + overlay.bottom - area.top - area.bottom) / 2,
      buttonX: (button.left + button.right - area.left - area.right) / 2,
      fits: overlay.left >= area.left - 1 && overlay.right <= area.right + 1 && overlay.top >= area.top - 1 && overlay.bottom <= area.bottom + 1 };
  });
  expect(Math.abs(centering.x)).toBeLessThanOrEqual(1); expect(Math.abs(centering.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(centering.buttonX)).toBeLessThanOrEqual(1); expect(centering.fits).toBe(true);
  await page.clock.runFor(6000); expect(creates()).toHaveLength(1); expect(h.inputs).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('closed-browser.png'), animations: 'disabled' });
  await reopen.click(); await expect(closed).toHaveCount(0); await expect(page.locator('.browser-video')).toBeEnabled();
  await page.clock.runFor(3000); expect(creates()).toHaveLength(2); expect(h.state.driverId).toBe('reopened-manual');
  expect(h.session).toMatchObject(identity); expect(page.url()).toContain(`#/session/${id}`);
  expect(h.rentals).toEqual([]); expect(h.resourceRequests).toEqual([]); expect(h.state.released).toBe(false); expect(h.android).toEqual([]);
});

test('a reloaded closed manual browser stays read-only until explicit Connect', async ({ page }) => {
  const h = await fixture(page, { mode: 'manual', closed: true }); await page.goto(`/#/session/${id}`); await page.reload();
  await expect(page.locator('.browser-video')).toBeDisabled(); expect(h.commands).toEqual([]);
  await page.locator('.browser-connect').click(); await expect(page.locator('.browser-video')).toBeEnabled();
  expect(h.commands.filter(command => command.method === 'POST' && command.path === '/session')).toHaveLength(1);
  expect(h.state.driverId).toBe('reopened-manual'); expect(h.session.id).toBe(id);
  expect(h.rentals).toEqual([]); expect(h.resourceRequests).toEqual([]);
});

test('a viewer without manual permissions cannot discover or reopen a closed browser', async ({ page }) => {
  const h = await fixture(page, { mode: 'manual', closed: true, permissions: ['sessions.view'] }); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-video canvas')).toBeVisible(); await expect(page.locator('.browser-video')).toBeDisabled();
  await expect(page.locator('.browser-connect,.browser-reopen')).toHaveCount(0);
  expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]);
});

for (const stale of ['permission', 'lease'] as const) test(`stale ${stale} admission cannot reopen a closed manual browser`, async ({ page }) => {
  await page.clock.install(); const h = await fixture(page); await page.goto(`/#/session/${id}`);
  await page.locator('.browser-connect').click(); await expect(page.locator('.browser-video')).toBeEnabled();
  h.state.closed = true; await page.clock.runFor(3000); await expect(page.locator('.browser-reopen')).toBeEnabled();
  if (stale === 'permission') h.state.fail = 403;
  else h.session.leaseExpiresAt = new Date(Date.now() - 1).toISOString();
  await page.locator('.browser-reopen').click();
  if (stale === 'permission') await expect(page.locator('.browser-reopen')).toHaveCount(0);
  else await expect(page.locator('.browser-reopen')).toBeDisabled();
  expect(h.commands.filter(command => command.method === 'POST' && command.path === '/session')).toHaveLength(1);
  expect(h.rentals).toEqual([]); expect(h.resourceRequests).toEqual([]); expect(h.state.released).toBe(false);
});

test('automation ownership never exposes manual reopen even with a closed hint', async ({ page }) => {
  const h = await fixture(page, { mode: 'automation', closed: true }); await page.goto(`/#/session/${id}`);
  await page.locator('.browser-connect').click(); await expect(page.locator('.browser-session [role=alert]')).toBeVisible();
  await expect(page.locator('.browser-reopen')).toHaveCount(0); await expect(page.locator('.browser-video')).toBeDisabled();
  expect(h.commands.filter(command => command.method === 'POST' && command.path === '/session')).toEqual([]);
  expect(h.state.mode).toBe('automation'); expect(h.inputs).toEqual([]);
});


test('closed browser recovery remains reachable in a minimum Desk window with larger RTL text', async ({ page }, testInfo) => {
  await page.clock.install(); await page.setViewportSize({ width: 1440, height: 1000 });
  const h = await fixture(page, { theme: 'dark', language: 'ar', scale: 1.5 });
  await page.goto(`/#/session/${id}`); await page.locator('.browser-connect').click();
  await expect(page.locator('.browser-video')).toBeEnabled(); await page.locator('[data-workspace-choice=desk]').click();
  const screen = page.locator('.browser-screen'), before = (await screen.boundingBox())!;
  const handle = (await page.locator('[data-window-resize=device][data-direction=se]').boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2); await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 240 - before.width, handle.y + handle.height / 2 + 260 - before.height);
  await page.mouse.up(); await page.clock.runFor(32);
  await expect.poll(async () => Math.round((await screen.boundingBox())!.width)).toBe(240);
  await expect.poll(async () => Math.round((await screen.boundingBox())!.height)).toBe(260);
  h.state.closed = true; await page.clock.runFor(3000);
  const closed = page.locator('.browser-closed'); await expect(closed).toBeVisible();
  const geometry = await closed.evaluate(element => ({ top: element.getBoundingClientRect().top,
    title: element.querySelector('h2')!.getBoundingClientRect().top, height: element.clientHeight, total: element.scrollHeight }));
  expect(geometry.title).toBeGreaterThanOrEqual(geometry.top);
  expect(geometry.total).toBeGreaterThan(geometry.height);
  await page.locator('.browser-reopen').scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('closed-browser-minimum-rtl.png'), animations: 'disabled' });
  await page.locator('.browser-reopen').click(); await expect(closed).toHaveCount(0);
  expect(h.commands.filter(command => command.method === 'POST' && command.path === '/session')).toHaveLength(2);
});
