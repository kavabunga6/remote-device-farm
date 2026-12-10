import { apiRequest, ApiError, jsonBody } from './api';
import { t } from './i18n';

export interface BrowserStatus {
  ready: boolean;
  message: string;
  farmController: null | 'manual' | 'automation';
  farmSessionId?: string;
  farmBrowserClosed?: boolean;
}

export class BrowserDriverError extends Error {
  constructor(public status: number, public code: NonNullable<ApiError['protocolCode']> | 'http error' = 'http error') {
    super(t(status === 409 ? 'browser.conflict' : 'browser.failed'));
    this.name = 'BrowserDriverError';
  }
}

export const BROWSER_KEYS = ['Enter', 'Tab', 'Backspace', 'Escape', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'] as const;
export type BrowserKey = typeof BROWSER_KEYS[number];
export type BrowserInput = { kind: 'click'; x: number; y: number } | { kind: 'text'; text: string } | { kind: 'key'; key: BrowserKey } | { kind: 'scroll'; deltaY: number };

export async function browserInput(sessionId: string, driverId: string, input: BrowserInput, signal: AbortSignal): Promise<void> {
  driverPath(driverId, '');
  if (!['click', 'text', 'key', 'scroll'].includes(input.kind)) throw new Error(t('browser.failed'));
  if (input.kind === 'scroll' && (!Number.isInteger(input.deltaY) || input.deltaY < -1000 || input.deltaY > 1000)) throw new Error(t('browser.failed'));
  if (input.kind === 'click' && (!Number.isInteger(input.x) || !Number.isInteger(input.y) || input.x < 0 || input.x >= 1920 || input.y < 0 || input.y >= 1080)) throw new Error(t('browser.failed'));
  if (input.kind === 'text' && (!input.text || [...input.text].length > 1000 || /[\x00-\x09\x0b-\x1f\x7f-\x9f\uD800-\uDFFF]/u.test(input.text))) throw new Error(t('browser.failed'));
  if (input.kind === 'key' && !BROWSER_KEYS.includes(input.key)) throw new Error(t('browser.failed'));
  try {
    await apiRequest(`/sessions/${encodeURIComponent(sessionId)}/browser/input`, { method: 'POST', signal,
      timeoutMs: 15_000, body: jsonBody({ driverId, ...input }) });
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw new BrowserDriverError(cause instanceof ApiError ? cause.status : 0);
  }
}

export function browserUrl(input: string, inferScheme = true): string {
  try {
    let value = input.trim();
    if (!value || /^[/.]/.test(value) || /[\x00-\x1f\x7f\\]/.test(value)) throw new Error();
    const hostPort = /^(?:localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]+|\[[a-f0-9:.]+\]):\d+(?:[/?#]|$)/i.test(value);
    if (inferScheme && (!/^[a-z][a-z0-9+.-]*:/i.test(value) || hostPort)) value = 'https://' + value;
    const url = new URL(value);
    if (url.href === 'about:blank') return url.href;
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
    return url.href;
  } catch { throw new Error(t('browser.invalidUrl')); }
}

export type BrowserScreenPoint = { x: number; y: number; width?: number; height?: number };
export const BROWSER_VIEWPORT_SCRIPT = 'return {screenX:window.screenX,screenY:window.screenY,outerWidth:window.outerWidth,outerHeight:window.outerHeight,innerWidth:window.innerWidth,innerHeight:window.innerHeight,devicePixelRatio:window.devicePixelRatio,screenWidth:window.screen.width,screenHeight:window.screen.height};';

export function browserViewportPoint(point: BrowserScreenPoint, metrics: unknown): BrowserScreenPoint | null {
  const width = point.width ?? 1280, height = point.height ?? 720;
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics) ||
      ![[1280, 720], [1600, 900], [1920, 1080]].some(([w, h]) => width === w && height === h) ||
      !Number.isInteger(point.x) || !Number.isInteger(point.y) || point.x < 0 || point.x >= width || point.y < 0 || point.y >= height) return null;
  const data = metrics as Record<string, number>;
  const fields = ['screenX', 'screenY', 'outerWidth', 'outerHeight', 'innerWidth', 'innerHeight', 'devicePixelRatio', 'screenWidth', 'screenHeight'];
  if (!fields.every(key => typeof data[key] === 'number' && Number.isFinite(data[key]) && Math.abs(data[key]) <= 32768) ||
      !fields.slice(2).every(key => data[key] > 0) || data.devicePixelRatio > 16) return null;
  const scaleX = width / data.screenWidth, scaleY = height / data.screenHeight;
  const border = (data.outerWidth * scaleX - data.innerWidth * data.devicePixelRatio) / 2;
  const top = data.outerHeight * scaleY - data.innerHeight * data.devicePixelRatio - border;
  if (border < -2 || top < -2) return null;
  const x = Math.floor((point.x - data.screenX * scaleX - Math.max(0, border)) / data.devicePixelRatio);
  const y = Math.floor((point.y - data.screenY * scaleY - Math.max(0, top)) / data.devicePixelRatio);
  return x >= 0 && x < data.innerWidth && y >= 0 && y < data.innerHeight ? { x, y } : null;
}

export function browserPoint(x: number, y: number, bounds: { left: number; top: number; width: number; height: number }, width: number, height: number) {
  if (bounds.width <= 0 || bounds.height <= 0 || width <= 0 || height <= 0) return null;
  return { x: Math.max(0, Math.min(width - 1, Math.floor((x - bounds.left) * width / bounds.width))),
    y: Math.max(0, Math.min(height - 1, Math.floor((y - bounds.top) * height / bounds.height))) };
}

export function webdriverPath(sessionId: string): string {
  return `/sessions/${encodeURIComponent(sessionId)}/webdriver`;
}

export async function browserRequest<T>(sessionId: string, path: string, signal: AbortSignal, method = 'GET', body?: unknown, timeoutMs = 150_000): Promise<T> {
  try {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 150_000) throw new Error();
    path = path.replace(/^\//, '');
    const options = { signal, timeoutMs, headers: { 'X-RDF-WebDriver-Client': 'manual' } };
    type Reply = { value: T & { error?: string } };
    const result = method === 'POST'
      ? await apiRequest<Reply>(`/sessions/${encodeURIComponent(sessionId)}/webdriver/${path}`, { ...options, method: 'POST', body: jsonBody(body ?? {}) })
      : method === 'DELETE'
        ? await apiRequest<Reply>(`/sessions/${encodeURIComponent(sessionId)}/webdriver/${path}`, { ...options, method: 'DELETE' })
        : await apiRequest<Reply>(`/sessions/${encodeURIComponent(sessionId)}/webdriver/${path}`, { ...options, method: 'GET' });
    if (!result || !Object.hasOwn(result, 'value')) throw new Error();
    if (result.value?.error) throw new BrowserDriverError(200, result.value.error === 'invalid session id' ? 'invalid session id' : 'webdriver error');
    return result.value;
  } catch (cause) {
    if (signal.aborted) throw cause;
    if (cause instanceof BrowserDriverError) throw cause;
    // Neither HTTP diagnostics nor W3C messages are safe to render (they can contain URLs or paths).
    throw new BrowserDriverError(cause instanceof ApiError ? cause.status : 0, cause instanceof ApiError ? cause.protocolCode : undefined);
  }
}

export function driverPath(driver: string, command: string): string {
  if (typeof driver !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(driver)) throw new Error(t('browser.failed'));
  return `/session/${driver}${command}`;
}
