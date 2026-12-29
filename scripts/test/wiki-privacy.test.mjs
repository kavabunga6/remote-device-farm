import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assertPublicText, checkPublicDirectory, checkSiteFiles } from '../wiki-privacy.mjs';

test('private documentation values never appear in checker errors', () => {
  const deny = value => assert.throws(() => assertPublicText('guide.js', value),
    error => !error.message.includes(value) && !error.message.includes('sample-user'));
  for (const disk of 'CDETZ') {
    for (const slash of ['/', '\\', '\\\\']) deny([disk + ':', 'Users', 'sample-user', 'example'].join(slash));
  }
  for (const root of ['Users', 'home']) deny(['', root, 'sample-user', 'example'].join('/'));
  for (const address of [[10, 0], [172, 16], [172, 31], [192, 168]]) {
    for (let i = 0; i < 256; i++) deny([...address, 55, i].join('.'));
  }
  for (const host of ['laptop.local', 'worker01.LaN', 'phone.home.arpa']) {
    deny(host);
    deny('https://' + host + ':8443/');
    deny('ssh://sample-user@' + host.replaceAll('.', '%2E'));
  }
  for (const url of ['file%3A%2F%2F%2FC%3A%2FUsers%2Fsample-user', '/home%2Fsample-user%2Fexample',
    'https://192%2e168%2e1%2e1', 'https://sample-user%3Apass%40example.com']) deny(url);
  deny('https://' + 'sample-user:pass' + '@example.com');
  deny('-----BEGIN ' + 'OPENSSH PRIVATE' + ' KEY-----');
  deny('github' + '_pat_' + 'a'.repeat(30));
  deny('Authorization: Bearer ' + 'z'.repeat(30));
  const personal = 'rdf_' + 'z-0_'.repeat(10) + 'qbC';
  for (const prefix of ['', 'export RDF_TOKEN=', 'Authorization: Bearer ', 'token: ']) deny(prefix + personal);
  for (const name of ['AGENT_TOKEN', 'SECRETS_KEY', 'POSTGRES_PASSWORD', 'LOCAL_ADMIN_PASSWORD']) {
    for (const excerpt of [name + '=' + 'ab'.repeat(32), name + ': ' + 't'.repeat(43),
      JSON.stringify({ [name]: 'a'.repeat(31) + '=' })]) deny(excerpt);
  }
  deny('//# sourceMappingURL=' + 'data:application/json;base64,e30=');
  for (const valid of ['172.15.255.255', '172.32.0.0', '192.0.2.1', 'https://farm.example.com', 'https://tools.locale.example.com',
    'Authorization: Bearer $RDF_TOKEN', 'AGENT_TOKEN=$(openssl rand -hex 32)',
    'AGENT_TOKEN=REPLACE_WITH_THE_SERVER_TOKEN', 'export RDF_TOKEN="${TOKEN_FROM_ENV}"', '/api/admin/users/1']) assertPublicText('guide.html', valid);
});

test('unexpected static files and source maps block publishing', t => {
  const root = mkdtempSync(join(tmpdir(), 'rdf-wiki-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'logo.svg'), '<svg/>');
  checkPublicDirectory(root, new Set(['logo.svg']));
  checkSiteFiles(root, ['logo.svg'], [], []);
  for (const file of ['notes.txt', '.env', 'assets/test.a1234567.js.map', 'backup.tar.gz', 'index.html']) {
    writeFileSync(join(root, file), 'sample');
    assert.throws(() => checkPublicDirectory(root, new Set(['logo.svg'])), /Unexpected public/);
    assert.throws(() => checkSiteFiles(root, [file], [], []), /Unexpected file/);
    rmSync(join(root, file));
  }
});
