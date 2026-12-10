import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('entry HTML always refreshes despite equal release size and timestamps, retaining server security headers', async () => {
  const nginx = await readFile(new URL('./nginx.conf', import.meta.url), 'utf8');
  const entry = nginx.match(/location = \/index\.html\s*\{([^}]+)\}/);
  assert.ok(entry, 'the SPA entry needs a cache policy independent of hashed assets');
  for (const directive of ['etag off;', 'if_modified_since off;', 'expires -1;']) assert.ok(entry[1].includes(directive), directive);
  // A location-level add_header replaces inherited security headers in nginx.
  assert.doesNotMatch(entry[1], /add_header|proxy_pass|return\s+304/);
  assert.match(nginx, /add_header Content-Security-Policy/);
  assert.match(nginx, /try_files \$uri \$uri\/ \/index\.html;/);
});

test('production ingress routes standard WebDriver commands to the API rather than the SPA', async () => {
  const nginx = await readFile(new URL('./nginx.conf', import.meta.url), 'utf8');
  const match = [...nginx.matchAll(/location ~ (\S+) \{([^}]+)\}/g)]
    .find(route => new RegExp(route[1]).test('/wd/hub/session'));
  assert.ok(match, 'WebDriver ingress must have its own route');
  const path = new RegExp(match[1]);
  for (const url of ['/session', '/session/driver-id', '/session/driver-id/url', '/wd/hub/session', '/wd/hub/session/driver-id/title']) {
    assert.equal(path.test(url), true, url);
  }
  for (const url of ['/', '/sessions', '/session-other', '/wd/hub/session-other', '/assets/session.js', '/api/sessions']) {
    assert.equal(path.test(url), false, url);
  }
  for (const directive of ['proxy_pass http://server:8080;', 'proxy_http_version 1.1;', 'proxy_read_timeout 3600s;',
    'proxy_buffering off;', 'proxy_request_buffering off;', 'proxy_next_upstream off;', 'client_max_body_size 2m;']) assert.ok(match[2].includes(directive), directive);
  assert.doesNotMatch(match[2], /try_files|proxy_set_header\s+Authorization|rewrite\s/);
});

test('artifact ingress streams uploads and has its own bounded multipart allowance', async () => {
  const nginx = await readFile(new URL('./nginx.conf', import.meta.url), 'utf8');
  const routes = [...nginx.matchAll(/location ~ (\S+) \{([^}]+)\}/g)];
  const route = routes.find(match => new RegExp(match[1]).test('/api/sessions/session-id/artifacts'));
  assert.ok(route);
  const path = new RegExp(route[1]);
  for (const url of ['/api/sessions/id/artifacts/video/start', '/api/apps', '/api/artifacts/id/download']) assert.equal(path.test(url), false);
  for (const directive of ['proxy_pass http://server:8080;', 'proxy_request_buffering off;', 'proxy_next_upstream off;', 'client_max_body_size 17m;']) {
    assert.ok(route[2].includes(directive), directive);
  }
});
