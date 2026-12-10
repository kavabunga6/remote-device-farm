import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fixture, id } from './browser-session-fixture';

async function deviceControls(page: Page) {
  const calls: { action: string; x?: number; y?: number; direction?: string; text?: string }[] = [];
  await page.route('**/api/sessions/' + id + '/ios/control', route => {
    calls.push(route.request().postDataJSON());
    return route.fulfill({ json: { available: true } });
  });
  return calls;
}

test('a confirmed dashboard launch requests exactly the advertised iPhone and opens native control without starting Safari', async ({ page }) => {
  const h = await fixture(page, { kind: 'ios-simulator' });
  Object.assign(h.session, { capabilities: ['touch', 'keys', 'rotate', 'webdriver', 'screenshot'] });
  const calls = await deviceControls(page);
  await page.goto('/');
  await page.locator('#page-heading-actions').getByRole('button', { name: /iOS/i }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('select')).toHaveValue('ios-test-slot');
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
    await page.locator('.ios-connect').click();
    await expect(screen).toHaveAttribute('data-interactive', 'true');
    await screen.click();
    await expect.poll(() => {
      const point = calls.find(c => c.action === 'tap');
      return point ? Math.max(Math.abs(point.x! - 390), Math.abs(point.y! - 844)) : Infinity;
    }).toBeLessThanOrEqual(4);
    await screen.hover(); await page.mouse.wheel(0, 180);
    await expect.poll(() => calls.some(c => c.action === 'swipe' && c.direction === 'up')).toBe(true);
    await expect(page.locator('#tool-tab-ios-controls')).toHaveCount(0);
    await page.locator('#tool-tab-ios-information').click();
    const rail = page.locator('.ios-device-view .device-controls');
    const position = rail.locator('.control-group-layout button[popoverTarget], .control-group-layout button[popovertarget]').first();
    await position.click();
    await rail.locator('.device-controls-position button').nth(1).click();
    await expect(page.locator('.ios-device-view')).toHaveAttribute('data-controls-edge', 'top');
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
    await expect(page.locator('.ios-session-info')).toContainText('18.0');
    await page.locator('#tool-tab-ios-logs').click();
    await expect(page.locator('.ios-device-log')).toHaveText('Simulator log fixture');
    await page.locator('[data-workspace-choice=desk]').click();
    await expect(page.locator('[data-window=tools]')).toBeVisible();
    await expect(screen).toBeVisible();
    await expect(page.locator('[data-window=device] .device-controls')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('simulator-desk.png'), animations: 'disabled' });
    await page.reload();
    await expect(page.locator('[data-window=device] .ios-simulator-screen img')).toBeVisible();
    await expect(page.locator('[data-window=device] .ios-device-view')).toHaveAttribute('data-controls-edge', 'top');
    expect(h.android).toEqual([]); expect(h.commands).toEqual([]);
    await expect(page.locator('#tool-tab-browser-devtools')).toHaveCount(0);
  });
}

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
  await page.route('**/ios/media', route => route.fulfill({ contentType: 'video/mp4', body: sample.stdout }));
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
  const player = page.locator('.ios-simulator-screen video');
  await expect.poll(() => player.evaluate(el => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(0.1);
  expect(await player.evaluate(el => (el as HTMLVideoElement).videoWidth)).toBe(128);
  const sound = page.getByRole('button', { name: /allow stream audio/i });
  await sound.click();
  await expect(player).toHaveJSProperty('muted', false);
  await page.locator('.ios-connect').click();
  await player.click();
  await expect.poll(() => calls.some(c => c.action === 'tap')).toBe(true);
  await page.locator('#tool-tab-ios-apps').click();
  const panel = page.locator('#tool-panel-ios-apps');
  await panel.locator('input[type=file]').setInputFiles({ name: 'QA.zip', mimeType: 'application/zip', buffer: Buffer.from('archive fixture') });
  await panel.getByRole('button', { name: 'Install', exact: true }).click();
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
    await expect(capture).toBeDisabled();
    await page.locator('.ios-connect').click();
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
