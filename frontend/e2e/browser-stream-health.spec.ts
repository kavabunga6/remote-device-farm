import { expect, test } from '@playwright/test';
import { fixture, id } from './browser-session-fixture';

async function canvasIsClear(page: import('@playwright/test').Page) {
  return page.locator('.browser-video canvas').evaluate((canvas: HTMLCanvasElement) => canvas.getContext('2d')!.getImageData(20, 20, 1, 1).data[3] === 0);
}

test('video reader error clears media and disables desktop input without poisoning the driver', async ({ page }) => {
  await page.clock.install(); const h = await fixture(page, { mode: 'manual' }); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Live video');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const enter = page.getByRole('button', { name: 'Enter', exact: true }); await expect(enter).toBeEnabled();
  const commands = h.commands.length; h.state.stalled = true;
  h.streamPeers.at(-1)!.send(JSON.stringify({ type: 'video-error', sessionId: id, reason: 'browser_video_unavailable' }));
  await expect(page.locator('.browser-session')).toContainText('Video disconnected'); await expect(enter).toBeDisabled();
  await expect.poll(() => canvasIsClear(page)).toBe(true);
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
  await expect(page.locator('.browser-mode')).toHaveText('Manual control connected');
  await expect(page.locator('.browser-video')).toBeDisabled();
  expect(h.commands).toHaveLength(commands); expect(h.inputs).toEqual([]);
  h.state.stalled = false; await page.clock.fastForward(1000);
  await expect(page.locator('.browser-session')).toContainText('Live video'); await expect(enter).toBeEnabled();
  expect(h.commands).toHaveLength(commands);
});

test('rendered video stalls despite pongs disable input, request one keyframe, then reconnect', async ({ page }) => {
  await page.clock.install(); const h = await fixture(page, { mode: 'manual' }); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Live video');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const enter = page.getByRole('button', { name: 'Enter', exact: true }); await expect(enter).toBeEnabled();
  h.state.stalled = true; const subscriptions = h.streams.length;
  const keyframes = () => h.streamMessages.filter(message => message.type === 'request-keyframe').length;
  const initial = keyframes();
  for (let index = 0; index < 2; index++) { await page.clock.runFor(2100); }
  await expect(enter).toBeDisabled(); await expect(page.locator('.browser-session')).toContainText('Video disconnected');
  expect(keyframes()).toBe(initial + 1); expect(h.streams).toHaveLength(subscriptions);
  await page.clock.runFor(2000); expect(keyframes()).toBe(initial + 1);
  await page.clock.runFor(2200); await expect.poll(() => canvasIsClear(page)).toBe(true);
  await page.clock.runFor(1000); await expect.poll(() => h.streams.length).toBe(subscriptions + 1);
  expect(h.inputs).toEqual([]); expect(h.commands.filter(command => command.path !== '/status').map(command => [command.method, command.path])).toEqual([['GET', '/session/current-manual/url']]);
  expect(h.commands.filter(command => command.path === '/status').every(command => command.method === 'GET')).toBe(true);
});

test('4003 does not retry on metadata polling or visibility; explicit reconnect revalidates metadata', async ({ page }) => {
  await page.clock.install(); const h = await fixture(page, { mode: 'automation' }); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Live video');
  const subscriptions = h.streams.length;
  h.streamPeers.at(-1)!.close({ code: 4003, reason: 'forbidden' });
  await expect(page.locator('.browser-session')).toContainText('Video disconnected'); await expect.poll(() => canvasIsClear(page)).toBe(true);
  await page.clock.runFor(12000); expect(h.streams).toHaveLength(subscriptions);
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.runFor(4000); expect(h.streams).toHaveLength(subscriptions);
  const reads = h.state.metadataReads; await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
  await expect.poll(() => h.state.metadataReads).toBeGreaterThan(reads);
  await expect(page.locator('.browser-session')).toContainText('Live video'); expect(h.streams).toHaveLength(subscriptions + 1);
  expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]);
});

test('video capability removal clears an existing canvas and never enables input from a retained driver', async ({ page }) => {
  await page.clock.install(); const h = await fixture(page, { mode: 'manual' }); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Live video'); await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const enter = page.getByRole('button', { name: 'Enter', exact: true }); await expect(enter).toBeEnabled();
  h.session.capabilities = ['webdriver']; await page.clock.runFor(3100);
  await expect(enter).toBeDisabled(); await expect.poll(() => canvasIsClear(page)).toBe(true);
  await expect(page.locator('.browser-session')).toContainText('Video disconnected');
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(0);
  await expect(page.locator('.browser-mode')).toHaveText('Manual control connected');
  const subscriptions = h.streams.length; await page.clock.runFor(10000); expect(h.streams).toHaveLength(subscriptions);
  expect(h.inputs).toEqual([]);
});

test('sessions without video capability never open a stream', async ({ page }) => {
  const h = await fixture(page); h.session.capabilities = ['webdriver']; await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session')).toContainText('Video disconnected');
  expect(h.streams).toEqual([]); expect(h.commands).toEqual([]); expect(h.inputs).toEqual([]);
});
