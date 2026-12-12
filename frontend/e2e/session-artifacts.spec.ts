import { expect, test, type Page } from '@playwright/test';
import { fixture, id } from './browser-session-fixture';

async function artifacts(page: Page, options: Parameters<typeof fixture>[1] = {}) {
  const h = await fixture(page, options);
  const item = (artifactId: string, kind: string, filename: string, contentType: string) => ({ id: artifactId, sessionId: id, kind, filename, contentType,
    size: 64, sha256: 'a'.repeat(64), state: 'ready', createdAt: '2026-12-01T12:00:00Z', expiresAt: '2026-12-08T12:00:00Z',
    failureCode: null as string | null, metadata: { notes: 'private metadata notes', path: 'https://private/internal' } });
  const state = { items: [item('html', 'report', 'unsafe.html', 'text/html'), item('log', 'log', 'device.log', 'text/plain')],
    actions: [] as string[], downloads: [] as string[], status: 200, reads: 0, stopNull: false, keepPending: false };
  await page.route(`**/api/sessions/${id}/artifacts`, route => {
    state.reads++;
    return route.fulfill({ status: state.status, json: state.status === 200 ? { artifacts: state.items } : { error: 'private server diagnostics' } });
  });
  await page.route(`**/api/sessions/${id}/artifacts/video/*`, route => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1)!; state.actions.push(action);
    const video = { ...item('recording', 'video', 'recording.mp4', 'video/mp4'), state: action === 'start' || state.keepPending ? 'pending' : 'ready' };
    state.items = [video, ...state.items.filter(value => value.id !== video.id)];
    return route.fulfill({ status: action === 'start' ? 202 : 200, json: { artifactId: action === 'stop' && state.stopNull ? null : video.id } });
  });
  await page.route('**/api/artifacts/*/download', route => {
    state.downloads.push(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: '<script>window.artifactExecuted=true</script>' });
  });
  await page.route('**/api/artifacts/*', route => {
    expect(route.request().method()).toBe('DELETE');
    const artifactId = new URL(route.request().url()).pathname.split('/').at(-1)!; state.actions.push('delete:' + artifactId);
    state.items = state.items.filter(value => value.id !== artifactId);
    return route.fulfill({ status: 204 });
  });
  return { ...h, artifacts: state };
}

async function openArtifacts(page: Page) {
  await page.goto(`/#/session/${id}`);
  await page.getByRole('tab', { name: 'Session artifacts', exact: true }).click();
  return page.getByRole('region', { name: 'Session artifacts', exact: true });
}

test('shared panel lists all kinds, records only through server actions and safely downloads then deletes', async ({ page }) => {
  const h = await artifacts(page), panel = await openArtifacts(page);
  await expect(panel).toContainText('unsafe.html'); await expect(panel).toContainText('device.log');
  await expect(panel).not.toContainText('private metadata notes'); await expect(panel).not.toContainText('https://private/internal');
  await expect(panel).toContainText('text/html'); await expect(panel).toContainText('64 byte');
  await panel.getByRole('combobox', { name: 'Type', exact: true }).selectOption('log');
  await expect(panel).not.toContainText('unsafe.html');
  await panel.getByRole('combobox').selectOption('');
  await panel.getByRole('button', { name: 'Start server recording', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Stop server recording', exact: true })).toBeVisible();
  await expect(panel).toContainText('Pending');
  await expect.poll(() => h.artifacts.reads).toBeGreaterThanOrEqual(2);
  await panel.getByRole('button', { name: 'Stop server recording', exact: true }).click();
  await expect.poll(() => h.artifacts.actions).toEqual(['start', 'stop']);
  await expect.poll(() => h.artifacts.reads).toBeGreaterThanOrEqual(3);
  const row = panel.getByRole('listitem').filter({ hasText: 'unsafe.html' });
  const downloadEvent = page.waitForEvent('download');
  await row.getByRole('button', { name: 'Download', exact: true }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe('unsafe.html'); expect(download.url()).toMatch(/^blob:/);
  expect(h.artifacts.downloads).toHaveLength(1); expect(h.artifacts.downloads[0]).toMatch(/\/api\/artifacts\/html\/download$/);
  expect(await page.evaluate(() => (window as any).artifactExecuted)).toBeUndefined();
  await expect(panel.locator('iframe')).toHaveCount(0);
  await row.getByRole('button', { name: 'Delete', exact: true }).click();
  expect(h.artifacts.actions).not.toContain('delete:html');
  await expect(row).toContainText('Permanently delete');
  await row.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(panel).not.toContainText('unsafe.html');
  expect(h.artifacts.actions).toContain('delete:html'); expect(h.commands).toEqual([]);
});

test('owner with view-only permission sees metadata without file or recording actions', async ({ page }) => {
  const h = await artifacts(page, { permissions: ['sessions.view'] }), panel = await openArtifacts(page);
  await expect(panel).toContainText('device.log');
  await expect(panel.getByRole('button', { name: /recording|Download|Delete/ })).toHaveCount(0);
  expect(h.artifacts.actions).toEqual([]); expect(h.artifacts.downloads).toEqual([]);
});

test('an authorized administrator can list another owners artifacts without starting a recording', async ({ page }) => {
  const h = await artifacts(page, { owner: 'other', permissions: ['sessions.view', 'sessions.files', 'sessions.manageAll'] });
  const panel = await openArtifacts(page); await expect(panel).toContainText('device.log');
  await expect(panel.getByRole('button', { name: /recording|Delete/ })).toHaveCount(0);
  expect(h.artifacts.actions).toEqual([]);
});

test('pending recorder is recoverable on reopening the panel and can be explicitly stopped', async ({ page }) => {
  const h = await artifacts(page), panel = await openArtifacts(page);
  await panel.getByRole('button', { name: 'Start server recording', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Stop server recording', exact: true })).toBeVisible();
  await page.reload(); await page.getByRole('tab', { name: 'Session artifacts', exact: true }).click();
  await page.getByRole('button', { name: 'Stop server recording', exact: true }).click();
  await expect.poll(() => h.artifacts.actions).toEqual(['start', 'stop']);
});

test('an inactive browser cannot start recording but a retained pending recorder can still be stopped', async ({ page }) => {
  const h = await artifacts(page, { status: 'stopped' });
  h.artifacts.items.push({ ...h.artifacts.items[0], id: 'recording', kind: 'video', filename: 'recording.mp4', contentType: 'video/mp4', state: 'pending' });
  const panel = await openArtifacts(page);
  await expect(panel.getByRole('button', { name: 'Start server recording', exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Stop server recording', exact: true }).click();
  await expect.poll(() => h.artifacts.actions).toEqual(['stop']);
});

test('null stop acknowledgement uses the known pending ID and refreshes without inventing ready metadata', async ({ page }) => {
  const h = await artifacts(page); h.artifacts.stopNull = true; h.artifacts.keepPending = true;
  const panel = await openArtifacts(page);
  await panel.getByRole('button', { name: 'Start server recording', exact: true }).click();
  await panel.getByRole('button', { name: 'Stop server recording', exact: true }).click();
  await expect.poll(() => h.artifacts.reads).toBeGreaterThanOrEqual(3);
  await expect(panel.getByRole('button', { name: 'Stop server recording', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Start server recording', exact: true })).toBeDisabled();
  await expect(panel.getByRole('listitem').filter({ hasText: 'recording.mp4' })).toContainText('Pending');
  expect(h.artifacts.actions).toEqual(['start', 'stop']);
});

test('failed artifacts show failure and permitted actions without machine codes or private notes', async ({ page }) => {
  const h = await artifacts(page);
  h.artifacts.items[0] = { ...h.artifacts.items[0], state: 'failed', failureCode: 'artifact_write_failed' };
  const panel = await openArtifacts(page);
  await expect(panel).toContainText('Failed'); await expect(panel).not.toContainText('artifact_write_failed');
  await expect(panel).not.toContainText('private metadata notes'); await expect(panel).not.toContainText('https://private/internal');
  await expect(panel.getByRole('listitem').filter({ hasText: 'unsafe.html' }).getByRole('button', { name: 'Download', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('listitem').filter({ hasText: 'unsafe.html' }).getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
});

test('malformed diagnostic failure text is rejected rather than displayed', async ({ page }) => {
  const h = await artifacts(page);
  h.artifacts.items[0] = { ...h.artifacts.items[0], state: 'failed', failureCode: 'private https://private/internal password' };
  const panel = await openArtifacts(page);
  await expect(panel.getByRole('alert')).toBeVisible();
  await expect(panel).not.toContainText('https://private/internal'); await expect(panel).not.toContainText('password');
});

for (const options of [{ owner: 'someone-else' }, { access: 'view' }, { access: 'control' }]) test(`artifact isolation ${JSON.stringify(options)}`, async ({ page }) => {
  const h = await artifacts(page, options); await page.goto(`/#/session/${id}`);
  await expect(page.locator('.browser-session [role=alert]')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Session artifacts', exact: true })).toHaveCount(0);
  expect(h.artifacts.reads).toBe(0);
});

test('unsupported artifact API is explicit, not a fabricated empty success', async ({ page }) => {
  const h = await artifacts(page); h.artifacts.status = 404;
  const panel = await openArtifacts(page);
  await expect(panel).toContainText('Session artifacts are unavailable');
  await expect(panel.getByRole('button', { name: 'Start server recording', exact: true })).toHaveCount(0);
  await expect(panel).not.toContainText('No saved artifacts');
  await expect(panel).not.toContainText('private server diagnostics');
});

test('permission denial clears previously listed files and prevents subsequent actions', async ({ page }) => {
  const h = await artifacts(page), panel = await openArtifacts(page);
  await expect(panel).toContainText('unsafe.html'); h.artifacts.status = 403;
  await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(panel).not.toContainText('unsafe.html');
  await expect(panel.getByRole('button', { name: /recording|Download|Delete/ })).toHaveCount(0);
  expect(h.artifacts.actions).toEqual([]);
});

test('retained artifacts remain reachable from ended rental history', async ({ page }) => {
  const h = await artifacts(page);
  await page.route('**/api/me/rentals?*', route => route.fulfill({ json: { rentals: [{ id: 'rental', sessionId: id, ownerUserId: 'browser-owner',
    profileName: 'Ended browser', hostName: 'Native node', createdAt: '2026-12-01T12:00:00Z', endedAt: '2026-12-01T13:00:00Z' }], nextCursor: null } }));
  await page.goto('/#/account/history');
  await page.locator('.settings-rental .session-artifacts-disclosure > summary').click();
  const panel = page.getByRole('region', { name: 'Session artifacts', exact: true });
  await expect(panel).toContainText('device.log');
  await expect(panel.getByRole('button', { name: /recording/ })).toHaveCount(0);
  expect(h.artifacts.reads).toBeGreaterThan(0);
});

for (const [kind, tabId, theme, width] of [
  ['emulator', 'artifacts', 'light', 1440], ['ios-simulator', 'ios-artifacts', 'dark', 1100],
] as const) test(`${kind} session files detach, minimize and return to the tools`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const h = await artifacts(page, { kind, theme });
  Object.assign(h.session, { platform: kind === 'emulator' ? 'android' : 'ios', capabilities: ['screenshot', 'device-info'] });
  await page.goto(`/#/session/${id}`);
  const tab = page.locator('#tool-tab-' + tabId);
  await tab.click();
  await expect(page.getByRole('tabpanel', { name: 'Session artifacts' })).toContainText('device.log');
  const readout = page.locator('.device-status .stream-fps');
  await expect(readout).toBeVisible();
  const badge = (await readout.boundingBox())!, screen = (await page.locator('.device-screen').boundingBox())!;
  expect(badge.x + badge.width <= screen.x || screen.x + screen.width <= badge.x ||
    badge.y + badge.height <= screen.y || screen.y + screen.height <= badge.y).toBe(true);
  await page.locator('[data-workspace-choice=desk]').click();
  await tab.press('Alt+Enter');
  const widget = page.locator(`[data-window="widget:${tabId}"]`);
  await expect(widget).toContainText('device.log');
  await widget.locator('[data-window-minimize]').click();
  await expect(widget).toBeHidden();
  await page.locator(`[data-desk-restore="widget:${tabId}"]`).click();
  await widget.locator('.desk-widget-dock').click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel', { name: 'Session artifacts' })).toContainText('device.log');
});

test('Android session files become available after startup and load on demand', async ({ page }) => {
  const h = await artifacts(page, { kind: 'usb-android', status: 'starting', permissions: ['sessions.view', 'sessions.files'] });
  Object.assign(h.session, { platform: 'android', capabilities: ['device-info', 'screenshot'] });
  await page.goto(`/#/session/${id}`);
  const progress = page.locator('.session-startup-progress');
  const files = page.getByRole('tab', { name: 'Session artifacts', exact: true });
  await expect(page.locator('.session-artifacts-disclosure')).toHaveCount(0);
  await expect(progress).toBeVisible();
  await expect(files).toHaveCount(0);
  expect(h.artifacts.reads).toBe(0);
  h.session.state = 'running';
  await expect(progress).toHaveCount(0);
  await expect(files).toBeVisible();
  expect(h.artifacts.reads).toBe(0);
  await files.click();
  const panel = page.getByRole('region', { name: 'Session artifacts', exact: true });
  await expect(panel).toContainText('device.log');
  await expect(panel.getByRole('button', { name: /recording/ })).toHaveCount(0);
  expect(h.artifacts.reads).toBeGreaterThan(0);
});

for (const [width, theme, scale, language] of [[1440, 'light', 1, 'en'], [1440, 'dark', 1, 'en'], [390, 'light', 1.5, 'ar'], [390, 'dark', 1.5, 'ar'], [1280, 'dark', 1.5, 'de']] as const) test(`artifact layout ${width} ${theme} ${language}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await artifacts(page, { theme, scale, language });
  await page.goto(`/#/session/${id}`); await page.locator('#tool-tab-browser-artifacts').click();
  await expect(page.locator('.session-artifacts-list li')).toHaveCount(2);
  const date = page.locator('.session-artifacts time').first();
  const expected = await page.evaluate(locale => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date('2026-12-01T12:00:00Z')), language === 'en' ? 'en-US' : language === 'de' ? 'de-DE' : 'ar');
  await expect(date).toHaveText(expected); await expect(date).toHaveAttribute('title', '2026-12-01T12:00:00Z');
  const visible = await page.locator('.session-artifacts').innerText();
  expect(visible).not.toContain('2026-12-01T12:00:00Z'); expect(visible).not.toContain('2026-12-08T12:00:00Z');
  expect(visible).not.toContain('a'.repeat(64)); expect(visible).not.toContain('text/html');
  await page.evaluate(() => document.fonts.ready);
  const box = await page.locator('.session-artifacts').evaluate(element => ({ right: element.getBoundingClientRect().right, overflow: element.scrollWidth - element.clientWidth }));
  expect(box.right).toBeLessThanOrEqual(width); expect(box.overflow).toBeLessThanOrEqual(1);
});

test('artifact types use human labels with a safe unknown fallback and technical details stay collapsed', async ({ page }) => {
  const h = await artifacts(page);
  const kinds = ['video', 'screenshot', 'log', 'report', 'trace', 'har', 'private_unknown_kind'];
  h.artifacts.items = kinds.map(kind => ({ ...h.artifacts.items[0], id: kind, kind, filename: 'saved-file' }));
  const panel = await openArtifacts(page), select = panel.getByRole('combobox');
  await expect(select.locator('option')).toHaveText(['All types', 'HTTP archive (HAR)', 'Log', 'Unknown', 'Report', 'Screenshot', 'Trace', 'Video']);
  await expect(panel).not.toContainText('private_unknown_kind');
  const row = panel.getByRole('listitem').first(), hash = row.locator('code');
  await expect(hash).not.toBeVisible();
  const summary = row.locator('.artifact-details summary'); await summary.focus(); await page.keyboard.press('Enter');
  await expect(hash).toBeVisible(); await expect(hash).toHaveText('a'.repeat(64));
  await page.keyboard.press('Enter'); await expect(hash).not.toBeVisible();
  expect(h.artifacts.actions).toEqual([]);
});
