import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fixture, id } from './browser-session-fixture';

async function deviceControls(page: Page) {
  const calls: { action: string; x?: number; y?: number; direction?: string; text?: string }[] = [];
  await page.route('**/api/sessions/' + id + '/ios/control', route => {
    calls.push(route.request().postDataJSON());
    return route.fulfill({ json: { available: true, preciseSwipe: true } });
  });
  return calls;
}

for (const legacy of [true, false]) test(`a lost iOS touch channel never replays input after reconnect (${legacy ? 'legacy' : 'heartbeat'})`, async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator', language: 'en' });
  h.session.capabilities = ['touch', 'screenshot'];
  const fallback: { phase: string; gestureId: string }[] = [];
  const channels: { phase: string; gestureId: string }[][] = [];
  let disconnect!: () => void;
  await page.route('**/ios/control', route => {
    const event = route.request().postDataJSON();
    if (event.action === 'touch') fallback.push(event);
    return route.fulfill({ json: { available: true, preciseSwipe: true, liveTouch: true } });
  });
  await page.routeWebSocket(/transport=ios-touch/, socket => {
    const packets: typeof fallback = [];
    channels.push(packets);
    socket.onMessage(data => packets.push(JSON.parse(data.toString())));
    disconnect = () => { void socket.close({ code: 1001 }); };
    socket.send(legacy ? 'ready' : 'ready:heartbeat');
  });
  await page.route('**/screenshot', route => route.fulfill({
    contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"/>',
  }));
  await page.goto('/#/session/' + id);
  const screen = page.locator('.ios-simulator-screen img');
  await expect(screen).toHaveAttribute('data-interactive', 'true');
  await expect.poll(() => channels.length).toBe(1);
  await screen.hover(); await page.mouse.down();
  await expect.poll(() => channels[0][0]?.phase).toBe('down');
  if (legacy) disconnect();
  // A half-open socket gets no heartbeat. The watchdog must replace it.
  await expect.poll(() => channels.length, { timeout: 11_000 }).toBe(2);
  await page.mouse.up();
  await screen.click();
  await expect.poll(() => channels[1].map(e => e.phase)).toEqual(['down', 'up']);
  expect(channels[1][0].gestureId).not.toBe(channels[0][0].gestureId);
  expect(fallback.map(e => [e.phase, e.gestureId])).toEqual(legacy ? [['up', channels[0][0].gestureId]] : []);
});

test('a restored socket cannot overtake the previous HTTP release', async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator', language: 'en' });
  h.session.capabilities = ['touch', 'screenshot'];
  const http: string[] = [], socket: string[] = [];
  let ready!: () => void, finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  await page.routeWebSocket(/transport=ios-touch/, peer => {
    peer.onMessage(data => socket.push(JSON.parse(data.toString()).phase));
    ready = () => peer.send('ready');
  });
  await page.route('**/ios/control', async route => {
    const event = route.request().postDataJSON();
    if (event.action === 'touch') {
      http.push(event.phase);
      if (http.length === 2) await gate;
    }
    await route.fulfill({ json: { available: true, liveTouch: true } });
  });
  await page.route('**/screenshot', route => route.fulfill({
    contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"/>',
  }));
  await page.goto('/#/session/' + id);
  const screen = page.locator('.ios-simulator-screen img');
  await expect(screen).toHaveAttribute('data-interactive', 'true');
  await screen.click();
  await expect.poll(() => http.slice()).toEqual(['down', 'up']);
  ready();
  await screen.click();
  finish();
  await expect.poll(() => http.slice()).toEqual(['down', 'up', 'down', 'up']);
  expect(socket).toEqual([]);
  await screen.click();
  await expect.poll(() => socket.slice()).toEqual(['down', 'up']);
});

test('manual control retries after a prolonged outage without a page reload', async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator', language: 'en' });
  h.session.capabilities = ['touch', 'screenshot'];
  await page.clock.install();
  let attempts = 0;
  await page.route('**/ios/control', route => ++attempts < 5
    ? route.fulfill({ status: 503, json: { code: 'provider_unavailable' } })
    : route.fulfill({ json: { available: true } }));
  await page.goto('/#/session/' + id);
  await expect.poll(() => attempts).toBe(1);
  for (const [index, delay] of [1000, 3000, 8000, 10_000].entries()) {
    await page.clock.fastForward(delay + 200);
    await expect.poll(() => attempts).toBe(index + 2);
  }
  await expect(page.getByRole('button', { name: 'Home', exact: true })).toBeEnabled();
});

for (const cold of [false, true]) {
  test('native iOS video resumes after ' + (cold ? 'losing its first frame' : 'an interrupted frame stream'), async ({ page }) => {
    const h = await fixture(page, { kind: 'ios-simulator', language: 'en' });
    h.session.capabilities = ['video'];
    await page.addInitScript((missFirst: boolean) => {
      const fetchResource = window.fetch;
      let streams = 0, closed = 0;
      window.fetch = function(input, init) {
        if (!String(input).endsWith('/ios/media?format=h264')) return fetchResource(input, init);
        const data = new Uint8Array(20);
        new DataView(data.buffer).setUint32(0, 0x80000008);
        data.set([0, 0, 1, 0x67, 66, 0, 30, 0], 12);
        streams++;
        if (missFirst && streams === 1) return Promise.reject(Error('Cold connection lost'));
        const drop = !missFirst && streams <= 3;
        return Promise.resolve(new Response(new ReadableStream({ start(c) {
          c.enqueue(data);
          if (drop) setTimeout(() => c.error(Error('lost connection')), 180);
        } }), { headers: { 'Content-Type': 'application/vnd.rdf.h264' } }));
      };
      class TestDecoder {
        state = 'unconfigured';
        constructor(private readonly init: VideoDecoderInit) {}
        configure() { this.state = 'configured'; }
        decode() {
          const image = document.createElement('canvas');
          image.width = 390 + streams * 2;
          image.height = 844;
          this.init.output(new VideoFrame(image, { timestamp: 0 }));
        }
        close() {
          this.state = 'closed';
          document.documentElement.dataset.closedDecoders = String(++closed);
        }
      }
      Object.defineProperty(window, 'VideoDecoder', { value: TestDecoder, configurable: true });
    }, cold);
    await page.goto('/#/session/' + id);
    await expect(page.locator('.ios-simulator-screen canvas:visible')).toHaveAttribute('width', cold ? '394' : '398');
    await expect(page.locator('html')).toHaveAttribute('data-closed-decoders', cold ? '1' : '3');
  });
}

for (const variant of [
  { width: 1440, height: 900, theme: 'light', language: 'ru', scale: 1 },
  { width: 1100, height: 768, theme: 'dark', language: 'ru', scale: 1.15 },
]) {
  test('lightweight iOS is opt-in in ' + variant.theme, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: variant.width, height: variant.height });
    const h = await fixture(page, { ...variant, kind: 'ios-simulator', supportsLightweight: true });
    await deviceControls(page);
    await page.goto('/');
    await page.locator('#page-heading-actions').getByRole('button', { name: /iOS/i }).click();
    const dialog = page.getByRole('dialog');
    const toggle = dialog.getByRole('checkbox', { name: 'Облегчённый симулятор' });
    await expect(toggle).not.toBeChecked();
    await dialog.getByText('Облегчённый симулятор', { exact: true }).click();
    await expect(toggle).toBeChecked();
    await page.evaluate(() => document.fonts.ready);
    const geometry = await dialog.locator('.simulator-profile').evaluate(root => {
      const [box, label, hint] = ['input', 'span', 'p'].map(selector => root.querySelector(selector)!.getBoundingClientRect());
      return [Math.abs(box.top + box.height / 2 - label.top - label.height / 2), Math.abs(root.getBoundingClientRect().left - box.left),
        Math.abs(hint.left + parseFloat(getComputedStyle(root.querySelector('p')!).paddingLeft) - label.left), root.scrollWidth - root.clientWidth];
    });
    for (const offset of geometry) expect(offset).toBeLessThanOrEqual(1);
    await dialog.screenshot({ path: testInfo.outputPath('profile-' + variant.theme + '.png') });
    await dialog.locator('button[type=submit]').click();
    await expect(page.locator('.ios-session')).toBeVisible();
    expect(h.resourceRequests.map(r => r.body.selector)).toEqual([
      { kind: 'ios-simulator', hostId: 'h1', deviceId: 'ios-test-slot', iosLightweight: true },
    ]);
  });
}

test('a confirmed dashboard launch requests exactly the advertised iPhone and opens native control without starting Safari', async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator' });
  Object.assign(h.session, { capabilities: ['touch', 'keys', 'rotate', 'webdriver', 'screenshot'] });
  const calls = await deviceControls(page);
  await page.goto('/');
  await page.locator('#page-heading-actions').getByRole('button', { name: /iOS/i }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('select')).toHaveValue('ios-test-slot');
  await expect(dialog.getByRole('checkbox')).toBeDisabled();
  expect(h.resourceRequests).toHaveLength(0);
  await dialog.locator('button[type=submit]').click();
  await expect(page.locator('.ios-session')).toBeVisible();
  await expect.poll(() => calls.filter(c => c.action === 'connect').length).toBe(1);
  expect(h.commands).toEqual([]);
  expect(h.resourceRequests.map(r => r.body.selector)).toEqual([{ kind: 'ios-simulator', hostId: 'h1', deviceId: 'ios-test-slot' }]);
});

for (const variant of [
  { width: 1440, height: 900, theme: 'light', language: 'en', scale: 1 },
  { width: 1100, height: 768, theme: 'dark', language: 'ar', scale: 1.15 },
]) {
  test('iOS Simulator, viewing and manual controls in ' + variant.theme, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: variant.width, height: variant.height });
    const h = await fixture(page, { ...variant, kind: 'ios-simulator' });
    Object.assign(h.session, { platform: 'ios', osVersion: '18.0', profileName: 'iPhone', capabilities: ['touch', 'keys', 'rotate', 'webdriver', 'screenshot', 'logs', 'install'] });
    const calls = await deviceControls(page);
    await page.route('**/api/sessions/' + id + '/ios/logs', route => route.fulfill({ json: { text: 'Simulator log fixture' } }));
    await page.route('**/ios/apps', route => route.fulfill({ json: { bundleIds: ['org.example.QA'] } }));
    const image = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 780; canvas.height = 1688;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#d7e8f4'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#132536'; ctx.font = '48px sans-serif'; ctx.fillText('iPhone', 48, 120);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    await page.route('**/api/sessions/' + id + '/screenshot', route =>
      route.fulfill({ contentType: 'image/png', body: Buffer.from(image, 'base64') }));
    await page.goto('/#/session/' + id);
    const screen = page.locator('.ios-simulator-screen img');
    await expect(screen).toBeVisible();
    expect(h.streams).toEqual([]);
    expect(h.commands.filter(c => c.method === 'POST')).toEqual([]);
    await expect(page.locator('.ios-simulator-screen [data-interactive]').first()).toBeVisible();
    await expect(screen).toHaveAttribute('data-interactive', 'true');
    await screen.click();
    await expect.poll(() => {
      const point = calls.find(c => c.action === 'tap');
      return point ? Math.max(Math.abs(point.x! - 390), Math.abs(point.y! - 844)) : Infinity;
    }).toBeLessThanOrEqual(4);
    const bounds = (await screen.boundingBox())!;
    await page.mouse.move(bounds.x + bounds.width * .4, bounds.y + bounds.height - 2);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width * .42, bounds.y + bounds.height * .5, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => calls.find(c => 'startX' in c)).toMatchObject({
      action: 'swipe', direction: 'up', startX: expect.closeTo(.4, 2), startY: expect.closeTo(1, 1),
      endX: expect.closeTo(.42, 2), endY: expect.closeTo(.5, 2), durationMs: expect.any(Number),
    });
    await screen.hover(); await page.mouse.wheel(0, 180);
    await expect.poll(() => calls.some(c => c.action === 'swipe' && c.direction === 'up')).toBe(true);
    await expect(page.locator('#tool-tab-ios-controls')).toHaveCount(0);
    await page.locator('#tool-tab-ios-information').click();
    await expect(page.locator('.session-heading .session-top-actions')).toHaveCount(1);
    await expect(page.locator('.session-heading .session-metadata summary')).toBeVisible();
    await expect(page.locator('.session-artifacts-disclosure')).toHaveCount(0);
    await expect(page.locator('#tool-tab-ios-artifacts')).toBeAttached();
    await expect(page.locator('.device-status .stream-fps')).toBeVisible();
    await expect(page.locator('.device-screen .stream-fps')).toHaveCount(0);
    await expect(page.locator('.browser-fullscreen')).toHaveCount(0);
    if (variant.width === 1440) {
      const tabs = page.locator('.ios-session .tool-tabs');
      const lastTab = tabs.getByRole('tab').last();
      await page.locator('#tool-tab-ios-information').press('End');
      await expect(lastTab).toHaveAttribute('aria-selected', 'true');
      const separator = page.getByRole('separator', { name: /width/i });
      const pane = page.locator('.ios-session .viewer-panel');
      const width = () => pane.evaluate(el => el.getBoundingClientRect().width);
      const initial = await width();
      const bounds = (await separator.boundingBox())!;
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width / 2 + 88, bounds.y + bounds.height / 2, { steps: 6 });
      await page.mouse.up();
      await expect.poll(width).toBeGreaterThan(initial + 75);
      await expect.poll(() => lastTab.evaluate(el => {
        const tab = el.getBoundingClientRect(), strip = el.parentElement!.getBoundingClientRect();
        return Math.max(0, tab.right - strip.right, strip.left - tab.left);
      })).toBeLessThanOrEqual(1);
      const dragged = await width();
      await separator.press('ArrowLeft');
      await expect.poll(width).toBeLessThan(dragged - 18);
      const saved = await width();
      await page.reload();
      await expect.poll(width).toBeCloseTo(saved, 0);
    }
    const rail = page.locator('.ios-session .viewer-panel .device-controls');
    const position = rail.locator('.control-group-layout button[popoverTarget], .control-group-layout button[popovertarget]').first();
    await position.click();
    await rail.locator('.device-controls-position button').nth(1).click();
    await expect(page.locator('.ios-session .viewer-panel')).toHaveAttribute('data-controls-edge', 'top');
    const railBox = await rail.boundingBox(), screenBox = await screen.boundingBox();
    expect(railBox && screenBox && railBox.y + railBox.height <= screenBox.y + 1).toBeTruthy();
    await rail.locator('button[aria-expanded]').click();
    const form = page.locator('.device-text-popover:popover-open form');
    const dimensions = await form.evaluate(el => {
      const a = el.querySelector('input')!.getBoundingClientRect(), b = el.querySelector('button')!.getBoundingClientRect();
      return { stagger: Math.abs(a.bottom - b.bottom), adjacent: Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top),
        overflow: el.scrollWidth - el.clientWidth };
    });
    expect(dimensions.overflow).toBeLessThanOrEqual(1);
    if (dimensions.adjacent) expect(dimensions.stagger).toBeLessThanOrEqual(1);
    await form.locator('input').fill('Example');
    await form.locator('input').press('Enter');
    await expect.poll(() => calls.some(c => c.action === 'text' && c.text === 'Example')).toBe(true);
    if (variant.language === 'en') {
      for (const [label, action] of [['Home','home'], ['Settings','settings']]) {
        await page.getByRole('button', { name: label, exact: true }).click();
        await expect.poll(() => calls.some(c => c.action === action)).toBe(true);
      }
      await page.getByRole('button', { name: 'Rotate screen' }).click();
      await expect.poll(() => calls.some(c => c.action === 'rotate')).toBe(true);
    }
    await page.locator('#tool-tab-ios-apps').click();
    const apps = page.locator('#tool-panel-ios-apps');
    await expect(apps.locator('select')).toHaveValue('org.example.QA');
    const forms = await apps.locator('form').evaluateAll(elements => elements.map(form => {
      const field = form.querySelector('input,select')!.getBoundingClientRect();
      const action = form.querySelector('button')!.getBoundingClientRect();
      const sameRow = field.bottom > action.top && action.bottom > field.top;
      return { overflow: form.scrollWidth - form.clientWidth, offset: sameRow ? Math.abs(field.bottom - action.bottom) : 0 };
    }));
    expect(forms.every(form => form.overflow <= 1 && form.offset <= 1)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('simulator-apps.png'), animations: 'disabled' });
    await page.locator('#tool-tab-ios-information').click();
    await expect(page.getByRole('tabpanel').filter({ has: page.getByRole('heading', { level: 2 }) })).toContainText('18.0');
    await page.locator('#tool-tab-ios-logs').click();
    const log = page.locator('.ios-device-log');
    await expect(log).toHaveText('Simulator log fixture');
    const wrap = page.locator('.ios-log-panel .log-wrap');
    await expect(wrap).toHaveAttribute('aria-pressed', 'true');
    await wrap.click();
    await expect(log).toHaveCSS('white-space', 'pre');
    await wrap.click();
    await expect(log).toHaveCSS('white-space', 'pre-wrap');
    await page.locator('[data-workspace-choice=desk]').click();
    await expect(page.locator('[data-window=tools]')).toBeVisible();
    await expect(screen).toBeVisible();
    await expect(page.locator('[data-window=device] .device-controls')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('simulator-desk.png'), animations: 'disabled' });
    await page.reload();
    await expect(page.locator('[data-window=device] .ios-simulator-screen img')).toBeVisible();
    await expect(page.locator('.ios-session .viewer-panel[data-window=device]')).toHaveAttribute('data-controls-edge', 'top');
    expect(h.android).toEqual([]); expect(h.commands).toEqual([]);
    await expect(page.locator('#tool-tab-browser-devtools')).toHaveCount(0);
  });
}

for (const launch of [
  { width: 1440, height: 900, theme: 'light', language: 'ru', scale: 1 },
  { width: 1100, height: 768, theme: 'dark', language: 'ar', scale: 1.15 },
]) {
  test('simulator boot shows the shared startup card in ' + launch.theme, async ({ page }) => {
    await page.setViewportSize(launch);
    const h = await fixture(page, { ...launch, kind: 'ios-simulator', status: 'starting' });
    let requests = 0;
    await page.route('**/ios/media', route => { requests++; return route.abort(); });
    await page.goto('/#/session/' + id);
    const card = page.locator('.session-startup-progress');
    await expect(card).toBeVisible();
    await expect(card.locator('li[aria-current=step]')).toHaveCount(1);
    await expect(card.locator('li').nth(1)).toHaveClass('is-current');
    await expect(page.locator('.browser-workspace')).toBeHidden();
    await expect(page.locator('[data-workspace-choice=desk]')).toBeHidden();
    expect(requests).toBe(0);
    const bounds = await card.evaluate(el => {
      const r = el.getBoundingClientRect();
      return { overflow: el.scrollWidth - el.clientWidth, left: r.left, right: innerWidth - r.right };
    });
    expect(bounds.overflow).toBeLessThanOrEqual(1);
    expect(Math.min(bounds.left, bounds.right)).toBeGreaterThanOrEqual(0);
    h.session.state = 'running';
    await expect(card.locator('li').nth(2)).toHaveClass('is-current');
    await expect(card.getByRole('button')).toBeVisible({timeout: 15_000});
    expect(requests).toBe(4);
    await card.getByRole('button').click();
    await expect.poll(() => requests).toBe(5);
    await expect(page.locator('.browser-workspace')).toBeHidden();
    expect(h.resourceRequests).toHaveLength(0);
  });
}

test('a short burst of dependent H264 frames is decoded through the last picture', async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator', language: 'en' });
  h.session.capabilities = ['video'];
  await page.addInitScript(() => {
    const fetchResource = window.fetch;
    window.fetch = function(input, init) {
      if (!String(input).endsWith('/ios/media?format=h264')) return fetchResource(input, init);
      const bytes = new Uint8Array(12 * 20);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < 12; i++) {
        view.setUint32(i * 20, i === 0 ? 0x80000008 : 8);
        view.setFloat64(i * 20 + 4, i * 16667);
        bytes.set([0, 0, 1, i === 0 ? 0x67 : 0x41, 66, 0, 30, 0], i * 20 + 12);
      }
      return Promise.resolve(new Response(new ReadableStream({ start(c) { c.enqueue(bytes); } }),
        { headers: { 'Content-Type': 'application/vnd.rdf.h264' } }));
    };
    class BurstDecoder {
      state = 'unconfigured'; decodeQueueSize = 0;
      configure() { this.state = 'configured'; }
      decode(chunk: EncodedVideoChunk) {
        this.decodeQueueSize++;
        document.documentElement.dataset.lastDecodedInput = String(chunk.timestamp);
      }
      close() { this.state = 'closed'; }
    }
    Object.defineProperty(window, 'VideoDecoder', { value: BurstDecoder, configurable: true });
  });
  await page.goto('/#/session/' + id);
  await expect(page.locator('html')).toHaveAttribute('data-last-decoded-input', String(11 * 16667));
});

test('a slow first video frame falls back to fresh simulator screenshots that accept input', async ({page}) => {
  const h = await fixture(page, {kind: 'ios-simulator', language: 'en'});
  h.session.capabilities = ['video', 'touch', 'screenshot'];
  const calls = await deviceControls(page);
  await page.route('**/ios/media', route => route.abort());
  let snapshots = 0;
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 100; canvas.height = 200;
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.route('**/screenshot?frame=*', route => {
    snapshots++;
    return route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') });
  });
  await page.goto('/#/session/' + id);
  const preview = page.locator('.ios-simulator-screen img');
  await expect(page.locator('.session-startup-progress')).toBeVisible();
  await expect(preview).toBeVisible({timeout: 10000});
  await expect(page.locator('.session-startup-progress')).toHaveCount(0);
  await expect(page.locator('.ios-simulator-screen [data-interactive]').first()).toBeVisible();
  await expect(preview).toHaveAttribute('data-interactive', 'true');
  await preview.click();
  await expect.poll(() => calls.some(c => c.action === 'tap')).toBe(true);
  await expect.poll(() => snapshots).toBeGreaterThan(1);
});

test('opening an iOS session with view permission alone never requests control', async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator', language: 'en', permissions: ['sessions.view'] });
  h.session.capabilities = ['touch', 'screenshot'];
  const calls = await deviceControls(page);
  await page.goto('/#/session/' + id);
  await expect(page.getByRole('status').filter({ hasText: 'Read-only viewing' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
  expect(calls).toEqual([]);
});

test('opening an iOS session under automation leaves its input untouched', async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator', language: 'en' });
  h.session.capabilities = ['touch', 'screenshot'];
  const calls: string[] = [];
  await page.route('**/ios/control', route => {
    calls.push(route.request().postDataJSON().action);
    return route.fulfill({ status: 409, json: { code: 'device_busy' } });
  });
  await page.goto('/#/session/' + id);
  await expect(page.getByRole('status').filter({ hasText: 'automation' })).toContainText('automation');
  await expect(page.getByRole('button', { name: 'Home', exact: true })).toBeDisabled();
  expect(calls).toEqual(['connect']);
});

test('the session connects on open and retains only a first drag that is still held', async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator', language: 'en' });
  h.session.capabilities = ['touch', 'screenshot'];
  const calls: string[] = [];
  let accept!: () => void;
  await page.route('**/ios/control', async route => {
    const event = route.request().postDataJSON();
    calls.push(event.phase || event.action);
    if (event.action === 'connect') await new Promise<void>(resolve => { accept = resolve; });
    await route.fulfill({ json: { available: true, preciseSwipe: true, liveTouch: true } });
  });
  await page.route('**/screenshot', route => route.fulfill({ contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"></svg>' }));
  for (const keepHeld of [false, true]) {
    calls.length = 0;
    await page.goto('/#/session/' + id);
    const screen = page.locator('.ios-simulator-screen img');
    await expect.poll(() => calls.slice()).toEqual(['connect']);
    await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
    await screen.hover();
    const box = (await screen.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * .7, box.y + box.height * .5);
    if (!keepHeld) await page.mouse.up();
    accept();
    await expect(screen).toHaveAttribute('data-interactive', 'true');
    if (keepHeld) {
      await expect.poll(() => calls.slice()).toEqual(['connect', 'down', 'move']);
      await page.mouse.up();
      await expect.poll(() => calls.at(-1)).toBe('up');
    } else {
      expect(calls).toEqual(['connect']);
      await page.goto('about:blank');
    }
  }
});

for (const landscape of [false, true]) test(`a live drag sends motion while held and releases before the next finger in ${landscape ? 'landscape' : 'portrait'}`, async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator', language: 'en' });
  h.session.capabilities = ['touch', 'screenshot'];
  const phases: string[] = [];
  const positions: number[] = [];
  const starts: boolean[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/ios/control', async route => {
    const event = route.request().postDataJSON();
    if (event.action === 'touch') {
      phases.push(event.phase);
      if (event.phase === 'down') starts.push(event.landscape ?? false);
      positions.push(event.x);
      if (event.phase === 'move') await gate;
    }
    await route.fulfill({ json: { available: true, liveTouch: true } });
  });
  const image = await page.evaluate(wide => {
    const canvas = document.createElement('canvas');
    canvas.width = wide ? 844 : 390; canvas.height = wide ? 390 : 844;
    return canvas.toDataURL('image/png').split(',')[1];
  }, landscape);
  await page.route('**/screenshot', route => route.fulfill({ contentType: 'image/png', body: Buffer.from(image, 'base64') }));
  await page.goto('/#/session/' + id);
  const screen = page.locator('.ios-simulator-screen img');
  await expect(page.locator('.ios-simulator-screen [data-interactive]').first()).toBeVisible();
  await expect(screen).toHaveAttribute('data-interactive', 'true');
  await screen.hover(); await page.mouse.down();
  await expect.poll(() => phases.slice()).toEqual(['down']);
  expect(starts).toEqual([landscape]);
  const rect = (await screen.boundingBox())!;
  await page.mouse.move(rect.x + rect.width * .7, rect.y + rect.height / 2);
  await expect.poll(() => phases.slice()).toEqual(['down', 'move']);
  await page.mouse.move(rect.x + rect.width * .3, rect.y + rect.height / 2, { steps: 6 });
  await page.mouse.up(); await page.mouse.down(); await page.mouse.up();
  release();
  await expect.poll(() => phases.slice()).toEqual(['down', 'move', 'up', 'down', 'up']);
  await page.mouse.down();
  await expect.poll(() => phases.at(-1)).toBe('down');
  await page.mouse.move(rect.x + rect.width * .6, rect.y + rect.height / 2);
  await expect.poll(() => positions.at(-1)).toBeCloseTo(.6, 2);
  const beforeHold = phases.length;
  await expect.poll(() => phases.length, { timeout: 2500 }).toBeGreaterThan(beforeHold);
  expect(phases.at(-1)).toBe('move');
  expect(positions.at(-1)).toBeCloseTo(.6, 2);
  await page.mouse.up();
  await expect.poll(() => phases.at(-1)).toBe('up');
});

for (const stale of [false, true]) test(stale ? 'delayed iOS input expires before it reaches a changed screen' : 'a slow swipe keeps the control rail available and queues subsequent input in order', async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator', language: 'en' });
  h.session.capabilities = ['touch', 'rotate', 'screenshot'];
  const received: string[] = [];
  let releaseSwipe!: () => void;
  const slowSwipe = new Promise<void>(resolve => { releaseSwipe = resolve; });
  await page.route('**/ios/control', async route => {
    const { action, direction } = route.request().postDataJSON();
    received.push(direction || action);
    if (action === 'swipe') await slowSwipe;
    await route.fulfill({ json: { available: true } });
  });
  const image = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 390; canvas.height = 844;
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.route('**/screenshot', route => route.fulfill({ contentType: 'image/png', body: Buffer.from(image, 'base64') }));
  await page.goto('/#/session/' + id);
  const screen = page.locator('.ios-simulator-screen img');
  await expect(page.locator('.ios-simulator-screen [data-interactive]').first()).toBeVisible();
  await expect(screen).toHaveAttribute('data-interactive', 'true');
  const box = (await screen.boundingBox())!;
  await page.mouse.move(box.x + box.width * .75, box.y + box.height * .5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * .25, box.y + box.height * .5, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => received).toEqual(['connect', 'left']);
  const home = page.getByRole('button', { name: 'Home', exact: true });
  await expect(home).toBeEnabled();
  await home.click();
  await screen.click();
  await page.getByRole('button', { name: 'Rotate screen' }).click();
  expect(received).toEqual(['connect', 'left']);
  if (stale) await page.waitForTimeout(1650);
  const completed = page.waitForResponse(r => r.url().endsWith('/ios/control') && r.request().postDataJSON().action === 'swipe');
  releaseSwipe();
  await completed;
  if (stale) {
    await home.click();
    await expect.poll(() => received).toEqual(['connect', 'left', 'home']);
  } else {
    await expect.poll(() => received).toEqual(['connect', 'left', 'home', 'tap', 'rotate']);
  }
});

test('live simulator screen decodes media, toggles sound, and installs then launches a selected app', async ({ page }) => {
  const sample = spawnSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=size=128x192:rate=15',
    '-f','lavfi','-i','sine=frequency=330','-t','24','-c:v','libx264','-preset','ultrafast','-g','8','-bf','0',
    '-c:a','aac','-movflags','empty_moov+default_base_moof+frag_keyframe','-f','mp4','pipe:1'], { maxBuffer: 8 * 1024 * 1024 });
  test.skip((sample.error as NodeJS.ErrnoException)?.code === 'ENOENT', 'Local media fixture requires FFmpeg');
  expect(sample.status, sample.stderr?.toString()).toBe(0);
  const h = await fixture(page, { kind: 'ios-simulator', language: 'en', theme: 'light' });
  Object.assign(h.session, { capabilities: ['touch','video','audio','install','screenshot','webdriver'] });
  const calls = await deviceControls(page);
  const snapshots: string[] = [], installed: Buffer[] = [], launched: string[] = [];
  let mediaRequests = 0;
  // A second viewer gets the original init segment and joins on a later keyframe.
  const movie = sample.stdout;
  const fragments: number[] = [];
  for (let offset = 0; offset + 8 <= movie.length;) {
    const size = movie.readUInt32BE(offset);
    if (size < 8 || size > movie.length - offset) break;
    if (movie.toString('ascii', offset + 4, offset + 8) === 'moof') fragments.push(offset);
    offset += size;
  }
  expect(fragments.length).toBeGreaterThan(5);
  const lateJoin = Buffer.concat([movie.subarray(0, fragments[0]), movie.subarray(fragments[5])]);
  let releaseMedia!: () => void;
  const firstFrame = new Promise<void>(resolve => { releaseMedia = resolve; });
  await page.route('**/ios/media', async route => {
    mediaRequests++;
    await firstFrame;
    await route.fulfill({ contentType: 'video/mp4', body: mediaRequests === 1 ? lateJoin : movie });
  });
  await page.route('**/screenshot', route => { snapshots.push(route.request().url()); return route.abort(); });
  await page.route('**/ios/apps', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { bundleIds: [] } });
    installed.push(route.request().postDataBuffer()!);
    return route.fulfill({ status: 201, json: { bundleId: 'org.example.QA' } });
  });
  await page.route('**/ios/apps/launch', route => {
    launched.push(route.request().postDataJSON().bundleId); return route.fulfill({ json: { bundleId: 'org.example.QA' } });
  });
  await page.goto('/#/session/' + id);
  await expect(page.locator('.session-startup-progress')).toBeVisible();
  releaseMedia();
  const player = page.locator('.ios-simulator-screen video');
  await expect.poll(() => player.evaluate(el => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(0.1);
  await expect(page.locator('.session-startup-progress')).toHaveCount(0);
  expect(await player.evaluate(el => (el as HTMLVideoElement).videoWidth)).toBe(128);
  await expect(player).toHaveAttribute('src', /^blob:/);
  expect(mediaRequests).toBe(1);
  expect(await player.evaluate(el => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(1);
  const interrupted = mediaRequests;
  await player.dispatchEvent('ended');
  await expect.poll(() => mediaRequests).toBeGreaterThan(interrupted);
  await expect(player).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => player.evaluate(el => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(0.1);
  const previous = mediaRequests;
  await player.dispatchEvent('error');
  await expect.poll(() => mediaRequests).toBeGreaterThan(previous);
  await expect(player).toHaveAttribute('src', /\/ios\/media$/);
  await expect.poll(() => player.evaluate(el => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(0.25);
  await expect(page.locator('.session-startup-progress')).toHaveCount(0);
  const sound = page.getByRole('button', { name: /allow stream audio/i });
  await sound.click();
  await expect(player).toHaveJSProperty('muted', false);
  await expect(page.locator('.ios-simulator-screen [data-interactive]').first()).toBeVisible();
  await player.click();
  await expect.poll(() => calls.some(c => c.action === 'tap')).toBe(true);
  await page.locator('#tool-tab-ios-apps').click();
  const panel = page.locator('#tool-panel-ios-apps');
  await panel.locator('input[type=file]').setInputFiles({ name: 'QA.zip', mimeType: 'application/zip', buffer: Buffer.from('archive fixture') });
  await expect(panel.locator('.device-archive-picker')).toHaveText('QA.zip');
  await panel.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(panel.locator('.device-archive-picker')).not.toHaveText('QA.zip');
  await expect(panel.locator('select')).toHaveValue('org.example.QA');
  await panel.getByRole('button', { name: 'Launch', exact: true }).click();
  await expect.poll(() => launched).toEqual(['org.example.QA']);
  expect(installed.map(b => b.toString())).toEqual(['archive fixture']);
  expect(snapshots).toEqual([]); expect(h.commands).toEqual([]);
  const diffs = await panel.locator('form').evaluateAll(forms => forms.map(form => {
    const field = form.querySelector('input,select')!.getBoundingClientRect();
    const button = form.querySelector('button')!.getBoundingClientRect();
    return field.top < button.bottom && field.bottom > button.top ? Math.abs(field.bottom - button.bottom) : 0;
  }));
  expect(diffs.every(n => n <= 1)).toBe(true);
});

for (const variant of [
  { width: 1440, height: 900, theme: 'light', language: 'en', scale: 1 },
  { width: 1100, height: 768, theme: 'dark', language: 'ar', scale: 1.15 },
]) {
  test('native diagnostics select a locator and symbolicate a crash in ' + variant.theme, async ({ page, context }, testInfo) => {
    await page.setViewportSize({ width: variant.width, height: variant.height });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const h = await fixture(page, { ...variant, kind: 'ios-simulator' });
    Object.assign(h.session, { capabilities: ['touch', 'ui', 'crash-reports'] });
    await deviceControls(page);
    const xml = '<AppiumAUT><XCUIElementTypeApplication name="Example"><XCUIElementTypeButton name="done"/><XCUIElementTypeButton name="A &quot;B&quot; &apos;C&apos;"/><XCUIElementTypeButton name="A &quot;B&quot; &apos;C&apos;" x="77"/></XCUIElementTypeApplication></AppiumAUT>';
    const incident = '3ea0b063-6b48-44da-9602-f010205b19f2';
    const report = { incident, bundleId:'org.example.QA', when:'2026-12-01T10:00:00Z', thread:0, exception:'EXC_CRASH' };
    const frames = [{ image:'Example', uuid:incident, arch:'arm64', address:4128, base:4096, offset:32, symbol:'' }];
    await page.route('**/ios/inspector', route => route.fulfill({ json:{ xml } }));
    await page.route('**/ios/crashes', route => route.fulfill({ json:{ reports:[report] } }));
    await page.route('**/ios/crashes/' + incident, route => route.fulfill({ json:{ ...report, frames } }));
    await page.route('**/ios/crashes/' + incident + '/symbolicate', route => {
      expect(route.request().postDataBuffer()?.toString()).toBe('fixture');
      return route.fulfill({ json:{ ...report, matched:true, resolved:1, frames:[{ ...frames[0], symbol:'Example.crash() (Example.swift:42)' }] } });
    });
    await page.goto('/#/session/' + id);
    await page.locator('#tool-tab-ios-inspector').click();
    const inspector = page.locator('#tool-panel-ios-inspector');
    const capture = inspector.locator('.ios-diagnostic-actions button');
    await expect(capture).toBeEnabled();
    await capture.click();
    await inspector.getByRole('button', { name: /Button done/ }).click();
    await inspector.locator('.ios-locator button').first().click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('driver.find_element("accessibility id", "done")');
    await inspector.getByRole('searchbox').fill('"B"');
    await inspector.locator('.ios-node').last().click();
    await expect(inspector.locator('.ios-locator')).toHaveCount(1);
    await inspector.locator('.ios-locator button').click();
    const snippet = await page.evaluate(() => navigator.clipboard.readText());
    const [strategy, xpath] = JSON.parse('[' + snippet.slice('driver.find_element('.length, -1) + ']') as [string,string];
    expect(strategy).toBe('xpath');
    expect(await page.evaluate(({ xml, xpath }) => {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      return (doc.evaluate(xpath, doc, null, XPathResult.FIRST_ORDERED_NODE_TYPE).singleNodeValue as Element)?.getAttribute('x');
    }, { xml, xpath })).toBe('77');
    await inspector.screenshot({path:testInfo.outputPath('inspector.png')});
    await page.locator('#tool-tab-ios-crashes').click();
    const crashes = page.locator('#tool-panel-ios-crashes');
    await crashes.locator('.ios-diagnostic-actions button').first().click();
    await crashes.getByRole('button', { name: /org.example.QA/ }).click();
    await crashes.locator('input[type=file]').setInputFiles({ name:'Example.dSYM.zip', mimeType:'application/zip', buffer:Buffer.from('fixture') });
    const dimensions = await crashes.locator('form').evaluate(el => {
      const a = el.querySelector('input')!.getBoundingClientRect(), b = el.querySelector('button')!.getBoundingClientRect();
      return { overflow: el.scrollWidth-el.clientWidth, offset: a.bottom > b.top && b.bottom > a.top ? Math.abs(a.bottom-b.bottom) : 0 };
    });
    expect(dimensions.overflow).toBeLessThanOrEqual(1); expect(dimensions.offset).toBeLessThanOrEqual(1);
    await crashes.locator('form button').click();
    await expect(crashes.locator('pre')).toContainText('Example.swift:42');
    await crashes.screenshot({path:testInfo.outputPath('crashes.png')});
    expect(h.commands).toEqual([]); expect(h.android).toEqual([]);
  });
}
