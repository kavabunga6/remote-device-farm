import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const result = await build({ entryPoints: ['bundle-budget.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const { bundleBudget } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
const chunk = (fileName, bytes, extra = {}) => ({ type: 'chunk', fileName, code: 'x'.repeat(bytes), imports: [], ...extra });
const check = bundle => bundleBudget().generateBundle.call({ error: message => { throw new Error(message); } }, {}, bundle);

test('bundle budgets accept separate features and deduplicate shared startup dependencies', () => {
  check({
    'index.js': chunk('index.js', 100_000, { isEntry: true, imports: ['react.js', 'messages.js'] }),
    'react.js': chunk('react.js', 220_000, { imports: ['messages.js'] }),
    'messages.js': chunk('messages.js', 450_000),
    'session.js': chunk('session.js', 200_000),
  });
});

test('bundle budgets fail a large entry or feature rather than suppressing Vite warnings', () => {
  assert.throws(() => check({ 'index.js': chunk('index.js', 150_001, { isEntry: true }) }), /150000-byte/);
  assert.throws(() => check({ 'feature.js': chunk('feature.js', 500_001) }), /500000-byte/);
});

test('startup budgets include transitive imports, tolerate cycles and exclude lazy chunks', () => {
  const bundle = {
    'index.js': chunk('index.js', 100_000, { isEntry: true, imports: ['shared.js'], dynamicImports: ['feature.js'] }),
    'shared.js': chunk('shared.js', 350_000, { imports: ['messages.js', 'index.js'] }),
    'messages.js': chunk('messages.js', 350_001),
    'feature.js': chunk('feature.js', 500_000),
  };
  assert.throws(() => check(bundle), /initial JavaScript bytes/);
  bundle['messages.js'].code = 'x'.repeat(350_000);
  check(bundle);
});

test('worker assets and non-ASCII code are measured in emitted UTF-8 bytes', () => {
  assert.throws(() => check({ 'worker.js': { type: 'asset', fileName: 'worker.js', source: Buffer.alloc(500_001) } }), /500000-byte/);
  assert.throws(() => check({ 'text.js': { ...chunk('text.js', 0), code: '\u20ac'.repeat(166_667) } }), /500000-byte/);
});
