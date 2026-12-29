import { includeViewport } from './viewport';
import { selectDeviceView } from './device-workspace';
import { expect, test, type Page } from '@playwright/test';

const sessionId = 'cbd55091-aaaa-bbbb-cccc-000000000001';
const pcmConfig = { type: 'audio-config', codec: 'pcm-s16le', sampleRate: 48000, channels: 2 };
const silentFrame = { type: 'audio-frame', data: 'AAAAAA==' };
const pcmFrame = { type: 'audio-frame', data: 'AEAAwA==' };

test.afterEach(async ({ page }) => {
  // A session refresh can still be awaiting the mock API when the test ends.
  await page.unrouteAll({ behavior: 'wait' });
});

async function mediaFixture(page: Page, options: {
  audioEnabled?: boolean;
  suspended?: boolean;
  access?: 'view' | 'control';
  deviceType?: 'tv';
  profileResolution?: string;
  waitForRotation?: () => Promise<void>;
} = {}) {
  let audioEnabled = options.audioEnabled ?? true;
  let session: Record<string, unknown> | undefined;
  const toggles: boolean[] = [];
  const rotations: string[] = [];
  await page.clock.install();
  await page.addInitScript(({ suspended }) => {
    const target = window as any;
    const NativeSocket = window.WebSocket;
    target.__mediaSockets = [];
    target.__mediaInputs = [];
    target.__audioPlayed = 0;
    target.__audioStopped = 0;
    class MediaSocket {
      static OPEN = 1; static CONNECTING = 0; static CLOSED = 3; static CLOSING = 2;
      readyState = 0;
      onopen: ((event: object) => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: ((event: object) => void) | null = null;
      onerror = null;
      constructor() { target.__mediaSockets.push(this); }
      send(raw: string) { const message = JSON.parse(raw); if (message.type === 'input') target.__mediaInputs.push(message); if (message.type === 'ping') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'pong', id: message.id, serverTime: Date.now() }) })); }
      close() { this.readyState = 3; this.onclose?.({}); }
      addEventListener() {}
      removeEventListener() {}
    }
    const ControlledSocket = function (url: string, protocols?: string | string[]) {
      return /\/api\/sessions\/.+\/stream/.test(String(url)) ? new MediaSocket() : new NativeSocket(url, protocols);
    };
    Object.assign(ControlledSocket, { OPEN: 1, CONNECTING: 0, CLOSED: 3, CLOSING: 2 });
    // The development mock also installs a WebSocket constructor. Keep our event-controlled
    // socket for this regression, while real Vite/HMR sockets continue to work.
    Object.defineProperty(window, 'WebSocket', { configurable: true, get: () => ControlledSocket, set: () => {} });
    target.__openMedia = () => {
      const socket = target.__mediaSockets.at(-1);
      socket.readyState = 1; socket.onopen?.({});
      socket.onmessage?.({ data: JSON.stringify({ type: 'ready', inputEpoch: 'media-test', serverTime: Date.now(), inputMaxAgeMs: 1500 }) });
    };
    target.__sendMedia = (message: object) => target.__mediaSockets.at(-1).onmessage?.({ data: JSON.stringify(message) });
    target.__closeMedia = () => target.__mediaSockets.at(-1).close();
    class TestAudioContext {
      state = suspended ? 'suspended' : 'running';
      currentTime = 0;
      destination = {};
      createBuffer(_channels: number, frames: number, rate: number) { return { duration: frames / rate, copyToChannel() {} }; }
      createBufferSource() {
        return { buffer: null, connect() {}, disconnect() {}, start() { target.__audioPlayed += 1; }, stop() { target.__audioStopped += 1; } };
      }
      async resume() { this.state = 'running'; }
      async close() { this.state = 'closed'; }
    }
    target.AudioContext = TestAudioContext;
    target.VideoDecoder = class {
      state = 'unconfigured';
      decodeQueueSize = 0;
      callbacks: { output: (frame: VideoFrame) => void };
      constructor(callbacks: { output: (frame: VideoFrame) => void }) { this.callbacks = callbacks; }
      configure() { this.state = 'configured'; }
      close() { this.state = 'closed'; }
      reset() { this.state = 'unconfigured'; }
      decode() {
        const canvas = document.createElement('canvas');
        canvas.width = 720; canvas.height = 1280;
        this.callbacks.output(new VideoFrame(canvas, { timestamp: 0 }));
      }
    };
  }, { suspended: options.suspended ?? false });
  if (options.profileResolution) {
    await page.route('**/api/profiles', async route => {
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({ response, json: { profiles: data.profiles.map((profile: { id: string }) =>
        profile.id === 'a11-gpu' ? { ...profile, resolution: options.profileResolution } : profile) } });
    });
  }
  await page.route('**/api/me/notifications', route => route.fulfill({ json: { notifications: [] } }));
  await page.route('**/api/sessions/' + sessionId, async route => {
    const response = await route.fetch();
    const data = await response.json();
    session = { ...data.session, ...(options.access ? { access: options.access } : {}), ...(options.deviceType ? { deviceType: options.deviceType } : {}),
      audioEnabled, idleExpiresAt: new Date(Date.now() + 3600000).toISOString() };
    await route.fulfill({ response, json: { session } });
  });
  await page.route('**/api/sessions/' + sessionId + '/audio', async route => {
    audioEnabled = route.request().postDataJSON().enabled;
    toggles.push(audioEnabled);
    session = { ...session, audioEnabled };
    await route.fulfill({ json: { session } });
  });
  await page.route('**/api/sessions/' + sessionId + '/rotate', async route => {
    const { orientation } = route.request().postDataJSON();
    rotations.push(orientation);
    await options.waitForRotation?.();
    session = { ...session, orientation };
    await route.fulfill({ json: { session } });
  });
  await page.goto('/#/session/' + sessionId);
  await expect(page.getByRole('group', { name: 'Состояние трансляции' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__mediaSockets.length)).toBeGreaterThan(0);
  return { toggles, rotations };
}

async function openMedia(page: Page) { await page.evaluate(() => (window as any).__openMedia()); }
async function sendMedia(page: Page, message: object) { await page.evaluate(value => (window as any).__sendMedia(value), message); }

async function sendImage(page: Page, mime: 'image/jpeg' | 'image/png', width = 720, height = 1280, preview = false) {
  await page.evaluate(({ type, width, height, preview }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    if (preview) {
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#142b35'; context.fillRect(0, 0, width, height);
      context.fillStyle = '#e5eff3'; context.font = '48px sans-serif';
      context.fillText('Android TV · 1920 × 1080', 80, 110);
      context.font = '30px sans-serif'; context.fillText('Layout test', 80, 165);
      ['#267779', '#425f91', '#78588b', '#966943'].forEach((color, index) => {
        context.fillStyle = color; context.fillRect(80 + index * 440, 280, 400, 240);
      });
    }
    const data = canvas.toDataURL(type).split(',')[1];
    (window as any).__sendMedia({ type: 'frame', mime: type, width, height, data });
  }, { type: mime, width, height, preview });
}

test('a portrait phone profile keeps one left column while the frame rotates', async ({ page }, info) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const { rotations } = await mediaFixture(page, { audioEnabled: false });
  await openMedia(page);
  const controls = page.getByRole('group', { name: 'Управление устройством' });
  const rotate = controls.getByRole('button', { name: 'Повернуть экран' });
  const checkFrame = async (width: number, height: number) => {
    await sendImage(page, 'image/jpeg', width, height);
    await expect(rotate).toHaveAttribute('aria-pressed', String(width > height));
    await expect.poll(() => controls.evaluate(element => {
      const rail = element.getBoundingClientRect();
      const frame = element.parentElement!.querySelector('.device-screen')!.getBoundingClientRect();
      return { ratio: frame.width / frame.height, left: rail.right <= frame.left, viewport: document.documentElement.scrollWidth <= innerWidth + 1 };
    })).toEqual({ ratio: expect.closeTo(width / height, 2), left: true, viewport: true });
  };
  await checkFrame(720, 1280);
  await rotate.click();
  await expect.poll(() => rotations).toEqual(['landscape']);
  await checkFrame(1280, 720);
  await expect(page.locator('.sidebar')).toBeInViewport();
  await selectDeviceView(page, 'screen');
  await checkFrame(1920, 1080);
  const buttons = await controls.getByRole('button').evaluateAll(nodes => nodes.map(node => {
    const button = node.getBoundingClientRect(), icon = node.querySelector('svg')!.getBoundingClientRect();
    return [button.x, button.y, button.width, button.height, icon.width, icon.height];
  }));
  for (const [index, [x, y, width, height, iconWidth, iconHeight]] of buttons.entries()) {
    expect(x).toBe(buttons[0]![0]);
    if (index) expect(y).toBeGreaterThan(buttons[index - 1]![1]);
    expect([width, height, iconWidth, iconHeight]).toEqual([42, 42, 19, 19]);
  }
  await page.screenshot({ path: info.outputPath('landscape-phone.png') });
  if (includeViewport(780)) {
    await page.setViewportSize({ width: 780, height: 420 });
    await checkFrame(1920, 1080);
    const last = controls.getByRole('button').last();
    await last.focus();
    await expect(last).toBeInViewport();
    await expect.poll(() => controls.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  }
  await rotate.click();
  await expect.poll(() => rotations).toEqual(['landscape', 'portrait']);
  await checkFrame(1600, 2560);
});

for (const theme of ['light', 'dark']) test('NVENC reports the actual source and gates scrcpy in ' + theme, async ({ page }, info) => {
  await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: { theme, fontScale: 1.25, fontFamily: 'system' } } }));
  await mediaFixture(page, { audioEnabled: false });
  await openMedia(page);
  await sendMedia(page, { type: 'video-config', codec: 'h264', encoder: 'nvenc', data: 'AAAAAWdCAAk=' });
  await sendMedia(page, { type: 'video-frame', keyframe: true, timestamp: 0, data: 'AA==' });
  const badge = page.locator('[data-media=video]');
  await expect(badge).toHaveText('NVENC');
  await badge.click();
  const select = page.locator('#session-transport');
  await expect(select.locator('option:checked')).toHaveText('NVENC · WebSocket');
  await expect(select.locator('option[value=scrcpy]')).toBeDisabled();
  await sendMedia(page, { type: 'rtc-capabilities', available: false, canSelectScrcpy: true });
  await expect(select.locator('option[value=scrcpy]')).toBeEnabled();
  await expect(select.locator('option[value=webrtc]')).toBeDisabled();
  for (const width of [1440, 420]) {
    if (!includeViewport(width)) continue;
    await page.setViewportSize({ width, height: 900 });
    await expect(select).toBeInViewport({ ratio: 0.99 });
    await expect.poll(() => select.evaluate(element => {
      const panel = element.closest('.session-menu') as HTMLElement;
      return Math.max(panel.scrollWidth - panel.clientWidth, document.documentElement.scrollWidth - innerWidth);
    })).toBeLessThanOrEqual(1);
    await page.screenshot({ animations: 'disabled', path: info.outputPath('nvenc-' + theme + '-' + width + '.png') });
  }
  await sendMedia(page, { type: 'video-config', codec: 'h264', data: 'AAAAAWdCAAk=' });
  await sendMedia(page, { type: 'video-frame', keyframe: true, timestamp: 0, data: 'AA==' });
  await expect(badge).toHaveText('scrcpy');
  await expect(select.locator('option:checked')).toHaveText('WebSocket · scrcpy');
});

test('transport status follows received frames and disconnect rather than the configured protocol', async ({ page }) => {
  await mediaFixture(page, { audioEnabled: false });
  const video = page.locator('[data-media="video"]');
  await expect(video).toHaveText('Видео: подключение');
  await expect(video.locator('.activity-indicator')).toHaveCount(1);
  await openMedia(page);
  await expect(video).toHaveText('Видео: подключение');
  await sendImage(page, 'image/jpeg');
  await expect(video).toHaveText('MJPEG');
  await video.click();
  const selected = page.locator('#session-transport option:checked');
  await expect(selected).toHaveText('WebSocket · MJPEG');
  await sendImage(page, 'image/png');
  await expect(selected).toHaveText('WebSocket · снимки');
  await expect(page.locator('.session-transport-popover')).toContainText('Дождитесь подключения scrcpy.');
  await video.click();
  await expect(video).toHaveText('Кадры');
  await sendMedia(page, { type: 'video-config', data: 'AAAAAWdCAAk=' });
  await expect(video).toHaveText('Видео: подключение');
  await sendMedia(page, { type: 'video-frame', keyframe: true, timestamp: 0, data: 'AA==' });
  await expect(video).toHaveText('scrcpy');
  await expect(video).toHaveAttribute('data-state', 'live');
  await expect(video.locator('.activity-indicator')).toHaveCount(0);
  await video.click();
  const popover = page.locator('.session-transport-popover');
  await expect(selected).toHaveText('WebSocket · scrcpy');
  await expect(page.locator('#session-transport option[value=scrcpy]')).toHaveCount(0);
  await expect(popover.getByRole('status')).toHaveText('Новых кадров пока нет.');
  await expect(popover.getByRole('button', { name: 'Подключиться снова' })).toBeVisible();
  await page.evaluate(() => (window as any).__closeMedia());
  await expect(video).toHaveText('Видео: нет связи');
});

for (const theme of ['light', 'dark']) for (const language of ['ru', 'ar']) test(`native source status stays readable in ${theme} theme / ${language}`, async ({ page }, info) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: { theme, fontScale: 1.5, fontFamily: 'system' } } }));
  await mediaFixture(page, { audioEnabled: false }); await openMedia(page);
  await sendImage(page, 'image/png');
  await expect(page.locator('[data-media="video"]')).toHaveText('Кадры');
  if (language === 'ar') await page.evaluate(async () => { const { setLanguage } = await import('/src/i18n.ts'); await setLanguage('ar'); });
  await sendMedia(page, { type: 'video-config', codec: 'vp8', width: 720, height: 1280 });
  await sendMedia(page, { type: 'video-frame', codec: 'vp8', keyframe: true, timestamp: 0, data: 'AA==' });
  const badge = page.locator('[data-media="video"]');
  await expect(badge).toHaveText(language === 'ar' ? 'WebRTC للمحاكي' : 'WebRTC эмулятора'); await expect(badge).toHaveAttribute('data-state', 'live');
  expect(await badge.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await expect(badge).toBeInViewport({ ratio: 0.99 });
  await expect(page.locator('.device-status .adb-title-badge')).toBeInViewport({ ratio: 0.99 });
  for (const selector of ['.device-status-items', '.session-media-badge > span']) {
    const overflow = await page.locator(selector).first().evaluate(element => element.scrollWidth - element.clientWidth);
    expect(overflow, selector).toBeLessThanOrEqual(1);
  }
  await page.screenshot({ path: info.outputPath(`native-source-${theme}-${language}.png`) });
  if (includeViewport(390)) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.fonts.ready);
    await expect.poll(() => page.locator('.device-status').evaluate(bar => {
      const source = bar.querySelector<HTMLElement>('[data-media="video"] > span')!;
      const chips = Array.from(bar.querySelectorAll('.session-badge,.stream-fps,.device-identity'), el => el.getBoundingClientRect());
      const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
      return Math.max(source.scrollWidth - source.clientWidth, source.scrollHeight - source.clientHeight,
        spread(chips.map(chip => chip.top)), spread(chips.map(chip => chip.bottom)));
    })).toBeLessThanOrEqual(1);
    await expect(badge).toBeInViewport({ ratio: 0.99 });
    await expect(page.locator('.device-status .adb-title-badge')).toBeInViewport({ ratio: 0.99 });
    await page.locator('.device-status').screenshot({ path: info.outputPath(`narrow-source-${theme}-${language}.png`) });
  }
});

test('Desk keeps the ADB menu fully visible beside native WebRTC and FPS', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mediaFixture(page);
  await openMedia(page);
  await sendImage(page, 'image/png', 1080, 2400);
  await sendMedia(page, { type: 'video-config', codec: 'vp8', width: 1080, height: 2400 });
  await sendMedia(page, { type: 'video-frame', codec: 'vp8', keyframe: true, timestamp: 0, data: 'AA==' });
  const badge = page.locator('[data-media="video"]');
  await expect(badge).toHaveText('WebRTC эмулятора');
  await page.locator('.workspace-enter-desk').click();
  await expect(badge).toHaveText('VP8');
  const items = page.locator('.device-status-items');
  await expect(items.locator('.adb-title-badge')).toBeVisible();
  expect(await items.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.locator('.desk-command-exit').click();
  await expect(badge).toHaveText('WebRTC эмулятора');
});

test('audio distinguishes silence from a signal and the transmission toggle is independent of Android volume', async ({ page }) => {
  const { toggles } = await mediaFixture(page);
  const audio = page.locator('[data-media="audio"]');
  const headphones = page.locator('.device-audio');
  await expect(audio).toHaveText('Звук: подключение');
  await expect(audio.locator('.activity-indicator')).toHaveCount(1);
  await openMedia(page);
  await expect(audio).toHaveText('Звук: ожидание');
  await expect(audio.locator('.activity-indicator')).toHaveCount(0);
  await sendMedia(page, pcmConfig);
  await expect(audio).toHaveText('Звук: ожидание');
  await expect(headphones).toHaveAttribute('data-state', 'waiting');
  await sendMedia(page, silentFrame);
  await expect(audio).toHaveText('Звук: тишина');
  await expect(headphones).toHaveAttribute('data-state', 'silent');
  await expect(audio).toHaveAttribute('title', /в потоке тишина/);
  await sendMedia(page, pcmFrame);
  await expect(audio).toHaveText('Звук: приём');
  await expect(headphones).toHaveAttribute('data-state', 'receiving');
  const accentColor = await page.evaluate(() => {
    const sample = document.createElement('span');
    sample.style.color = 'var(--accent-strong)';
    document.body.append(sample);
    const color = getComputedStyle(sample).color;
    sample.remove();
    return color;
  });
  await expect(headphones).toHaveCSS('color', accentColor);
  await expect(audio).toHaveAttribute('title', /Поток может содержать тишину/);
  expect(await page.evaluate(() => (window as any).__audioPlayed)).toBe(2);
  await page.clock.runFor(800);
  await sendMedia(page, silentFrame);
  await expect(audio).toHaveText('Звук: приём');
  await page.clock.runFor(800);
  await sendMedia(page, silentFrame);
  await expect(audio).toHaveText('Звук: тишина');
  await page.clock.runFor(1600);
  await expect(audio).toHaveText('Звук: ожидание');
  await sendMedia(page, pcmFrame);
  await expect(audio).toHaveText('Звук: приём');
  const stoppedBefore = await page.evaluate(() => (window as any).__audioStopped);
  await page.getByRole('button', { name: 'Выключить звук трансляции', exact: true }).click();
  await expect(audio).toHaveText('Звук выкл.');
  expect(await page.evaluate(() => (window as any).__audioStopped)).toBeGreaterThan(stoppedBefore);
  expect(toggles).toEqual([false]);
  await sendMedia(page, pcmFrame);
  expect(await page.evaluate(() => (window as any).__audioPlayed)).toBe(5);
  await page.getByRole('button', { name: 'Включить звук трансляции', exact: true }).click();
  await expect(audio).toHaveText('Звук: ожидание');
  expect(toggles).toEqual([false, true]);
});

test('scrcpy Opus audio distinguishes silence, a synthetic tone, and late packets', async ({ page }) => {
  await mediaFixture(page);
  await openMedia(page);
  const stream = await page.evaluate(async () => {
    const frames: Array<{ type: string; data: string; timestamp: number }> = [];
    let config = '';
    const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    const encoder = new AudioEncoder({
      output(chunk, metadata) {
        if (metadata?.decoderConfig?.description) config = base64(new Uint8Array(metadata.decoderConfig.description as ArrayBuffer));
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        frames.push({ type: 'audio-frame', data: base64(bytes), timestamp: chunk.timestamp });
      },
      error(error) { throw error; },
    });
    try {
      encoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 64000 });
      for (let index = 0; index < 10; index++) {
        const samples = new Float32Array(960);
        if (index >= 5) for (let frame = 0; frame < samples.length; frame++) {
          samples[frame] = 0.3 * Math.sin(frame * 2 * Math.PI * 500 / 48000);
        }
        const audio = new AudioData({
          format: 'f32', sampleRate: 48000, numberOfFrames: samples.length,
          numberOfChannels: 1, timestamp: index * 20_000, data: samples,
        });
        encoder.encode(audio);
        audio.close();
      }
      await encoder.flush();
      return { config, frames };
    } finally { encoder.close(); }
  });
  expect(stream.config).toBeTruthy();
  const badge = page.locator('[data-media="audio"]');
  await sendMedia(page, { type: 'audio-config', codec: 'opus', sampleRate: 48000, channels: 1, data: stream.config });
  for (const frame of stream.frames.filter(frame => frame.timestamp < 80_000)) await sendMedia(page, frame);
  await expect(badge).toHaveText('Звук: тишина');
  for (const frame of stream.frames.filter(frame => frame.timestamp >= 80_000)) await sendMedia(page, frame);
  await expect(badge).toHaveText('Звук: приём');
  const last = stream.frames.at(-1)!;
  await page.clock.runFor(6000);
  await expect(badge).toHaveText('Звук: ожидание');
  const played = () => page.evaluate(() => (window as any).__audioPlayed as number);
  const previous = await played();
  await sendMedia(page, { ...last, timestamp: last.timestamp + 20_000 });
  await sendMedia(page, { ...last, timestamp: last.timestamp + 6_020_000 });
  await expect(badge).toHaveText('Звук: приём');
  await expect.poll(played).toBe(previous + 1);
});

test('audio skips a six-second backlog and resumes with fresh frames', async ({ page }) => {
  await mediaFixture(page);
  await openMedia(page);
  await sendMedia(page, pcmConfig);
  const counters = () => page.evaluate(() => {
    const fixture = window as unknown as { __audioPlayed: number; __audioStopped: number };
    return [fixture.__audioPlayed, fixture.__audioStopped];
  });
  const start = 20_000_000;
  await sendMedia(page, { ...pcmFrame, timestamp: start });
  await expect.poll(counters).toEqual([1, 0]);

  await page.clock.runFor(6000);
  await sendMedia(page, { ...pcmFrame, timestamp: start + 20_000 });
  await expect.poll(counters).toEqual([1, 1]);
  await sendMedia(page, pcmConfig);
  await sendMedia(page, { ...pcmFrame, timestamp: start + 40_000 });
  await expect.poll(counters).toEqual([1, 1]);

  await sendMedia(page, { ...pcmFrame, timestamp: start + 6_000_000 });
  await expect.poll(counters).toEqual([2, 1]);
  await page.evaluate(() => (window as any).__closeMedia());
  await expect.poll(counters).toEqual([2, 2]);
});

test('browser permission and unavailable audio are visible without falsely claiming reception', async ({ page }) => {
  const { toggles } = await mediaFixture(page, { suspended: true });
  const audio = page.locator('[data-media="audio"]');
  await openMedia(page);
  await sendMedia(page, pcmConfig);
  await sendMedia(page, pcmFrame);
  await expect(audio).toHaveText('Разрешить звук');
  expect(await page.evaluate(() => (window as any).__audioPlayed)).toBe(0);
  await page.getByRole('button', { name: 'Разрешить звук трансляции в браузере', exact: true }).click();
  await expect(audio).toHaveText('Звук: ожидание');
  expect(toggles).toEqual([]);
  await sendMedia(page, pcmFrame);
  await expect(audio).toHaveText('Звук: приём');
  await sendMedia(page, { type: 'audio-unavailable' });
  await expect(audio).toHaveText('Звук недоступен');
  await expect(audio).toHaveAttribute('title', /Аудио недоступно для этого устройства/);
  await page.getByRole('button', { name: 'Выключить звук трансляции', exact: true }).click();
  await expect(audio).toHaveText('Звук выкл.');
  expect(toggles).toEqual([false]);
});


for (const gesture of ['pointer', 'keyboard'] as const) {
  test('ordinary '+gesture+' interaction resumes blocked sound without a second permission button', async ({ page }) => {
    const { toggles } = await mediaFixture(page, { suspended: true });
    await openMedia(page); await sendMedia(page, pcmConfig); await sendMedia(page, pcmFrame);
    await expect(page.locator('[data-media="audio"]')).toHaveText('Разрешить звук');
    if (gesture === 'pointer') await page.getByRole('heading', { name: 'Консоль устройства' }).click();
    else await page.keyboard.press('Tab');
    await expect(page.locator('[data-media="audio"]')).toHaveText('Звук: ожидание');
    await sendMedia(page, pcmFrame);
    await expect(page.locator('[data-media="audio"]')).toHaveText('Звук: приём');
    expect(toggles).toEqual([]);
    await expect(page.locator('.audio-notice')).toHaveCount(0);
  });
}


test('TV frames ignore a portrait console width and fit the card to the wide screen', async ({ page }) => {
  await page.setViewportSize({ width: 2188, height: 1300 });
  await page.addInitScript(() => {
    localStorage.setItem('rdf-session-default-view:u1', 'split');
    localStorage.setItem('rdf-console-width', '1500');
  });
  await mediaFixture(page, { audioEnabled: false, deviceType: 'tv', profileResolution: '1920x1080' }); await openMedia(page);
  await expect(page.locator('.sidebar')).toBeInViewport();
  await sendImage(page, 'image/png', 1920, 1080);
  await expect(page.locator('.workspace-grid')).toHaveAttribute('data-landscape', 'true');
  await expect(page.locator('.viewer-panel')).toHaveAttribute('data-controls-edge', 'top');
  const measure = () => page.locator('.workspace-grid').evaluate(element => {
    const rect = element.getBoundingClientRect(), viewer = element.querySelector('.viewer-panel')!.getBoundingClientRect(), frame = element.querySelector('.device-screen')!.getBoundingClientRect(), tools = element.querySelector('.terminal-panel')!.getBoundingClientRect();
    const toolbar = element.querySelector('.device-controls')!.getBoundingClientRect();
    return { viewerShare: viewer.width / rect.width, padding: viewer.height - 2 - element.querySelector('.device-status')!.getBoundingClientRect().height - toolbar.height - frame.height, ratio: frame.width / frame.height, tools: tools.width, frameWidth: frame.width };
  });
  await expect.poll(async () => (await measure()).viewerShare).toBeGreaterThan(.6);
  await expect.poll(async () => (await measure()).padding).toBeLessThanOrEqual(28);
  expect((await measure()).ratio).toBeCloseTo(16 / 9, 2); expect((await measure()).tools).toBeGreaterThanOrEqual(320);
  expect(await page.evaluate(() => localStorage.getItem('rdf-console-width'))).toBe('1500');
  const touch = page.getByRole('application', { name: 'Сенсорный экран устройства' });
  await touch.click({ position: { x: (await touch.boundingBox())!.width / 2, y: (await touch.boundingBox())!.height / 2 } });
  const inputs = await page.evaluate(() => (window as any).__mediaInputs.filter((event: any) => event.kind === 'tap'));
  expect(inputs.length).toBeGreaterThan(0); expect(inputs[0].x).toBeCloseTo(960, -1); expect(inputs[0].y).toBeCloseTo(540, -1);
});


test('landscape console resizing persists separately and survives orientation changes', async ({ page }) => {
  await page.setViewportSize({ width: 2188, height: 1300 });
  await page.addInitScript(() => {
    localStorage.setItem('rdf-session-default-view:u1', 'split');
    localStorage.setItem('rdf-console-width', '1500');
  });
  await mediaFixture(page, { audioEnabled: false }); await openMedia(page);
  const width = page.getByRole('separator', { name: 'Изменить ширину консоли' });
  const reset = page.getByRole('button', { name: 'Сбросить размер консоли' });
  const panelWidth = () => page.locator('.terminal-panel').evaluate(element => element.getBoundingClientRect().width);
  const savedWidth = () => page.evaluate(() => Number(localStorage.getItem('rdf-console-width-landscape')));
  await sendImage(page, 'image/png', 1920, 1080);
  await expect(reset).toBeDisabled();
  const initial = await panelWidth();
  await width.press('ArrowLeft');
  await expect.poll(panelWidth).toBeCloseTo(initial + 24, 0);
  const saved = await savedWidth();
  expect(saved).toBeCloseTo(initial + 24, 0);
  await sendImage(page, 'image/png', 1080, 1920);
  await expect(page.locator('.workspace-grid')).not.toHaveAttribute('data-landscape');
  await expect(page.locator('.workspace-grid')).toHaveCSS('--console-width', '1500px');
  const maximum = Number(await width.getAttribute('aria-valuemax'));
  await expect.poll(panelWidth).toBeCloseTo(Math.min(1500, maximum), 0);
  await sendImage(page, 'image/png', 1920, 1080);
  await expect.poll(panelWidth).toBeCloseTo(saved, 0);
  await page.reload();
  await expect.poll(() => page.evaluate(() => (window as any).__mediaSockets.length)).toBeGreaterThan(0);
  await openMedia(page); await sendImage(page, 'image/png', 1920, 1080);
  await expect.poll(panelWidth).toBeCloseTo(saved, 0);
  await reset.click();
  await expect.poll(panelWidth).toBeCloseTo(initial, 0);
  expect(await page.evaluate(() => localStorage.getItem('rdf-console-width-landscape'))).toBeNull();
  expect(await page.evaluate(() => localStorage.getItem('rdf-console-width'))).toBe('1500');
});

for (const theme of ['light', 'dark'] as const) {
  test(`wide frames fit desktop, compact and enlarged ${theme} workspaces`, async ({ page }) => {
    await page.setViewportSize({ width: 2188, height: 1300 });
    await page.addInitScript(() => localStorage.setItem('rdf-session-default-view:u1', 'split'));
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: {
      theme, fontFamily: 'system', fontScale: 1.25, defaultAdbKeyId: null,
    } } }));
    await mediaFixture(page, { audioEnabled: false, deviceType: 'tv', profileResolution: '1920x1080' }); await openMedia(page);
    await sendImage(page, 'image/png', 1920, 1080, true);
    const geometry = () => page.locator('.workspace-grid').evaluate(element => {
      const viewer = element.querySelector('.viewer-panel')!.getBoundingClientRect();
      const frame = element.querySelector('.device-screen')!.getBoundingClientRect();
      const stage = element.querySelector('.viewer-stage')!.getBoundingClientRect();
      const rail = element.querySelector('.device-controls')!.getBoundingClientRect();
      return { width: frame.width, ratio: frame.width / frame.height, padding: viewer.height - 2 - element.querySelector('.device-status')!.getBoundingClientRect().height - rail.height - frame.height,
        left: Math.abs(rail.left - stage.left), top: Math.abs(rail.bottom - stage.top),
        bottom: viewer.bottom, overflow: document.documentElement.scrollWidth - innerWidth };
    });
    for (const viewport of [{ width: 2188, height: 1300 }, { width: 1366, height: 768 }, { width: 780, height: 600 }, { width: 2188, height: 1300 }]) {
      if (!includeViewport(viewport.width)) continue;
      await page.setViewportSize(viewport);
      await page.evaluate(() => document.fonts.ready);
      await page.clock.runFor(400);
      await expect.poll(async () => (await geometry()).ratio).toBeCloseTo(16 / 9, 2);
      await expect.poll(async () => (await geometry()).padding).toBeLessThanOrEqual(36);
      const fitted = await geometry();
      expect(fitted.left).toBeLessThanOrEqual(1); expect(fitted.top).toBeLessThanOrEqual(1);
      expect(fitted.bottom).toBeLessThanOrEqual(viewport.height);
      expect(fitted.overflow).toBeLessThanOrEqual(1);
      if (viewport.width === 2188) expect(fitted.width).toBeGreaterThan(900);
      await page.screenshot({ path: `../.tmp-ui/tv-layout/${theme}-${viewport.width}.png`, fullPage: true, animations: 'disabled' });
    }
    // Screen-only mode must continue fitting after a height change; it cannot retain the split width.
    await selectDeviceView(page, 'screen');
    await expect.poll(async () => (await geometry()).width).toBeGreaterThan(1500);
    await page.setViewportSize({ width: 1366, height: 768 });
    await expect.poll(async () => (await geometry()).bottom).toBeLessThanOrEqual(768);
  });
}


test('shared TV frames fit the available viewport without a console', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await mediaFixture(page, { audioEnabled: false, access: 'view' }); await openMedia(page);
  await sendImage(page, 'image/png', 1920, 1080);
  await expect(page.locator('.session-layout')).toHaveAttribute('data-shared', 'view');
  await expect(page.locator('.terminal-panel')).toHaveCount(0);
  for (const viewport of [{ width: 1920, height: 1080 }, { width: 780, height: 600 }]) {
    if (!includeViewport(viewport.width)) continue;
    await page.setViewportSize(viewport);
    await expect.poll(() => page.locator('.device-screen').evaluate(element => {
      const frame = element.getBoundingClientRect();
      return Math.abs(frame.width / frame.height - 16 / 9);
    })).toBeLessThan(.01);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    const frame = await page.locator('.device-screen').boundingBox();
    expect(frame!.x + frame!.width).toBeLessThanOrEqual(viewport.width);
    expect(frame!.y + frame!.height).toBeLessThanOrEqual(viewport.height);
  }
});

for (const [theme, width] of [['light', 1280], ['dark', 1920]] as const) {
  test('direct keyboard input follows device focus in both workspaces / ' + theme, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 1280 ? 800 : 1080 });
    await page.route('**/api/me/preferences', route => route.fulfill({ json: { preferences: { theme } } }));
    await mediaFixture(page, { audioEnabled: false });
    await openMedia(page);
    await sendImage(page, 'image/jpeg', 1080, 2400);
    const touch = page.getByRole('application', { name: 'Сенсорный экран устройства' });
    const commands = () => page.evaluate(() => (window as any).__mediaInputs
      .filter((msg: any) => ['text', 'key'].includes(msg.kind)).map((msg: any) => msg.text ?? msg.keyCode));
    const expected: (number | string)[] = [];
    const keyboard = await page.context().newCDPSession(page);
    for (const workspace of ['side', 'desk']) {
      if (workspace === 'desk') await page.locator('.workspace-enter-desk').click();
      await touch.click();
      await expect(touch).toBeFocused();
      const bounds = await touch.boundingBox();
      await page.keyboard.press('a');
      await page.keyboard.press('Space');
      // Desktop Chrome uses the active keyboard layout when setting event.key.
      for (const key of ['Я', 'ё']) {
        await keyboard.send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key });
        await keyboard.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
      }
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Control+c');
      await touch.evaluate(node => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', 'Привет, мир!');
        node.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
      });
      expected.push('a', ' ', 'Я', 'ё', 67, 66, 'Привет, мир!');
      expect(await commands()).toEqual(expected);
      expect(await touch.boundingBox()).toEqual(bounds);
      await page.screenshot({ path: info.outputPath('keyboard-' + workspace + '-' + theme + '.png') });
      await page.keyboard.press('Tab');
      await expect(touch).not.toBeFocused();
      await page.keyboard.press('y');
      expect(await commands()).toEqual(expected);
    }
    await touch.focus();
    await page.evaluate(() => (window as any).__closeMedia());
    await page.keyboard.press('x');
    expect(await commands()).toEqual(expected);
    await keyboard.detach();
  });
}

test('NVENC sends its actual viewport with finger input and drops it on a scrcpy video switch', async ({ page }) => {
  await mediaFixture(page, { audioEnabled: false });
  await openMedia(page);
  for (const nvenc of [true, false]) {
    const source = nvenc ? { encoder: 'nvenc', touchViewport: true } : {};
    await sendMedia(page, { type: 'video-config', codec: 'h264', data: 'AAAAAWdCAAk=', nativeTouches: false, ...source });
    await sendMedia(page, { type: 'video-frame', keyframe: true, timestamp: 0, data: 'AA==' });
    await expect(page.locator('[data-media=video]')).toHaveText(nvenc ? 'NVENC' : 'scrcpy');
    await page.locator('.touch-layer').click();
    const contacts = await page.evaluate(() => (window as any).__mediaInputs
      .filter((msg: any) => msg.kind === 'touch').slice(-2).map((msg: any) => [msg.action, msg.viewportWidth, msg.viewportHeight]));
    expect(contacts).toEqual(['down', 'up'].map(action => [action, nvenc ? 720 : undefined, nvenc ? 1280 : undefined]));
  }
});

test('a pending rotation pauses stale device input and a new landscape frame accepts typing', async ({ page }) => {
  let resume!: () => void;
  const lock = new Promise<void>(resolve => { resume = resolve; });
  const { rotations } = await mediaFixture(page, { waitForRotation: () => lock });
  await openMedia(page);
  await sendImage(page, 'image/jpeg', 1080, 2400);
  const surface = page.locator('.touch-layer');
  const keys = () => page.evaluate(() => (window as any).__mediaInputs.filter((e: any) => e.kind === 'text').map((e: any) => e.text));
  try {
    await page.getByRole('button', { name: 'Повернуть экран' }).click();
    await expect.poll(() => rotations).toEqual(['landscape']);
    await expect(surface).toHaveCSS('pointer-events', 'none');
    await surface.focus();
    await page.keyboard.press('p');
    expect(await keys()).toEqual([]);
    await sendImage(page, 'image/jpeg', 2400, 1080);
  } finally { resume(); }
  await expect(surface).not.toHaveCSS('pointer-events', 'none');
  await surface.click();
  await page.keyboard.press('q');
  expect(await keys()).toEqual(['q']);
});
