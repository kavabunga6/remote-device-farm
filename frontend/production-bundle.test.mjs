import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { build } from 'vite';
import { chromium, expect } from '@playwright/test';
import mockApi from './dev/mock-api.mjs';

async function toolControlMetrics(page) {
  const snapshots = [];
  for (const id of ['browser-controls', 'browser-webdriver']) {
    await page.locator('#tool-tab-' + id).click();
    const panel = page.locator('#tool-panel-' + id); await expect(panel.locator('input')).toBeVisible();
    snapshots.push(await panel.evaluate(element => {
      const input = element.querySelector('input'), style = getComputedStyle(input), rect = input.getBoundingClientRect();
      const mismatches = [];
      for (const selector of ['.browser-text', '.browser-endpoint', '.browser-screen-controls']) {
        const controls = [...element.querySelectorAll(selector + ' input,' + selector + ' button')].map(control => control.getBoundingClientRect());
        for (let i = 0; i < controls.length; i++) for (const next of controls.slice(i + 1)) {
          const current = controls[i];
          if (Math.min(current.bottom, next.bottom) - Math.max(current.top, next.top) > 1)
            mismatches.push(Math.abs(current.top - next.top), Math.abs(current.bottom - next.bottom));
        }
      }
      return { input: { height: rect.height, border: parseFloat(style.borderTopWidth), borderStyle: style.borderTopStyle,
        radius: parseFloat(style.borderTopLeftRadius), padding: parseFloat(style.paddingInlineStart) }, mismatches };
    }));
  }
  return { inputs: snapshots.map(value => value.input), mismatches: snapshots.flatMap(value => value.mismatches) };
}

test('production chunks render and stay lazy in desktop/light and mobile/dark Chromium', { timeout: 180_000 }, async t => {
  const mock = mockApi();
  const androidStreamMock = mock.transformIndexHtml()[0].children;
  const { output } = await build({ configFile: 'vite.config.ts', configLoader: 'runner', build: { write: false }, logLevel: 'silent', plugins: [{ ...mock, transformIndexHtml: () => [] }] });
  const files = new Map(output.map(item => ['/' + item.fileName, item.type === 'chunk' ? item.code : item.source]));
  assert.equal(String(files.get('/index.html')).includes('window.WebSocket'), false, 'browser bundle has no injected Android socket mock');
  const chunks = output.filter(item => item.type === 'chunk');
  const feature = name => {
    const chunk = chunks.find(item => Object.keys(item.modules).some(id => id.replaceAll('\\', '/').endsWith('/' + name + '.tsx')));
    assert.ok(chunk, `emitted ${name} chunk`);
    return '/' + chunk.fileName;
  };
  const initial = new Set();
  const visit = chunk => {
    if (initial.has('/' + chunk.fileName)) return;
    initial.add('/' + chunk.fileName);
    chunk.imports.forEach(id => visit(chunks.find(item => item.fileName === id)));
  };
  chunks.filter(item => item.isEntry).forEach(visit);
  const deferred = ['SessionPage', 'SessionView', 'BrowserSessionView', 'IosSessionView', 'TokenManager', 'AdminWorkspace', 'AdminTools', 'NetworkPanel', 'WebViewsPanel', 'CreateSessionModal', 'ResourceRequestModal'];
  for (const name of deferred) assert.ok(!initial.has(feature(name)), `${name} excluded from static entry graph`);
  let api;
  mock.configureServer({ middlewares: { use(prefix, handler) { assert.equal(prefix, '/api'); api = handler; } } });
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff' };
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/api' || path.startsWith('/api/')) { req.url = req.url.slice(4) || '/'; return api(req, res); }
    const body = files.get(path === '/' ? '/index.html' : path);
    res.writeHead(body === undefined ? 404 : 200, { 'Content-Type': mime[path === '/' ? '.html' : path.slice(path.lastIndexOf('.'))] || 'application/octet-stream' });
    res.end(body);
  });
  let browser;
  t.after(async () => {
    try { await browser?.close(); }
    finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  for (const [width, height, colorScheme] of [[1440, 1000, 'light'], [390, 844, 'dark'], [2560, 1440, 'dark']]) {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme, serviceWorkers: 'block' });
    try {
      const errors = [], loaded = new Set(), unexpected = [];
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        unexpected.push(route.request().url());
        return route.abort();
      });
      await context.addInitScript(() => localStorage.setItem('rdf.language', 'en'));
      // Exercise the real compiled viewer transport with modeled codec output.
      await context.addInitScript(() => {
        class Decoder {
          state = 'unconfigured'; decodeQueueSize = 0;
          constructor(callbacks) { this.callbacks = callbacks; }
          configure() { this.state = 'configured'; }
          decode(chunk) {
            const canvas = document.createElement('canvas'); canvas.width = 1280; canvas.height = 720;
            canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height);
            this.callbacks.output(new VideoFrame(canvas, { timestamp: chunk.timestamp }));
          }
          reset() { this.state = 'unconfigured'; }
          close() { this.state = 'closed'; }
        }
        Object.defineProperty(window, 'VideoDecoder', { value: Decoder, configurable: true });
      });
      const page = await context.newPage();
      const browserId = 'bdb00000-1111-2222-3333-444444444444';
      let streamOpened = false;
      await page.routeWebSocket(`**/api/sessions/${browserId}/stream`, socket => {
        streamOpened = true;
        socket.onMessage(raw => {
          const message = JSON.parse(String(raw));
          if (message.type === 'ping') socket.send(JSON.stringify({ type: 'pong', id: message.id, serverTime: Date.now() }));
          if (message.type === 'request-keyframe') {
            socket.send(JSON.stringify({ type: 'video-config', codec: 'h264', data: 'AAAAAWdCwB4AAAAA', width: 1280, height: 720 }));
            socket.send(JSON.stringify({ type: 'video-frame', data: 'AAAAAWUAAA==', keyframe: true, timestamp: 1000000 }));
          }
        });
      });
      page.setDefaultTimeout(10_000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('response', response => {
        const path = new URL(response.url()).pathname;
        if (files.has(path)) {
          if (response.status() !== 200) errors.push(`${response.status()} ${path}`);
          loaded.add(path);
        }
      });
      await page.route('**/api/hosts', async route => {
        const { hosts, enabledPlatforms } = await (await route.fetch()).json();
        const host = hosts.find(item => item.id === 'h1');
        assert.ok(host);
        host.providers = [{ kind: 'emulator', platform: 'android', status: 'ready' },
          { kind: 'browser', platform: 'web', status: 'ready' }];
        host.devices = [{ id: 'chromium-slot', kind: 'browser', platform: 'web', model: 'Chromium', state: 'busy' }];
        await route.fulfill({ json: { hosts, enabledPlatforms } });
      });
      await page.goto(origin + '/#/overview');
      await expect(page.locator('.overview-sessions')).toBeVisible();
      await expect(page.locator('.session-card').first()).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-effective-theme', colorScheme);
      for (const name of deferred) assert.ok(!loaded.has(feature(name)), `${name} not fetched on overview`);
      await page.route('**/api/resources', route => route.fulfill({ json: { resources: [{
        id: 'production-browser', kind: 'browser', platform: 'web', hostId: 'h1', deviceId: 'chromium-slot',
        name: 'Chromium', browserName: 'chromium', browserVersion: '130', browserProfile: 'managed',
        state: 'busy', capabilities: ['webdriver'], selector: { kind: 'browser', hostId: 'h1', deviceId: 'chromium-slot' },
      }], nextCursor: null, truncated: false } }));
      const requests = []; let waitingRequest;
      await page.route('**/api/resource-requests', route => {
        if (route.request().method() === 'GET') return route.fulfill({ json: { requests: waitingRequest ? [waitingRequest] : [] } });
        assert.equal(route.request().method(), 'POST'); requests.push(route.request().postDataJSON());
        assert.ok(route.request().headers()['idempotency-key']);
        waitingRequest = { id: 'bdb00000-1111-2222-3333-555555555555', selector: requests.at(-1).selector, resourceKind: 'browser',
          state: 'waiting', position: 1, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
        return route.fulfill({ json: { request: waitingRequest } });
      });
      await page.getByRole('button', { name: 'Browser', exact: true }).click();
      const requestModal = page.getByRole('dialog', { name: 'Browser', exact: true });
      await expect(requestModal.getByRole('combobox', { name: 'Browser engine' })).toHaveValue('chromium');
      assert.deepEqual(requests, []);
      await requestModal.getByRole('button', { name: 'Launch', exact: true }).click();
      await expect(requestModal).toContainText('Queue position: 1');
      await expect(requestModal.locator('select')).toHaveCount(0);
      assert.deepEqual(requests, [{ selector: { kind: 'browser', browserName: 'chromium', browserVersion: '130', browserProfile: 'managed' } }]);
      await page.evaluate(() => document.fonts.ready);
      const requestStyle = await requestModal.evaluate(element => ({
        width: element.getBoundingClientRect().width,
        backdrop: getComputedStyle(element.parentElement).position,
        header: getComputedStyle(element.querySelector('.modal-top')).display,
        footer: getComputedStyle(element.querySelector('.device-request-footer')).display,
        title: parseFloat(getComputedStyle(element.querySelector('h2')).fontSize),
      }));
      assert.equal(requestStyle.backdrop, 'fixed');
      assert.equal(requestStyle.header, 'flex');
      assert.ok(['flex', 'grid'].includes(requestStyle.footer));
      assert.ok(requestStyle.title >= 20);
      assert.ok(requestStyle.width > Math.min(500, width - 48) && requestStyle.width <= width);
      assert.ok(loaded.has(feature('ResourceRequestModal')));
      assert.ok(!loaded.has(feature('CreateSessionModal')), 'Browser request CSS renders before any Android modal is loaded');
      await page.keyboard.press('Escape');
      await expect(requestModal).toHaveCount(0);
      const browserCommands = [];
      await page.route(`**/api/sessions/${browserId}`, route => route.fulfill({ json: { session: {
        id: browserId, ownerId: 'u1', hostId: 'h1', profileId: '', deviceKind: 'browser',
        capabilities: ['webdriver', 'video'], state: 'running', createdAt: new Date().toISOString(),
      } } }));
      await page.route(`**/api/sessions/${browserId}/webdriver/**`, route => {
        browserCommands.push(route.request().url()); return route.abort();
      });
      await page.evaluate(id => { location.hash = '/session/' + id; }, browserId);
      await expect(page.locator('.browser-session')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeEnabled();
      await expect(page.locator('.browser-session')).toContainText('Live video');
      await expect(page.locator('.browser-video')).toBeDisabled();
      await expect(page.locator('.browser-navigation,.browser-address,.browser-go')).toHaveCount(0);
      await expect(page.getByRole('textbox', { name: 'Page address', exact: true })).toHaveCount(0);
      for (const name of ['Back', 'Forward', 'Reload page', 'Go']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
      const screenFit = await page.locator('.browser-screen').evaluate(element => {
        const canvas = element.querySelector('canvas').getBoundingClientRect();
        const style = getComputedStyle(element), toolbars = [...element.querySelectorAll(':scope > .browser-toolbar,:scope > .browser-viewer-toolbar')];
        const availableWidth = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const availableHeight = element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
          - toolbars.reduce((height, toolbar) => height + toolbar.getBoundingClientRect().height, 0);
        const secondary = document.querySelector('.browser-tools').getBoundingClientRect();
        return { width: canvas.width, height: canvas.height, bottom: canvas.bottom, viewportHeight: innerHeight,
          screenWidth: element.getBoundingClientRect().width, screenRight: element.getBoundingClientRect().right,
          secondaryWidth: secondary.width, secondaryLeft: secondary.left, feasibleWidth: Math.min(availableWidth, availableHeight * 16 / 9) };
      });
      assert.ok(Math.abs(screenFit.width / screenFit.height - 16 / 9) < .01, 'production video preserves its aspect');
      if (width >= 1024) {
        assert.ok(screenFit.bottom <= height + 1, 'screen fits the available initial viewport');
        assert.ok(Math.abs(screenFit.width - screenFit.feasibleWidth) <= 3, 'screen uses the feasible stage width and height');
        assert.ok(screenFit.screenWidth > screenFit.secondaryWidth, 'the browser gets more width than secondary tools');
        assert.ok(screenFit.screenRight <= screenFit.secondaryLeft + 1, 'secondary tools stay beside the screen without overlap');
      }
      if (width === 2560 && screenFit.feasibleWidth > 1280) assert.ok(screenFit.width > 1280, 'large production viewer has no native-pixel width cap');
      const metrics = await toolControlMetrics(page);
      const viewerStyle = await page.locator('.browser-session').evaluate(element => {
        const video = element.querySelector('.browser-video'), canvas = video.querySelector('canvas');
        const mismatches = [];
        for (const selector of ['.browser-toolbar']) {
          const controls = [...element.querySelectorAll(selector + ' input,' + selector + ' button')].map(control => control.getBoundingClientRect());
          for (let index = 0; index < controls.length; index++) for (const next of controls.slice(index + 1)) {
            const current = controls[index];
            if (Math.min(current.bottom, next.bottom) - Math.max(current.top, next.top) > 1) mismatches.push(Math.abs(current.top - next.top), Math.abs(current.bottom - next.bottom));
          }
        }
        return { videoOpacity: getComputedStyle(video).opacity, canvasOpacity: getComputedStyle(canvas).opacity,
          canvasHeight: canvas.getBoundingClientRect().height,
          videoFilter: getComputedStyle(video).filter,
          headingRem: parseFloat(getComputedStyle(element.querySelector('h1')).fontSize) / parseFloat(getComputedStyle(document.documentElement).fontSize),
          overflow: document.documentElement.scrollWidth - innerWidth, right: element.getBoundingClientRect().right, mismatches };
      });
      assert.equal(viewerStyle.videoOpacity, '1', 'disabled read-only video stays opaque in production');
      assert.equal(viewerStyle.canvasOpacity, '1'); assert.equal(viewerStyle.videoFilter, 'none');
      assert.ok(viewerStyle.canvasHeight > 0, 'opening secondary tools cannot collapse the production picture');
      assert.ok(viewerStyle.headingRem <= 2); assert.ok(viewerStyle.overflow <= 1); assert.ok(viewerStyle.right <= width);
      for (const delta of [...viewerStyle.mismatches, ...metrics.mismatches]) assert.ok(delta <= 1, 'controls in the same visual row align');
      assert.equal(metrics.inputs.length, 2);
      for (const input of metrics.inputs) {
        assert.ok(input.border >= 1 && input.borderStyle === 'solid' && input.radius >= 6 && input.padding >= 10 && input.height >= 40,
          'browser input styling is available before Android chunks');
      }
      assert.ok(loaded.has(feature('SessionPage')));
      assert.ok(loaded.has(feature('BrowserSessionView')));
      assert.ok(!loaded.has(feature('IosSessionView')), 'desktop browser sessions never load the iOS controller');
      assert.ok(!loaded.has(feature('SessionView')), 'browser route never fetches Android viewer');
      assert.ok(!loaded.has(feature('CreateSessionModal')), 'browser viewer does not depend on Android modal CSS');
      assert.deepEqual(browserCommands, [], 'opening a browser lease never connects WebDriver');
      await expect.poll(() => streamOpened).toBe(true);
      if (width >= 1024) {
        const layout = page.locator('.browser-session');
        await layout.locator('[data-workspace-choice=desk]').click();
        await expect(layout).toHaveAttribute('data-desk');
        await expect(layout.locator('.workspace-grid[data-desk]')).toBeVisible();
        await expect(page.locator('.sidebar')).toBeHidden(); await expect(page.locator('.topbar')).toBeHidden();
        await page.reload();
        await expect(layout.locator('.workspace-grid[data-desk]')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(layout).not.toHaveAttribute('data-desk');
        await expect(page.locator('.sidebar')).toBeVisible();
        assert.deepEqual(browserCommands, [], 'Desk/reload/exit never acquires manual WebDriver authority');
        assert.ok(!loaded.has(feature('SessionView')), 'Browser Desk reuses workspace helpers without the Android viewer');
      }
      await page.evaluate(() => { location.hash = '/overview'; });
      await expect(page.getByRole('button', { name: 'Android', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Android', exact: true }).click();
      await expect(page.locator('.create-session-modal')).toBeVisible();
      assert.ok(loaded.has(feature('CreateSessionModal')));
      await page.keyboard.press('Escape');
      await page.evaluate(script => { (0, eval)(script); }, androidStreamMock);
      for (const [hash, selector, names] of [
        ['/tokens', '.token-section', ['TokenManager']],
        ['/admin/users', '#admin-panel-users input[aria-label="Find a user"]', ['AdminWorkspace', 'AdminTools']],
        ['/session/cbd55091-aaaa-bbbb-cccc-000000000001', '.session-tool-tabs-strip', ['SessionPage', 'SessionView']],
      ]) {
        await page.evaluate(hash => { location.hash = hash; }, hash);
        await expect(page.locator(selector).first()).toBeVisible();
        for (const name of names) assert.ok(loaded.has(feature(name)), `${name} fetched after navigation`);
      }
      for (const name of ['NetworkPanel', 'WebViewsPanel']) assert.ok(!loaded.has(feature(name)), `${name} not fetched on session entry`);
      await page.locator('.workspace-quick-views').click();
      await page.getByRole('group', { name: 'Session layout' }).getByRole('button', { name: 'Tools', exact: true }).click();
      for (const [id, name, selector] of [['traffic', 'NetworkPanel', '.traffic-record'], ['webviews', 'WebViewsPanel', '.device-debug-head']]) {
        assert.ok(!loaded.has(feature(name)), `${name} remains lazy until selected`);
        await page.locator('#tool-tab-' + id).click();
        await expect(page.locator('#tool-panel-' + id).locator(selector)).toBeVisible();
        assert.ok(loaded.has(feature(name)), `${name} fetched on selection`);
      }
      assert.deepEqual(errors, [], 'no runtime errors, including cyclic initialization ReferenceErrors');
      assert.deepEqual(unexpected, [], 'no requests leave the isolated mock origin');
    } finally { await context.close(); }
  }
});
