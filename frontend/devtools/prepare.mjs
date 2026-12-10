import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createRequire } from 'node:module';

export const REVISION = '3c3270ba5dbd7909c10fa364744804ec7d64d2f6';
export const BASE = `https://chrome-devtools-frontend.appspot.com/serve_rev/@${REVISION}/`;
export const NPM_SHA512 = 'Ab4INVVADPs7Fj+32XcpW0sfHGx35hGlouoraZNbyIK6pgX8cl27DIrisgF271M03uSXMZrWGlLMB0JDdqk+qg==';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIMIT = 128 * 1024 * 1024, FILE_LIMIT = 12 * 1024 * 1024, COUNT_LIMIT = 2048;
const ROOTS = ['entrypoints/inspector/inspector.js', 'application_tokens.css', 'design_system_tokens.css'];
const hash = data => createHash('sha256').update(data).digest('hex');
const fail = code => { throw new Error(code); };
const require = createRequire(import.meta.url);
let typescript;

export function safePath(value) {
  if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_./@-]+$/.test(value) ||
      value.startsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..')) fail('invalid_asset_path:' + String(value).slice(0, 180));
  return value;
}

function dependency(from, value) {
  if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(value)) return null;
  value = value.split(/[?#]/, 1)[0];
  if (!/\.(?:m?js|css|html|json|svg|png|avif|gif|woff2?|ttf|wasm|ico)$/i.test(value) || value.includes('\\') || value.startsWith('/')) return null;
  const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(from), value));
  return safePath(normalized);
}

/** Fixed-revision compiled ES-module graph; no code is evaluated to discover it. */
export function dependencies(from, bytes) {
  if (!/\.(?:js|css|html)$/.test(from)) return [];
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes), values = [];
  if (from.endsWith('.js')) {
    // Lock refresh uses the repository's existing dev dependency, never executes vendor JS.
    // Clean builds consume the lock and do not load TypeScript or require new dependencies.
    const ts = typescript ??= require('typescript');
    const source = ts.createSourceFile(from, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const css = value => { for (const match of value.matchAll(/url\(\s*["']?([^\s"')]+)["']?\s*\)/g)) values.push(match[1]); };
    function visit(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) values.push(node.moduleSpecifier.text);
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) values.push(node.arguments[0].text);
      if (ts.isNewExpression(node) && node.expression.getText(source) === 'URL' && node.arguments?.length >= 2 &&
          ts.isStringLiteral(node.arguments[0]) && node.arguments[1].getText(source) === 'import.meta.url') values.push(node.arguments[0].text);
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) css(node.text);
      if (from === 'core/i18n/i18n.js' && ts.isArrayLiteralExpression(node) && node.elements.length > 10 &&
          node.elements.every(value => ts.isStringLiteral(value) && /^[a-z]{2,3}(?:-[A-Za-z0-9]+)*$/.test(value.text))) {
        for (const locale of node.elements) values.push('./locales/' + locale.text + '.json');
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  if (from.endsWith('.css')) {
    for (const match of text.matchAll(/url\(\s*["']?([^\s"')]+)["']?\s*\)|@import\s+["']([^"']+)["']/g)) values.push(match[1] || match[2]);
  }
  if (from.endsWith('.html')) for (const match of text.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)) values.push(match[1]);
  return [...new Set(values.map(value => dependency(from, value)).filter(Boolean))].sort();
}

export function npmFiles(bytes) {
  if (createHash('sha512').update(bytes).digest('base64') !== NPM_SHA512) fail('npm_archive_hash_mismatch');
  const tar = gunzipSync(bytes, { maxOutputLength: 256 * 1024 * 1024 });
  const result = new Map(); let offset = 0;
  const field = (header, start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512); offset += 512;
    if (header.every(value => value === 0)) break;
    const prefix = field(header, 345, 155), name = safePath((prefix ? prefix + '/' : '') + field(header, 0, 100));
    const size = Number.parseInt(field(header, 124, 12).trim() || '0', 8), type = header[156];
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length || result.has(name)) fail('invalid_npm_tar');
    if (type !== 0 && type !== 48 && type !== 53) fail('unsupported_npm_tar_type');
    if (type !== 53) result.set(name, tar.subarray(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  const metadata = JSON.parse(result.get('package/package.json') || fail('npm_metadata_missing'));
  if (metadata.name !== 'chrome-devtools-frontend' || metadata.version !== '1.0.1758256') fail('npm_package_mismatch');
  return result;
}

async function fetchFile(relative, deadline, optional = false) {
  safePath(relative);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const remaining = deadline - Date.now(); if (remaining <= 0) fail('download_deadline');
      const response = await fetch(BASE + relative, { redirect: 'error', signal: AbortSignal.timeout(Math.min(30_000, remaining)),
        headers: { 'Accept-Encoding': 'identity' } });
      if (optional && response.status === 404) { await response.body?.cancel(); return null; }
      if (response.status !== 200 || response.url !== BASE + relative || response.headers.get('content-encoding')) fail('asset_http_failed_' + response.status + ':' + relative);
      const declared = Number(response.headers.get('content-length'));
      if (declared > FILE_LIMIT) fail('asset_size_limit');
      const chunks = []; let length = 0;
      for await (const chunk of response.body) {
        length += chunk.byteLength; if (length > FILE_LIMIT || Date.now() >= deadline) fail('asset_size_or_time_limit'); chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    } catch (error) { if (attempt || Date.now() >= deadline) throw error; }
  }
}

async function parallel(values, run) {
  let next = 0, failure;
  await Promise.all(Array.from({ length: Math.min(16, values.length) }, async () => {
    while (!failure && next < values.length) {
      const index = next++;
      try { await run(values[index]); } catch (error) { failure ??= error; }
    }
  }));
  if (failure) throw failure;
}

export async function discover(npmArchive, cache) {
  const source = npmFiles(await fs.readFile(npmArchive)), entries = new Map(), pending = new Set(ROOTS);
  const optional = new Set(), unpublished = [];
  const deadline = Date.now() + 10 * 60_000; let total = 0;
  // Image names are calculated at runtime. GN flattens Images/src SVGs into Images/.
  for (const name of source.keys()) {
    let asset;
    if (/^package\/front_end\/Images\/(?:src\/)?[^/]+\.(?:svg|png|avif|gif)$/.test(name)) asset = name.replace('package/front_end/', '').replace('Images/src/', 'Images/');
    if (/^package\/front_end\/third_party\/lighthouse\/locales\/[^/]+\.json$/.test(name)) asset = name.replace('package/front_end/', '');
    if (asset) { pending.add(asset); optional.add(asset); }
  }
  await fs.mkdir(cache, { recursive: true });
  while (pending.size) {
    const batch = [...pending].filter(value => !entries.has(value)).sort(); pending.clear();
    if (!batch.length) break;
    if (entries.size + batch.length > COUNT_LIMIT) fail('asset_count_limit');
    await parallel(batch, async name => {
      const output = path.join(cache, name);
      let bytes;
      try {
        const metadata = JSON.parse(await fs.readFile(output + '.integrity.json', 'utf8'));
        const cached = await fs.readFile(output);
        if (metadata.revision !== REVISION || metadata.url !== BASE + name || metadata.sha256 !== hash(cached) || metadata.bytes !== cached.length) fail('discovery_cache_changed');
        bytes = cached;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      bytes ??= await fetchFile(name, deadline, optional.has(name));
      if (bytes === null) { unpublished.push(name); return; }
      total += bytes.length;
      if (total > LIMIT) fail('asset_total_limit');
      entries.set(name, { bytes: bytes.length, sha256: hash(bytes), source: 'official' });
      await fs.mkdir(path.dirname(output), { recursive: true }); await fs.writeFile(output, bytes);
      await fs.writeFile(output + '.integrity.json', JSON.stringify({ revision: REVISION, url: BASE + name, sha256: hash(bytes), bytes: bytes.length }));
      for (const value of dependencies(name, bytes)) { optional.delete(value); if (!entries.has(value)) pending.add(value); }
    });
    console.log(JSON.stringify({ discovered: entries.size, pending: pending.size, bytes: total }));
  }
  const licenseRoot = path.join(HERE, 'licenses');
  for (const [member, bytes] of source) {
    if (member === 'package/LICENSE' || /\/third_party\/.*\/(?:LICENSE|LICENSE\.[A-Za-z]+|COPYING)$/.test(member)) {
      const name = 'licenses/' + member.slice('package/'.length);
      const output = path.join(HERE, name); await fs.mkdir(path.dirname(output), { recursive: true }); await fs.writeFile(output, bytes);
      entries.set(name, { bytes: bytes.length, sha256: hash(bytes), source: 'local', npmMember: member });
    }
  }
  for (const name of ['open.html', 'open.mjs', 'bootstrap.css']) {
    const bytes = await fs.readFile(path.join(HERE, name)); entries.set(name, { bytes: bytes.length, sha256: hash(bytes), source: 'local' });
  }
  const lock = { version: 1, revision: REVISION, officialBase: BASE, npm: { name: 'chrome-devtools-frontend', version: '1.0.1758256', sha512: NPM_SHA512 },
    unpublishedSourceAssets: unpublished.sort(),
    files: Object.fromEntries([...entries].sort(([a], [b]) => a.localeCompare(b, 'en'))) };
  await fs.writeFile(path.join(HERE, 'assets.lock.json'), JSON.stringify(lock, null, 2) + '\n');
  return lock;
}

export function validateLock(lock) {
  if (lock.version !== 1 || lock.revision !== REVISION || lock.officialBase !== BASE || lock.npm?.sha512 !== NPM_SHA512 ||
      !lock.files || typeof lock.files !== 'object' || Array.isArray(lock.files)) fail('invalid_asset_lock');
  const files = Object.entries(lock.files); let total = 0;
  if (!files.length || files.length > COUNT_LIMIT) fail('invalid_asset_lock');
  for (const [name, entry] of files) {
    safePath(name);
    if (!entry || !['official', 'local'].includes(entry.source) || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 ||
        entry.bytes > FILE_LIMIT || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        entry.source === 'local' && !['open.html', 'open.mjs', 'bootstrap.css'].includes(name) && !name.startsWith('licenses/')) fail('invalid_asset_lock');
    total += entry.bytes;
  }
  if (total > LIMIT || !ROOTS.every(value => lock.files[value]?.source === 'official') ||
      !['open.html', 'open.mjs', 'bootstrap.css', 'licenses/LICENSE'].every(value => lock.files[value]?.source === 'local')) fail('invalid_asset_lock');
  return files;
}

export async function prepare(output, cache) {
  const lock = JSON.parse(await fs.readFile(path.join(HERE, 'assets.lock.json'), 'utf8')), entries = validateLock(lock);
  const destination = path.resolve(output); await fs.mkdir(destination); // Existing output is never reused or overwritten.
  const deadline = Date.now() + 10 * 60_000;
  await parallel(entries, async ([name, entry]) => {
    let bytes;
    if (entry.source === 'local') bytes = await fs.readFile(path.join(HERE, name));
    else {
      if (cache) { try { bytes = await fs.readFile(path.join(cache, name)); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
      bytes ??= await fetchFile(name, deadline);
    }
    if (bytes.length !== entry.bytes || hash(bytes) !== entry.sha256) fail('asset_hash_mismatch');
    const file = path.join(destination, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o644 });
  });
  // Success is published only after verifying every byte, including local bootstrap and licenses.
  const result = { revision: REVISION, files: entries.length, bytes: entries.reduce((sum, [, entry]) => sum + entry.bytes, 0) };
  await fs.writeFile(path.join(destination, 'asset-manifest.json'), JSON.stringify(result) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(result)); return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--update-lock' && args.length === 5 && args[1] === '--npm-tar' && args[3] === '--cache') await discover(args[2], args[4]);
    else if (args[0] === '--out' && (args.length === 2 || args.length === 4 && args[2] === '--cache')) await prepare(args[1], args[3]);
    else fail('usage_prepare_--out_DIRECTORY_or_--update-lock_--npm-tar_ARCHIVE_--cache_DIRECTORY');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
