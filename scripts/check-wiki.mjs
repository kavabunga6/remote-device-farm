// Check the built VitePress site, including README rewrites and the downloadable kit.
import { readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { assertPublicText, checkSiteFiles } from './wiki-privacy.mjs';
import { englishSidebar, sidebar } from '../docs/.vitepress/sidebar.mjs';
import { wikiBase, resolveWikiLink } from '../docs/.vitepress/base.mjs';
import { downloadFiles } from '../docs/.vitepress/downloads.mjs';
import { buildImageKit, kitName } from './package-image-kit.mjs';

const docs = fileURLToPath(new URL('../docs/', import.meta.url));
const dist = join(docs, '.vitepress/dist');
const base = wikiBase();
const errors = [];

function* files(root, directory = '', skip = []) {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const name = posix.join(directory, entry.name);
    if (skip.includes(name)) continue;
    if (entry.isDirectory()) yield* files(root, name, skip);
    else if (entry.isFile()) yield name;
    else throw new Error('Refusing to publish links or special files in the documentation');
  }
}

const items = new Map();
for (const section of [...sidebar, ...englishSidebar]) {
  for (const { link } of section.items) {
    if (items.has(link)) errors.push('Duplicate navigation entry: ' + link);
    items.set(link, section.text);
  }
}
const pages = new Set();
const exampleShapes = new Map();
const bash = process.env.RDF_TEST_BASH || (process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash');
for (const source of files(docs, '', ['.vitepress', 'node_modules', 'public'])) {
  if (!source.endsWith('.md')) continue;
  const content = readFileSync(join(docs, source), 'utf8').replace(/\r\n/g, '\n');
  // Scan before highlighting can split sensitive values across several HTML spans.
  assertPublicText(source, content);
  if (source.startsWith('en/') && /[А-Яа-яЁё]/u.test(content)) {
    errors.push('Check the English translation of ' + source);
  }
  const route = ('/' + source).replace(/\/README\.md$/, '/').replace(/\.md$/, '');
  if (!items.has(route)) errors.push('Missing navigation entry: ' + source);
  pages.add(route);
  // Translated prompts and comments may differ, but both guides should include the same steps.
  const examples = [...content.matchAll(/^```([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm)];
  exampleShapes.set(route, examples.map(([, kind, code]) => {
    const lines = code.split('\n').filter(line => line.trim() && !line.trimStart().startsWith('#'));
    return kind.trim() + '/' + lines.length;
  }));
  // CI example shell snippets are already checked by check-integrations.mjs.
  if (!/^(en\/|deployment\/|guides\/|site\.md$)/.test(source)) continue;
  const blocks = [...content.matchAll(/^```(?:bash|sh)\s*\n([\s\S]*?)^```[ \t]*$/gm)];
  if (blocks.length) {
    // Syntax only, never execute instructions in documentation.
    const check = spawnSync(bash, ['-n'], { input: blocks.map(m => m[1]).join('\n'), encoding: 'utf8', windowsHide: true });
    if (check.status !== 0) errors.push(source + ': ' + (check.error?.message || check.stderr));
  }
}

// VitePress selects the equivalent route when the reader changes language.
for (const route of pages) {
  const alternate = route.startsWith('/en/') ? route.slice(3) : '/en' + route;
  if (!pages.has(alternate)) errors.push('Missing translation: ' + alternate);
  else if (route.startsWith('/en/') && exampleShapes.get(route).join(',') !== exampleShapes.get(alternate).join(',')) {
    errors.push('Compare the number and length of code examples in both translations of ' + alternate);
  }
}

const output = new Set(files(dist));
function pagePath(relative) {
  return !relative || relative.endsWith('/') ? relative + 'index.html' : relative;
}
function routeFile(route) {
  return pagePath(route.slice(1) + (route.endsWith('/') ? '' : '.html'));
}
for (const [route, section] of items) {
  const path = routeFile(route);
  if (!pages.has(route) || !output.has(path)) errors.push(section + ': missing page ' + route);
}

const documents = new Map();
for (const file of output) {
  if (!file.endsWith('.html')) continue;
  const html = readFileSync(join(dist, file), 'utf8');
  documents.set(file, { html, anchors: new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1])) });
}
let links = 0;
for (const [file, { html }] of documents) {
  for (const [link, href] of html.matchAll(/<a\b[^>]*?\shref="([^"]*)"[^>]*>/g)) {
    if (!href.startsWith(base + 'downloads/')) continue;
    const directory = /\/index(?:\.en)?\.html$/.test(href);
    if (directory ? !link.includes('target="_self"') : !/\sdownload(?:[\s=>])/.test(link)) {
      errors.push(file + ' → ' + link + ' (download intercepted by the site router)');
    }
  }
  const hrefs = new Set([...html.matchAll(/<(?:a|img|script|link)\b[^>]*?\s(?:href|src)="([^"]+)"/g)].map(m => m[1]));
  for (const href of hrefs) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
    links++;
    try {
      const { path, anchor } = resolveWikiLink(href, file, base);
      const target = pagePath(path);
      if (!output.has(target)) errors.push(file + ' → ' + href + ' (file missing)');
      else if (documents.has(target) && anchor && !documents.get(target).anchors.has(anchor)) {
        errors.push(file + ' → ' + decodeURIComponent(href) + ' (anchor missing)');
      }
    } catch (error) {
      errors.push(file + ' → ' + href + ': ' + error.message);
    }
  }
}

const kit = 'deploy/emulator/image-kit/' + kitName;
const allowed = new Set([...downloadFiles, kit, kit + '.sha256']);
for (const path of [...allowed]) {
  for (const index of ['index.html', 'index.en.html']) allowed.add(posix.join(posix.dirname(path), index));
}
for (const path of allowed) if (!output.has('downloads/' + path)) errors.push('Missing download: ' + path);
for (const path of output) {
  if (path.startsWith('downloads/') && !allowed.has(path.slice('downloads/'.length))) errors.push('Unexpected download: ' + path);
}
const publicPages = [...items.keys()].map(routeFile);
checkSiteFiles(dist, output, publicPages, allowed);
const { bytes, sha256 } = await buildImageKit();
if (!readFileSync(join(dist, 'downloads', kit)).equals(bytes) ||
    readFileSync(join(dist, 'downloads', kit + '.sha256'), 'utf8').trim() !== sha256 + '  ' + kitName) {
  errors.push('Image Kit archive or checksum differs from current sources');
}

if (errors.length) throw Error([...new Set(errors)].join('\n'));
console.log('Wiki OK:', base, sidebar.length, 'sections,', pages.size / 2, 'pages per language,', links, 'local links, Image Kit', sha256);
