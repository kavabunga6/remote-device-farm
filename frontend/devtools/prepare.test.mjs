import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, rm, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { dependencies, safePath, validateLock, npmFiles, REVISION, BASE, NPM_SHA512 } from './prepare.mjs';
import { relayLocation, boot } from './open.mjs';

const id = '11111111-2222-4333-8444-555555555555', token = 'a'.repeat(43);
const relay = `/api/sessions/${id}/devtools?ticket=${token}`;
const location = value => new URL('https://debugger.example.invalid:8444/devtools/open.html#' + encodeURIComponent(value));

test('bootstrap binds WSS to its own host and exact lease ticket, replacing fragment before import without navigation', async () => {
  const calls = [];
  const url = location(relay), expected = '/devtools/open.html?wss=' + encodeURIComponent(url.host + relay);
  assert.equal(relayLocation(url), expected);
  await boot(url, { replaceState: (...args) => calls.push(['replace', ...args]) }, async () => { calls.push(['load']); },
    { setItem: (...args) => calls.push(['setting', ...args]) });
  assert.deepEqual(calls, [['replace', null, '', expected], ['setting', 'screencast-enabled', 'false'], ['load']]);
  assert.ok(!expected.includes('can_dock='));
});

test('bootstrap rejects raw debugger URLs, other origins, malformed/duplicate tickets, traversal, extra query and cleartext', async () => {
  for (const value of ['ws://127.0.0.1:9222/devtools/page/1', '//other.invalid' + relay, 'https://other.invalid' + relay,
    relay + '&x=1', relay + '&ticket=' + token, relay.replace(token, 'x'), relay.replace('/devtools?', '/../devtools?'),
    '/api/sessions/invalid/devtools?ticket=' + token, relay.replace('ticket=', 'ticket=%')]) {
    let called = false;
    await assert.rejects(boot(location(value), { replaceState() { called = true; } }, async () => { called = true; }));
    assert.equal(called, false);
  }
  const http = location(relay); http.protocol = 'http:'; assert.throws(() => relayLocation(http));
  const query = location(relay); query.search = '?wss=other.invalid'; assert.throws(() => relayLocation(query));
  const badEncoding = location(relay); badEncoding.hash = '#%'; assert.throws(() => relayLocation(badEncoding));
});

test('compiled dependency analysis uses AST, includes dynamic imports/worker URLs/CSS and ignores code examples and external URLs', () => {
  const js = `import './one.js'; export {x} from '../two.js'; const text='import "not-a-real-module"';
    const later=()=>import('./dynamic.js'); const worker=new URL('../worker.js',import.meta.url);
    const css='div{background:url(../Images/icon.svg)}'; const irrelevant='url(||)';
    const external=new URL('https://example.invalid/x.js',import.meta.url);`;
  assert.deepEqual(dependencies('entry/main.js', Buffer.from(js)), ['Images/icon.svg', 'entry/dynamic.js', 'entry/one.js', 'two.js', 'worker.js']);
  assert.deepEqual(dependencies('css/main.css', Buffer.from('@import "./theme.css";p{background:url(../Images/x.svg#glyph)}')), ['Images/x.svg', 'css/theme.css']);
  assert.deepEqual(dependencies('page.html', Buffer.from('<script src="./main.js"></script><link href="./main.css">')), ['main.css', 'main.js']);
  assert.throws(() => dependencies('main.js', Buffer.from('import "../../escape.js"')));
});

test('asset lock accepts only pinned revision, bounded regular relative assets and required local bootstrap/licenses', () => {
  const files = Object.fromEntries(['entrypoints/inspector/inspector.js', 'application_tokens.css', 'design_system_tokens.css',
    'open.html', 'open.mjs', 'bootstrap.css', 'licenses/LICENSE'].map(name => [name, { source: ['open.html', 'open.mjs', 'bootstrap.css', 'licenses/LICENSE'].includes(name) ? 'local' : 'official', bytes: 1, sha256: 'a'.repeat(64) }]));
  const fixture = { version: 1, revision: REVISION, officialBase: BASE, npm: { sha512: NPM_SHA512 }, files };
  assert.equal(validateLock(fixture).length, 7);
  for (const change of [{ revision: 'other' }, { officialBase: 'https://other.invalid/' }, { files: { ...files, '../escape.js': files['open.mjs'] } },
    { files: { ...files, 'private.env': { ...files['open.mjs'], source: 'local' } } }, { files: { ...files, 'open.mjs': { ...files['open.mjs'], bytes: 128 * 1024 * 1024 } } }])
    assert.throws(() => validateLock({ ...fixture, ...change }));
  for (const name of ['/absolute', '../parent', 'one/../../parent', 'C:/path', 'foo\\bar', 'foo//bar', 'foo/%2e%2e/bar']) assert.throws(() => safePath(name));
  assert.throws(() => npmFiles(Buffer.from('unverified archive')));
});

test('entry CSP has no external script/connect/frame authority or inline scripts and license/asset lock closes the known graph', async () => {
  const html = await readFile(new URL('./open.html', import.meta.url), 'utf8');
  assert.match(html, /script-src 'self' 'wasm-unsafe-eval'/);
  assert.match(html, /connect-src 'self'/); assert.match(html, /frame-src 'none'/); assert.match(html, /form-action 'none'/);
  assert.ok(!html.includes('https:')); assert.ok(!html.includes("'unsafe-eval'"));
  assert.match(html, /<script type="module" src="\.\/open\.mjs"><\/script>/);
  const lock = JSON.parse(await readFile(new URL('./assets.lock.json', import.meta.url), 'utf8'));
  const files = validateLock(lock);
  assert.ok(files.filter(([name]) => name.startsWith('licenses/')).length >= 27);
  assert.ok(lock.files['core/i18n/locales/en-US.json']);
  assert.ok(lock.files['entrypoints/wasmparser_worker/wasmparser_worker-entrypoint.js']);
});

test('clean prepare needs no npm dependencies, verifies every cached/local byte, refuses overwrite and never publishes failed output', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'rdf-devtools-package-'));
  const originalFetch = globalThis.fetch;
  try {
    await writeFile(path.join(directory, 'prepare.mjs'), await readFile(new URL('./prepare.mjs', import.meta.url)));
    const names = ['entrypoints/inspector/inspector.js', 'application_tokens.css', 'design_system_tokens.css', 'open.html', 'open.mjs', 'bootstrap.css', 'licenses/LICENSE'];
    const bytes = Buffer.from('public fixture'), files = {};
    for (const [index, name] of names.entries()) {
      files[name] = { source: index < 3 ? 'official' : 'local', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      const file = path.join(directory, index < 3 ? 'cache' : '', name);
      await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes);
    }
    await writeFile(path.join(directory, 'assets.lock.json'), JSON.stringify({ version: 1, revision: REVISION, officialBase: BASE, npm: { sha512: NPM_SHA512 }, files }));
    globalThis.fetch = () => { throw Error('network forbidden in fixture'); };
    const { prepare } = await import(pathToFileURL(path.join(directory, 'prepare.mjs')).href);
    const output = path.join(directory, 'complete');
    assert.equal((await prepare(output, path.join(directory, 'cache'))).files, 7);
    assert.deepEqual(await readFile(path.join(output, 'open.mjs')), bytes);
    await assert.rejects(prepare(output, path.join(directory, 'cache')), /EEXIST/);
    await writeFile(path.join(directory, 'cache', names[0]), Buffer.from('tampered'));
    const failed = path.join(directory, 'failed');
    await assert.rejects(prepare(failed, path.join(directory, 'cache')), /asset_hash_mismatch/);
    await assert.rejects(access(path.join(failed, 'asset-manifest.json')));
  } finally {
    globalThis.fetch = originalFetch;
    assert.ok(directory.startsWith(path.resolve(os.tmpdir()) + path.sep));
    await rm(directory, { recursive: true, force: true });
  }
});
