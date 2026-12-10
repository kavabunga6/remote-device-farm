import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, BrowserDriverError, deferred, flush, harness, session, statusReply, uiHarness, user } from './browser-test-support.mjs';

test('starting leases poll metadata without starting WebDriver or polling PNG', async () => {
  const h = await harness(statusReply());
  h.switch(user, { ...session, status: 'starting' }); h.metadataReply({ ...session, status: 'starting' });
  h.render(); await h.render().connect(); assert.equal(h.calls.length, 0);
  h.metadataReply(session); await h.tick(3000);
  assert.equal(h.render().active, true); assert.equal(h.calls.length, 0);
  await h.render().connect(); h.render(); await h.advance(9000);
  assert.equal(h.render().driver, 'created'); assert.equal(h.calls.some(call => call[1].includes('screenshot')), false); h.unmount();
});

test('a confirmed closed browser is detected without creating a driver and reopens only on request', async () => {
  let closed = false, reopened = false;
  const normal = statusReply('manual');
  const h = await harness(async (...args) => {
    if (args[1] === '/status' && closed) return { ready: true, farmController: 'manual', farmBrowserClosed: true };
    if (args[1] === '/session') { closed = false; reopened = true; return { sessionId: 'reopened' }; }
    if (args[1] === '/status' && reopened) return { ready: false, farmController: 'manual', farmSessionId: 'reopened' };
    return normal(...args);
  });
  h.render(); await h.advance(6000); assert.equal(h.calls.length, 0);
  await h.render().connect(); closed = true; await h.tick(3000); await flush();
  assert.equal(h.render().closed, true); assert.equal(h.render().driver, ''); assert.equal(h.render().session.id, session.id);
  await h.advance(6000); assert.equal(h.calls.some(call => call[1] === '/session'), false);
  await h.render().nativeKey('Enter'); assert.equal(h.calls.some(call => call[1] === '/browser/input'), false);
  await h.render().connect(); assert.equal(h.render().closed, false); assert.equal(h.render().driver, 'reopened');
  await h.render().connect(); assert.equal(h.calls.filter(call => call[1] === '/session').length, 1); h.unmount();
});

test('stalled liveness checks do not block authorization refreshes or write after revocation', async () => {
  const pending = deferred(); let probe = false;
  const normal = statusReply('manual');
  const h = await harness(async (...args) => probe && args[1] === '/status' ? pending.promise : normal(...args));
  await h.render().connect(); probe = true; await h.tick(3000);
  const reads = h.metadata.length, signal = h.calls.at(-1)[2];
  h.metadataReply(new ApiError('private', 403)); await h.tick(3000);
  assert.ok(h.metadata.length > reads); assert.equal(signal.aborted, true);
  pending.resolve({ ready: true, farmController: 'manual', farmBrowserClosed: true }); await flush();
  assert.equal(h.render().session, null); assert.equal(h.render().closed, false);
  assert.equal(h.calls.some(call => call[1] === '/session'), false); h.unmount();
});

test('a closure flag cannot transfer an automation controller to manual ownership', async () => {
  let changed = false;
  const normal = statusReply('manual');
  const h = await harness(async (...args) => changed && args[1] === '/status'
    ? { ready: true, farmController: 'automation', farmBrowserClosed: true } : normal(...args));
  await h.render().connect(); changed = true; await h.tick(3000); await flush();
  assert.equal(h.render().closed, false); assert.equal(h.render().driver, '');
  await h.render().connect(); assert.equal(h.render().error, 'browser.conflict');
  assert.equal(h.calls.some(call => call[1] === '/session'), false); h.unmount();
});

for (const field of ['leaseExpiresAt', 'expiresAt', 'idleExpiresAt']) test(`${field} expires locally while hidden`, async () => {
  const h = await harness(statusReply('manual'));
  const lease = { ...session, [field]: new Date(h.now + 5000).toISOString() };
  h.switch(user, lease); h.metadataReply(lease); await h.render().connect(); h.render();
  await h.visibility('hidden'); assert.equal(h.render().viewReady, false);
  const reads = h.metadata.length, requests = h.calls.length;
  await h.advance(6000); const expired = h.render();
  assert.equal(expired.driver, ''); assert.equal(expired.active, false);
  await expired.command('/back'); await expired.connect();
  assert.equal(h.calls.length, requests); assert.equal(h.metadata.length, reads); h.unmount();
});

test('visibility return revalidates metadata before allowing video and input', async () => {
  const h = await harness(statusReply('manual')); await h.render().connect(); h.render();
  await h.visibility('hidden'); assert.equal(h.render().viewReady, false);
  const pending = deferred(); h.metadataReply(pending.promise); const requests = h.calls.length;
  await h.visibility('visible'); await h.render().typeText('not sent');
  assert.equal(h.render().viewReady, false); assert.equal(h.calls.length, requests);
  pending.resolve(session); await flush(); assert.equal(h.render().viewReady, true); h.unmount();
});

for (const code of ['no such element', 'stale element reference', 'http error', 'invalid session id']) test(`driver 404 ${code} is not a missing farm lease`, async () => {
  let fail = false;
  const h = await harness(async (...args) => { if (fail) throw new BrowserDriverError(404, code); return statusReply('manual')(...args); });
  await h.render().connect(); h.render(); fail = true; await h.render().command('/back');
  const view = h.render(); assert.equal(view.session.id, session.id);
  assert.equal(view.driver, code === 'invalid session id' ? '' : 'existing'); assert.deepEqual(h.missing, []);
  assert.equal(view.closed, code === 'invalid session id');
  assert.equal(view.error, code === 'invalid session id' ? '' : 'browser.failed'); h.unmount();
});

test('only metadata 404 reports a missing farm session', async () => {
  const h = await harness(statusReply('manual')); await h.render().connect(); h.render();
  h.metadataReply(new ApiError('private diagnostics', 404)); await h.tick(3000);
  assert.equal(h.render().session, null); assert.equal(h.render().driver, ''); assert.deepEqual(h.missing, [session.id]); h.unmount();
});

test('benign metadata references preserve the manual binding', async () => {
  const h = await harness(statusReply()); await h.render().connect(); h.render();
  const requests = h.calls.length;
  h.switch(user, { ...session, label: 'Updated label' }); h.render();
  assert.equal(h.render().driver, 'created'); assert.equal(h.render().session.label, 'Updated label');
  assert.equal(h.calls.length, requests); await h.render().connect();
  assert.equal(h.calls.filter(call => call[1] === '/session').length, 1); h.unmount();
});

test('only deliberate authorized metadata refresh advances the video epoch without touching WebDriver', async () => {
  const h = await harness(statusReply('manual')); await h.render().connect(); h.render();
  const epoch = h.render().videoEpoch;
  await h.tick(3000); assert.equal(h.render().videoEpoch, epoch);
  const requests = h.calls.length;
  const pending = deferred(); h.metadataReply(pending.promise);
  const reconnect = h.render().reconnectVideo(); assert.equal(h.render().videoEpoch, epoch);
  pending.resolve(session); await reconnect; assert.equal(h.render().videoEpoch, epoch + 1);
  assert.equal(h.render().driver, 'existing'); assert.equal(h.calls.length, requests);
  h.metadataReply({ ...session, capabilities: ['webdriver'] }); await h.render().reconnectVideo();
  assert.equal(h.render().videoEpoch, epoch + 1); assert.equal(h.render().driver, 'existing');
  h.metadataReply({ ...session, ownerId: 'other' }); await h.render().reconnectVideo();
  assert.equal(h.render().videoEpoch, epoch + 1); assert.equal(h.render().session, null); h.unmount();
});

for (const operation of [hook => hook.click({ x: 1, y: 2 }), hook => hook.typeText('private'), hook => hook.pressKey('Enter'), hook => hook.page(true), hook => hook.scroll(100)]) {
  test(`frame health is checked when deferred desktop input executes: ${operation}`, async () => {
    const pending = deferred();
    const h = await harness(async (...args) => args[1].endsWith('/back') ? pending.promise : statusReply('manual')(...args));
    await h.render().connect(); const hook = h.render();
    const running = hook.command('/back'), queued = operation(hook), requests = h.calls.filter(call => call[3] === 'POST').length;
    h.health(false); pending.resolve(null); await Promise.all([running, queued]);
    await operation(hook); assert.equal(h.calls.filter(call => call[3] === 'POST').length, requests); assert.equal(h.render().driver, 'existing');
    assert.equal(h.render().error, ''); h.unmount();
  });
}

test('fullscreen follows native change events, restores focus and never leaks rejection details', async () => {
  const document = Object.assign(new EventTarget(), { fullscreenEnabled: true, documentElement: { requestFullscreen() {} }, fullscreenElement: null });
  let focused = 0, rejected = false;
  const node = { async requestFullscreen() { if (rejected) throw new Error('private path'); document.fullscreenElement = node; document.dispatchEvent(new Event('fullscreenchange')); } };
  document.exitFullscreen = async () => { document.fullscreenElement = null; document.dispatchEvent(new Event('fullscreenchange')); };
  const h = await uiHarness('useScreenFullscreen', { document });
  let hook = h.render(true, 'owner'); hook.screenRef.current = node; hook.buttonRef.current = { focus() { focused++; } };
  await hook.toggle(); hook = h.render(true, 'owner'); assert.equal(hook.active, true);
  await document.exitFullscreen(); assert.equal(h.render(true, 'owner').active, false); assert.equal(focused, 1);
  rejected = true; await h.render(true, 'owner').toggle(); assert.equal(h.render(true, 'owner').failed, true);
  h.unmount();
});

test('unsupported fullscreen with no mounted screen never claims ownership or attempts an exit', async () => {
  const document = Object.assign(new EventTarget(), { documentElement: {}, fullscreenElement: null });
  const h = await uiHarness('useScreenFullscreen', { document });
  h.render(false, 'owner'); const hook = h.render(false, 'owner');
  assert.equal(hook.supported, false); assert.equal(hook.active, false);
  await hook.toggle(); h.unmount();
});

for (const revoke of ['unmount', 'scope', 'permission']) test(`late fullscreen completion is exited after ${revoke} without stale writes`, async () => {
  const pending = deferred();
  const document = Object.assign(new EventTarget(), { fullscreenEnabled: true, documentElement: { requestFullscreen() {} }, fullscreenElement: null });
  const node = { async requestFullscreen() { await pending.promise; document.fullscreenElement = node; document.dispatchEvent(new Event('fullscreenchange')); } };
  document.exitFullscreen = async () => { document.fullscreenElement = null; document.dispatchEvent(new Event('fullscreenchange')); };
  const h = await uiHarness('useScreenFullscreen', { document });
  const hook = h.render(true, 'owner'); hook.screenRef.current = node;
  const running = hook.toggle();
  if (revoke === 'unmount') h.unmount(); else h.render(revoke !== 'permission', revoke === 'scope' ? 'other' : 'owner');
  const writes = h.writes; pending.resolve(); await running;
  assert.equal(document.fullscreenElement, null);
  if (revoke === 'unmount') assert.equal(h.writes, writes);
  h.unmount();
});

test('scroll is single flight and stops on hidden, revoked or unhealthy video', async () => {
  const pending = deferred();
  const h = await harness(async (...args) => args[1].endsWith('/actions') ? pending.promise : statusReply('manual')(...args));
  await h.render().connect(); let hook = h.render();
  const first = hook.scroll(800); await Promise.all(Array.from({ length: 100 }, () => hook.scroll(300)));
  await flush();
  assert.equal(h.calls.filter(call => call[1].endsWith('/actions')).length, 1);
  assert.equal(h.render().busy, false);
  const signal = h.calls.at(-1)[2]; await h.visibility('hidden'); assert.equal(signal.aborted, true);
  pending.resolve(); await first; await hook.scroll(100);
  assert.equal(h.calls.filter(call => call[1].endsWith('/actions')).length, 1);
  await h.visibility('visible'); h.health(false); hook = h.render(); await hook.scroll(100);
  h.health(true); h.switch({ ...user, permissions: ['sessions.view'] }); h.render(); await hook.scroll(100);
  assert.equal(h.calls.filter(call => call[1].endsWith('/actions')).length, 1); h.unmount();
});

test('native keyboard waits for wheel input without disabling or blurring the viewer', async () => {
  const pending = deferred();
  const h = await harness(async (...args) => args[1].endsWith('/actions') ? pending.promise : statusReply('manual')(...args));
  await h.render().connect(); const hook = h.render();
  const wheel = hook.scroll(200); await flush();
  const typing = hook.nativeText('example.com');
  assert.equal(h.render().busy, false);
  assert.equal(h.calls.some(call => call[1] === '/browser/input'), false);
  pending.resolve(null); await Promise.all([wheel, typing]);
  assert.deepEqual(h.calls.filter(call => call[1] === '/browser/input').map(call => call[4]),
    [{ driverId: 'existing', kind: 'text', text: 'example.com' }]);
  await hook.nativeKey('Enter'); await hook.nativeClick({ x: 320, y: 62 });
  assert.equal(h.render().busy, false); h.unmount();
});

for (const cancel of ['focus', 'hidden', 'permission', 'health']) test(`queued native input is discarded after ${cancel} changes`, async () => {
  const pending = deferred(); let focused = true;
  const h = await harness(async (...args) => args[1].endsWith('/actions') ? pending.promise : statusReply('manual')(...args));
  await h.render().connect(); const hook = h.render();
  const wheel = hook.scroll(200); await flush();
  const typing = hook.nativeKey('Enter', () => focused);
  if (cancel === 'focus') focused = false;
  if (cancel === 'hidden') await h.visibility('hidden');
  if (cancel === 'permission') { h.switch({ ...user, permissions: ['sessions.view'] }); h.render(); }
  if (cancel === 'health') h.health(false);
  pending.resolve(null); await Promise.all([wheel, typing]);
  assert.equal(h.calls.some(call => call[1] === '/browser/input'), false);
  assert.equal(h.render().busy, false); h.unmount();
});

test('current URL reads require a manual connection and late results cannot cross account scopes', async () => {
  const pending = deferred();
  const h = await harness(async (...args) => args[1].endsWith('/url') ? pending.promise : statusReply('manual')(...args));
  h.render(); await h.tick(3000); assert.equal(h.calls.length, 0);
  const running = h.render().connect(); await flush();
  assert.equal(h.calls.at(-1)[1], '/session/existing/url');
  const signal = h.calls.at(-1)[2];
  h.switch({ ...user, permissions: ['sessions.view'] }); h.render();
  assert.equal(signal.aborted, true);
  pending.resolve('https://private.example/'); await running;
  assert.equal(h.render().currentUrl, 'about:blank'); h.unmount();
});

test('automation conflict revokes scroll and requires an explicit new connection', async () => {
  let denied = false;
  const h = await harness(async (...args) => {
    if (denied) throw new BrowserDriverError(409);
    return statusReply('manual')(...args);
  });
  await h.render().connect(); const hook = h.render(); denied = true;
  await hook.scroll(100); const requests = h.calls.length;
  assert.equal(h.render().driver, ''); assert.equal(h.render().error, 'browser.conflict');
  await hook.scroll(100); assert.equal(h.calls.length, requests); h.unmount();
});

test('removing video capability revokes desktop input but preserves the WebDriver binding', async () => {
  const h = await harness(statusReply('manual')); await h.render().connect(); const hook = h.render();
  const requests = h.calls.filter(call => call[1] !== '/status').length;
  h.metadataReply({ ...session, capabilities: ['webdriver'] }); await h.tick(3000);
  await hook.click({ x: 1, y: 2 }); await hook.typeText('not sent'); await hook.pressKey('Enter'); await hook.page(true);
  assert.equal(h.calls.filter(call => call[1] !== '/status').length, requests); assert.equal(h.render().driver, 'existing'); h.unmount();
});

for (const operation of [hook => hook.click({ x: 1, y: 2 }), hook => hook.typeText('private'), hook => hook.pressKey('Enter'), hook => hook.page(true), hook => hook.scroll(100), hook => hook.navigate('https://example.com')]) {
  test(`metadata revocation aborts stalled commands and discards every deferred input: ${operation}`, async () => {
    const pending = deferred();
    const h = await harness(async (...args) => args[1].endsWith('/back') ? pending.promise : statusReply('manual')(...args));
    await h.render().connect(); const hook = h.render();
    const running = hook.command('/back'), queued = operation(hook);
    const signal = h.calls.at(-1)[2], requests = h.calls.length;
    h.metadataReply({ ...session, status: 'stopping' }); await h.tick(3000);
    assert.equal(signal.aborted, true); assert.equal(h.render().driver, '');
    pending.resolve(null); await Promise.all([running, queued]);
    assert.equal(h.calls.length, requests); h.unmount();
  });
}
