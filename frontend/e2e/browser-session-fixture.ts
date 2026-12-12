import type { Page, WebSocketRoute } from '@playwright/test';

export const id = 'bdb00000-1111-2222-3333-444444444444';
export const permissions = ['sessions.view', 'sessions.create', 'sessions.stop', 'sessions.control', 'sessions.files', 'sessions.console'];
type Command = { path: string; method: string; body: any; manual?: string };
export async function fixture(page: Page, options: { mode?: 'manual' | 'automation'; closed?: boolean; owner?: string; access?: string; permissions?: string[]; kind?: string; ready?: boolean; supportsLightweight?: boolean; theme?: string; scale?: number; language?: string; status?: string } = {}) {
  const commands: Command[] = [], android: string[] = [], rentals: unknown[] = [], inputs: any[] = [], streams: string[] = [], streamMessages: any[] = [];
  const resourceRequests: { body: any; key?: string }[] = [];
  const streamPeers: WebSocketRoute[] = [];
  const session = { id, ownerId: options.owner || 'browser-owner', hostId: 'h1', deviceId: 'chromium-slot', profileId: '', profileName: 'Chromium', browserName: 'chromium', browserVersion: '130', browserProfile: 'managed', deviceKind: options.kind || 'browser', platform: 'web', capabilities: ['webdriver', 'video'], state: options.status || 'running', createdAt: new Date().toISOString(), access: options.access,
    leaseExpiresAt: null as string | null, expiresAt: null as string | null, idleExpiresAt: null as string | null };
  const state = { fail: 0, failCode: 'unknown error', metadataReads: 0, released: false, mode: options.mode || null as 'manual' | 'automation' | null,
    closed: Boolean(options.closed), driverId: 'current-manual', screenshot: '', invalidPng: false, stalled: false };
  const resources = [
    { id: 'chromium-resource', kind: 'browser', platform: 'web', hostId: 'h1', deviceId: 'chromium-slot', name: 'Chromium slot', state: 'free', capabilities: ['webdriver', 'video'], browserName: 'chromium', browserVersion: '130', browserProfile: 'managed',
      selector: { kind: 'browser', browserName: 'chromium', browserVersion: '130', browserProfile: 'managed', hostId: 'h1', deviceId: 'chromium-slot' } },
    { id: 'firefox-resource', kind: 'browser', platform: 'web', hostId: 'h1', deviceId: 'firefox-slot', name: 'Firefox slot', state: 'free', capabilities: ['webdriver', 'video'], browserName: 'firefox', browserVersion: '131', browserProfile: 'managed',
      selector: { kind: 'browser', browserName: 'firefox', browserVersion: '131', browserProfile: 'managed', hostId: 'h1', deviceId: 'firefox-slot' } },
    { id: 'usb-resource', kind: 'usb-android', platform: 'android', hostId: 'h1', deviceId: 'phone', name: 'USB phone', state: 'free', capabilities: [],
      selector: { kind: 'usb-android', hostId: 'h1', deviceId: 'phone' } },
  ];
  const simulator = { supportsLightweight: options.supportsLightweight, id: 'ios-test-slot', kind: 'ios-simulator', platform: 'ios', hostId: 'h1', deviceId: 'ios-test-slot',
    name: 'Test iPhone', state: 'free', capabilities: ['touch', 'keys', 'rotate', 'webdriver', 'screenshot', 'logs'],
    selector: { kind: 'ios-simulator', hostId: 'h1', deviceId: 'ios-test-slot' } };
  if (options.kind === 'ios-simulator') resources.push(simulator);
  let resourceRequest: any = null;
  await page.addInitScript(language => localStorage.setItem('rdf.language', language), options.language || 'en');
  // Keep the mock API, but let Playwright own the browser subscription rather than the Android image mock.
  await page.route('**/', async route => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const response = await route.fetch();
    const html = (await response.text()).replace('window.WebSocket = function (url, p) {',
      `window.WebSocket = function (url, p) { if (String(url).includes('/api/sessions/${id}/stream')) return new Real(url, p);`);
    return route.fulfill({ response, body: html });
  });
  await page.addInitScript(() => {
    class Decoder {
      state = 'unconfigured'; decodeQueueSize = 0;
      constructor(private callbacks: VideoDecoderInit) {}
      configure() { this.state = 'configured'; }
      decode(chunk: EncodedVideoChunk) {
        const canvas = document.createElement('canvas'); canvas.width = 1280; canvas.height = 720;
        canvas.getContext('2d')!.fillRect(0, 0, 1280, 720);
        this.callbacks.output(new VideoFrame(canvas, { timestamp: chunk.timestamp }));
      }
      reset() { this.state = 'unconfigured'; }
      close() { this.state = 'closed'; }
    }
    Object.defineProperty(window, 'VideoDecoder', { value: Decoder, configurable: true });
  });
  await page.routeWebSocket(`**/api/sessions/${id}/stream`, socket => {
    streams.push(socket.url());
    streamPeers.push(socket);
    socket.onMessage(raw => {
      const message = JSON.parse(String(raw)); streamMessages.push(message);
      if (message.type === 'ping') socket.send(JSON.stringify({ type: 'pong', id: message.id, serverTime: Date.now() }));
      if (message.type === 'request-keyframe' && !state.stalled) {
        socket.send(JSON.stringify({ type: 'video-config', codec: 'h264', data: 'AAAAAWdCwB4AAAAA', width: 1280, height: 720 }));
        socket.send(JSON.stringify({ type: 'video-frame', data: 'AAAAAWUAAA==', keyframe: true, timestamp: 1000000 }));
      }
    });
  });
  page.on('request', request => {
    if (/\/src\/(SessionView\.tsx|useSessionStream\.ts|SessionAdbControl\.tsx)|\/api\/sessions\/[^/]+\/(adb|audience|console|env)/.test(request.url())) android.push(request.url());
  });
  page.on('websocket', socket => { if (!['/', `/api/sessions/${id}/stream`].includes(new URL(socket.url()).pathname)) android.push(socket.url()); });
  await page.route('**/api/me', route => route.fulfill({ json: { user: { id: 'browser-owner', username: 'browser-owner', role: 'user', permissions: options.permissions || permissions } } }));
  await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: { theme: options.theme || 'light', fontScale: options.scale || 1, fontFamily: 'system' } } }));
  await page.route('**/api/hosts', async route => {
    const body = await (await route.fetch()).json();
    body.hosts = body.hosts.map((host: object) => ({ ...host, lastSeenAt: new Date().toISOString(), status: 'online', disabled: false,
      providers: [{ kind: 'browser', platform: 'web', status: options.ready === false ? 'unavailable' : 'ready', code: null }],
       devices: [{ kind: 'browser', platform: 'web', id: 'chromium-slot', model: 'Chromium slot', browserName: 'chromium', browserVersion: '130', browserProfile: 'managed', state: 'free', capabilities: ['webdriver'] }, { kind: 'browser', platform: 'web', id: 'firefox-slot', model: 'Firefox slot', browserName: 'firefox', browserVersion: '131', browserProfile: 'managed', state: 'free', capabilities: ['webdriver'] }, { kind: 'usb-android', platform: 'android', id: 'phone', model: 'USB phone', state: 'free' }],
    }));
    if (options.kind === 'ios-simulator') {
      body.hosts[0].devices.push(simulator);
      body.hosts[0].providers.push({ kind: 'ios-simulator', platform: 'ios', status: 'ready' });
    }
    await route.fulfill({ json: body });
  });
  await page.route('**/api/sessions', route => {
    if (route.request().method() === 'POST') { rentals.push(route.request().postDataJSON()); return route.fulfill({ json: { session } }); }
    return route.fulfill({ json: { sessions: state.released ? [] : [session] } });
  });
  // Default unified allocation; request-specific tests install later overrides.
  await page.route('**/api/resources', route => route.fulfill({ json: { resources: options.ready === false ? [] : resources, nextCursor: null, truncated: false } }));
  await page.route('**/api/resource-requests', route => {
    const request = route.request();
    if (request.method() !== 'POST') return route.fulfill({ json: { requests: resourceRequest ? [resourceRequest] : [] } });
    const body = request.postDataJSON(); resourceRequests.push({ body, key: request.headers()['idempotency-key'] });
    const selected = resources.find(resource => Object.entries(body.selector).every(([key, value]) => key === 'iosLightweight' ? resource.kind === 'ios-simulator' && options.supportsLightweight && value === true : resource.selector[key as keyof typeof resource.selector] === value));
    if (!selected || !['browser', 'ios-simulator'].includes(selected.kind)) return route.fulfill({ status: 400, json: { error: 'invalid_resource_request' } });
    Object.assign(session, { deviceKind: selected.kind, platform: selected.platform });
    if (selected.kind === 'ios-simulator') session.capabilities = simulator.capabilities;
    Object.assign(session, { hostId: selected.hostId, deviceId: selected.deviceId, profileName: selected.name, browserName: selected.browserName, browserVersion: selected.browserVersion, browserProfile: selected.browserProfile });
    resourceRequest = { id: 'request-1', state: 'assigned', resourceKind: selected.kind, selector: body.selector, sessionId: id, sessionState: 'running',
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), position: null };
    return route.fulfill({ status: 201, json: { request: resourceRequest } });
  });
  await page.route('**/api/resource-requests/request-1', route => route.fulfill({ status: resourceRequest ? 200 : 404, json: resourceRequest ? { request: resourceRequest } : { error: 'not_found' } }));
  await page.route(`**/api/sessions/${id}`, route => {
    if (route.request().method() === 'DELETE') { state.released = true; return route.fulfill({ json: { ok: true, released: true } }); }
    state.metadataReads++;
    return route.fulfill({ json: { session } });
  });
  await page.route(`**/api/sessions/${id}/webdriver/**`, route => {
    const request = route.request(), path = new URL(request.url()).pathname.split('/webdriver')[1];
    commands.push({ path, method: request.method(), body: request.postData() ? request.postDataJSON() : null, manual: request.headers()['x-rdf-webdriver-client'] });
    if (state.fail) return route.fulfill({ status: state.fail, json: { value: { error: state.failCode, message: 'http://private/path/password' } } });
    let value: unknown = null;
    if (path === '/status') value = { ready: true, message: 'private provider detail', farmController: state.mode,
      ...(state.mode === 'manual' ? state.closed ? { farmBrowserClosed: true } : { farmSessionId: state.driverId } : {}) };
    else if (path === '/session') {
      if (state.closed) state.driverId = 'reopened-manual';
      state.closed = false; state.mode = 'manual'; value = { sessionId: state.driverId, capabilities: { browserName: 'chrome' } };
    }
    else if (state.mode === 'manual' && (state.closed || !path.startsWith(`/session/${state.driverId}/`)))
      return route.fulfill({ status: 404, json: { value: { error: 'invalid session id', message: 'private provider detail' } } });
    else if (path.endsWith('/screenshot')) value = state.invalidPng ? '<svg onload="alert(1)"/>' : state.screenshot;
    else if (path.endsWith('/element/active')) value = { 'element-6066-11e4-a52e-4f735466cecf': 'f.12.d.34.e.56' };
    else if (path.endsWith('/execute/sync') && request.postDataJSON()?.script === 'mobile: deviceScreenInfo') value = { scale: 2 };
    else if (path.endsWith('/orientation') && request.method() === 'GET') value = 'PORTRAIT';
    return route.fulfill({ json: { value } });
  });
  await page.route(`**/api/sessions/${id}/browser/input`, route => {
    inputs.push(route.request().postDataJSON());
    return route.fulfill({ status: state.fail || 200, json: state.fail ? { error: 'denied' } : { ok: true } });
  });
  return { commands, android, state, rentals, resourceRequests, resources, session, streams, streamMessages, streamPeers, inputs };
}
