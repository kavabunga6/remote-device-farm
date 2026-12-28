import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
const load = async path => {
  const result = await build({ entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
};
const progress = await load('./src/startup-progress.ts');

test('slow response notice uses Android container CPU, software rendering and the original running timestamp', () => {
  const start = Date.UTC(2026, 8, 10, 12);
  const base = { status: 'running', deviceKind: 'emulator', startedAt: new Date(start).toISOString(),
    createdAt: new Date(start - 900_000).toISOString(), gpuMode: 'software', launchOptions: { cpu: 9 } };
  for (const cpu of [undefined, null, 0, -1, 1, 4, 9, 9.5, '9', 10, 11, 16, NaN]) {
    for (const gpuMode of ['software', 'nvidia', null, undefined]) {
      for (const elapsed of [-1, 0, 1, 10_000, 179_999, 180_000, 180_001, 360_000]) {
        const session = { ...base, gpuMode, launchOptions: { cpu, guestCores: 2 } };
        const visible = [1, 4, 9].includes(cpu) && gpuMode === 'software' && elapsed >= 0 && elapsed < 180_000;
        assert.equal(progress.slowStartDeadline(session, start + elapsed), visible ? start + 180_000 : null,
          JSON.stringify({ cpu, gpuMode, elapsed }));
      }
    }
  }
  for (const patch of [{ recovering: true }, { status: 'starting' }, { status: 'stopping' }, { status: 'stopped' },
    { deviceKind: 'usb-android' }, { deviceKind: 'ios-simulator' }, { deviceKind: 'browser' },
    { startedAt: null }, { startedAt: 'bad' }, { launchOptions: undefined }]) {
    assert.equal(progress.slowStartDeadline({ ...base, ...patch }, start), null);
  }
  assert.equal(progress.slowStartDeadline(null, start), null);
});

test('startup progress never invents an overall percentage or carries one into the next stage', () => {
  assert.equal(progress.startupPercent(undefined), undefined);
  assert.equal(progress.startupPercent({ stage: 'creating' }), undefined);
  assert.equal(progress.startupPercent({ stage: 'ready', percent: 100 }), undefined);
  assert.equal(progress.startupPercent({ stage: 'ready', currentBytes: 100, totalBytes: 100 }), undefined);
  assert.equal(progress.startupSummary({ stage: 'ready', percent: 100 }), 'Подключаем экран');
  assert.equal(progress.startupPercent({ stage: 'downloading', currentBytes: 25, totalBytes: 100 }), 25);
  assert.equal(progress.startupPercent({ stage: 'booting', percent: NaN }), undefined);
  assert.equal(progress.startupPercent({ stage: 'unknown', percent: 50 }), undefined);
  assert.equal(progress.startupPercent({ stage: 'downloading', percent: 140 }), 100);
  assert.equal(progress.startupPercent({ stage: 'downloading', currentBytes: 0, totalBytes: 0 }), undefined);
  assert.match(progress.startupSummary({ stage: 'downloading', percent: 32 }), /32%$/);
  assert.equal(progress.startupTransfer({ stage: 'downloading', currentBytes: -1 }), undefined);
  assert.equal(progress.startupTransfer({ stage: 'downloading', currentBytes: 1024, totalBytes: 2048 }), '1 КиБ из 2 КиБ');
});
