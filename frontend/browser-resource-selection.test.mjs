import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
const result = await build({ entryPoints: [fileURLToPath(new URL('./src/browser-resource-selection.ts', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
const { concreteBrowserFilters, resourceFieldValue } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
const resource = (id, browserName, browserVersion, browserProfile, state = 'busy') => ({ id, kind: 'browser', state, browserName, browserVersion, browserProfile, hostId: 'host-' + id,
  selector: { kind: 'browser', browserName, browserVersion, browserProfile, hostId: 'host-' + id, deviceId: 'device-' + id } });

test('default is a concrete free configuration without pinning a host or device', () => {
  const rows = [resource('a', 'firefox', '131', 'esr'), resource('z', 'chromium', '156', 'managed', 'free')];
  const before = structuredClone(rows);
  assert.deepEqual(concreteBrowserFilters(rows, {}), { browserName: 'chromium', browserVersion: '156', browserProfile: 'managed' });
  assert.deepEqual(rows, before);
});

test('busy-only inventory still selects a concrete queued browser deterministically', () => {
  const rows = [resource('b', 'firefox', '131', 'esr'), resource('a', 'chromium', '156', 'managed')];
  assert.deepEqual(concreteBrowserFilters(rows, {}), concreteBrowserFilters([...rows].reverse(), {}));
  assert.deepEqual(concreteBrowserFilters(rows, {}), { browserName: 'chromium', browserVersion: '156', browserProfile: 'managed' });
});

test('polling order and availability changes do not replace a valid current choice', () => {
  const chosen = { browserName: 'firefox', browserVersion: '131', browserProfile: 'esr', hostId: 'host-b' };
  const rows = [resource('a', 'chromium', '156', 'managed', 'free'), resource('b', 'firefox', '131', 'esr')];
  assert.deepEqual(concreteBrowserFilters(rows, chosen), chosen);
  assert.deepEqual(concreteBrowserFilters([...rows].reverse().map(row => ({ ...row, state: 'free' })), chosen), chosen);
});

test('upstream changes choose only an advertised version/profile combination', () => {
  const rows = [resource('a', 'chromium', '156', 'managed'), resource('b', 'firefox', '131', 'esr'), resource('c', 'firefox', '132', 'debug')];
  assert.deepEqual(concreteBrowserFilters(rows, { browserName: 'firefox' }), { browserName: 'firefox', browserVersion: '131', browserProfile: 'esr' });
  assert.deepEqual(concreteBrowserFilters(rows, { browserName: 'firefox', browserVersion: '132' }), { browserName: 'firefox', browserVersion: '132', browserProfile: 'debug' });
});

test('missing selection remains explicit instead of silently retargeting a retry', () => {
  const prior = { browserName: 'firefox', browserVersion: '131', browserProfile: 'esr', hostId: 'previous-host' };
  assert.deepEqual(concreteBrowserFilters([resource('a', 'chromium', '156', 'managed', 'free')], prior), prior);
  assert.deepEqual(concreteBrowserFilters([], prior), prior);
});

test('empty or missing browser metadata never invents an engine or version', () => {
  assert.deepEqual(concreteBrowserFilters([], {}), {});
  assert.deepEqual(concreteBrowserFilters([{ id: 'unknown', kind: 'browser', selector: { kind: 'browser' } }], {}), {});
  const row = { id: 'legacy', kind: 'browser', selector: { kind: 'browser', browserName: 'chromium' } };
  assert.deepEqual(concreteBrowserFilters([row], {}), { browserName: 'chromium' });
  assert.equal(resourceFieldValue(row, 'browserName'), 'chromium');
});
