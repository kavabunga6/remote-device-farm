import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// env-api.ts imports ./api (browser code); the tests only need the pure presets and patterns.
const entry = fileURLToPath(new URL('./src/env-api.ts', import.meta.url));
const bundle = await build({ entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
const m = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

test('package pattern matches the agent rules', () => {
  assert.ok(m.PACKAGE_RE.test('com.example.app'));
  for (const bad of ['com', 'com.example; reboot', '1a.b', 'a..b', 'a.b\n']) assert.ok(!m.PACKAGE_RE.test(bad), bad);
});

test('network selection matches the agent and preserves non-preset pairs', async () => {
  const { NETWORK_PROFILES } = await import('../agent/src/env-tools.mjs');
  for (const [profile, [speed, delay]] of Object.entries(NETWORK_PROFILES)) {
    const expected = profile === '4g' ? 'lte' : profile;
    assert.equal(m.networkValue({ profile }), expected);
    assert.equal(m.networkValue({ speed, delay }), expected);
  }
  for (const speed of ['full', 'gsm', 'hsdpa', '1', '123:456', '1000000']) {
    for (const delay of ['none', 'edge', '0', '50:100', '60000']) {
      const match = Object.entries(NETWORK_PROFILES).find(([, v]) => v[0] === speed && v[1] === delay);
      assert.equal(m.networkValue({ speed, delay }), match?.[0] ?? `-netspeed ${speed} · -netdelay ${delay}`);
    }
  }
});

test('city presets stay inside coordinate bounds', () => {
  for (const c of m.CITIES) assert.ok(Math.abs(c.lat) <= 90 && Math.abs(c.lon) <= 180);
  assert.ok(m.getTimeZones().length > 5 && m.NETWORK_PRESETS[0].id === 'full');
});
