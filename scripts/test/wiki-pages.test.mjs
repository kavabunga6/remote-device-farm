import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolveWikiLink, wikiBase } from '../../docs/.vitepress/base.mjs';

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const { parse } = createRequire(new URL('../../integrations/package.json', import.meta.url))('yaml');
const { jobs, permissions, concurrency } = parse(read('.github/workflows/ci.yml'));

test('local and project builds resolve each nested file and anchor under the selected prefix', () => {
  for (const prefix of ['/', '/remote-device-farm/', '/guide.v2/', '/sub/site_1/']) {
    const base = wikiBase(prefix);
    for (let depth = 0; depth <= 12; depth++) {
      const file = 'part/'.repeat(depth) + 'index.html';
      for (const target of ['', 'en/', 'logo.svg', 'api/openapi.yaml', 'downloads/a/index.en.html']) {
        for (const path of [prefix + target, './' + '../'.repeat(depth) + target]) {
          const href = path + '?a=1&amp;b=2#' + encodeURIComponent('снимки');
          assert.deepEqual(resolveWikiLink(href, file, base), { path: target, anchor: 'снимки' });
        }
      }
      if (base !== '/') {
        for (const outside of ['/assets/example.js', '../'.repeat(depth + 1) + 'downloads/', '/remote-device-farm-extra/']) {
          assert.throws(() => resolveWikiLink(outside, file, base), /leaves the published wiki/);
        }
      }
    }
  }
});

test('rejects invalid prefixes and encoded links outside the project', () => {
  for (const path of ['', 'sub/', '/sub', '/a//b/', '//example.com/', '/./', '/a/../', '/%2e/', '/a?/', '/#/', '/a\\b/', '/"/']) {
    assert.throws(() => wikiBase(path), /RDF_WIKI_BASE/);
  }
  for (const href of ['//example.com/', '/wiki/%2e%2e/a', '/wiki/a%2f..%2f..%2fb', '/wiki/%5c..%5c']) {
    assert.throws(() => resolveWikiLink(href, 'index.html', '/wiki/'));
  }
});

test('Pages can only publish the verified main artifact after all CI checks', () => {
  const { wiki, 'publish-wiki': publish } = jobs;
  assert.deepEqual(permissions, { contents: 'read' });
  assert.equal(wiki.needs, 'secrets');
  for (const [name, job] of Object.entries(jobs)) {
    if (name === 'publish-wiki' || name === 'secrets') continue;
    assert.ok(publish.needs.includes(name), 'missing required check ' + name);
    assert.ok(!Object.values(job.permissions ?? {}).includes('write'));
  }
  const upload = wiki.steps.find(step => step.uses?.startsWith('actions/upload-pages-artifact@'));
  assert.equal(upload.if, "github.event_name == 'push' && github.ref == 'refs/heads/main' && github.repository == 'kavabunga6/remote-device-farm'");
  assert.equal(publish.if, upload.if);
  assert.match(concurrency.group, /github\.ref == 'refs\/heads\/main' && github\.sha/);
  assert.deepEqual(publish.concurrency, { group: 'github-pages', 'cancel-in-progress': false });
  assert.equal(publish.environment.name, 'github-pages');
  assert.equal(publish.permissions.pages, 'write');
  assert.equal(publish.permissions['id-token'], 'write');
  assert.ok(publish.steps.every(step => !step.uses?.startsWith('actions/checkout@')));
  const check = wiki.steps.at(-2);
  assert.match(check.env.RDF_WIKI_BASE, /github\.event\.repository\.name/);
  assert.match(check.run, /npm run build --prefix docs\s+node scripts\/check-wiki\.mjs\s*$/);
  assert.ok(wiki.steps.some(step => step.run?.includes('node scripts/check-repository-privacy.mjs\n')));
  assert.equal(wiki.steps.at(-1), upload);
  assert.equal(upload.with.path, 'docs/.vitepress/dist/');
  assert.equal(upload.with.name, wiki.outputs.artifact);
  assert.match(publish.steps.at(-2).run, /git\/ref\/heads\/main[\s\S]+GITHUB_SHA/);
  const deploy = publish.steps.at(-1);
  assert.match(deploy.uses, /^actions\/deploy-pages@[a-f0-9]{40}$/);
  assert.equal(deploy.with.artifact_name, '${{ needs.wiki.outputs.artifact }}');
  const readme = read('README.md');
  for (const suffix of ['', 'en/']) {
    assert.ok(readme.includes('(https://kavabunga6.github.io/remote-device-farm/' + suffix + ')'));
  }
});
