import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import https from 'node:https';
import { browserBrokerTlsOptions } from './browser-broker-tls.mjs';

const openssl = process.env.TEST_OPENSSL || (process.platform === 'win32' && existsSync('C:/Program Files/Git/usr/bin/openssl.exe')
  ? 'C:/Program Files/Git/usr/bin/openssl.exe' : 'openssl');

test('broker pin verifies host, certificate and time before HTTP', async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'rdf-broker-tls-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = name => path.join(directory, name);
  const command = args => {
    const result = spawnSync(openssl, args, { cwd: directory, timeout: 10000, stdio: 'pipe', windowsHide: true });
    assert.equal(result.status, 0, 'test certificate generation failed');
  };
  command(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Fixture CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', 'ca.key', '-out', 'ca.pem']);
  command(['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', 'leaf.key', '-out', 'leaf.csr']);
  writeFileSync(file('extensions'), 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n');
  command(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1',
    '-extfile', 'extensions', '-out', 'leaf.pem']);
  const pem = readFileSync(file('leaf.pem'));
  const certificate = new X509Certificate(pem);
  const options = browserBrokerTlsOptions(file('leaf.pem'));
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.allowPartialTrustChain, true);
  assert.equal(options.agent, false);
  let requests = 0;
  const server = https.createServer({ key: readFileSync(file('leaf.key')), cert: pem }, (request, response) => {
    requests++;
    assert.equal(request.headers.authorization, 'Bearer synthetic-token');
    response.end('ok');
  });
  server.on('tlsClientError', () => {});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = extra => new Promise((resolve, reject) => {
    const req = https.get({ hostname: '127.0.0.1', servername: 'localhost', port: server.address().port,
      ...options, ...extra, headers: { authorization: 'Bearer synthetic-token' }, timeout: 2000 }, response => {
      response.resume(); response.once('end', () => resolve(response.statusCode));
    });
    req.once('error', reject);
    req.once('timeout', () => req.destroy(new Error('test_timeout')));
  });
  assert.equal(await request(), 200);
  assert.equal(requests, 1);
  await assert.rejects(request({ servername: 'wrong.invalid' }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.equal(requests, 1);
  const peer = certificate.toLegacyObject();
  assert.equal(options.checkServerIdentity('localhost', peer), undefined);
  assert.equal(options.checkServerIdentity('localhost', { ...peer, raw: Buffer.alloc(peer.raw.length) }).code, 'ERR_TLS_CERT_PIN_MISMATCH');
  // A different certificate for the same name must not receive the agent's HTTP headers.
  command(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '123456', '-days', '1',
    '-extfile', 'extensions', '-out', 'other.pem']);
  server.setSecureContext({ key: readFileSync(file('leaf.key')), cert: readFileSync(file('other.pem')) });
  await assert.rejects(request());
  assert.equal(requests, 1);
  server.setSecureContext({ key: readFileSync(file('leaf.key')), cert: pem });
  const originalNow = Date.now;
  try {
    Date.now = () => Date.parse(certificate.validTo) + 1000;
    assert.equal(options.checkServerIdentity('localhost', peer).code, 'ERR_TLS_CERT_PIN_MISMATCH');
    await assert.rejects(request(), { code: 'ERR_TLS_CERT_PIN_MISMATCH' });
    assert.equal(requests, 1);
    assert.throws(() => browserBrokerTlsOptions(file('leaf.pem')), /browser_config_tls_pin_certificate/);
  } finally { Date.now = originalNow; }
  writeFileSync(file('double.pem'), Buffer.concat([pem, pem]));
  assert.throws(() => browserBrokerTlsOptions(file('double.pem')), /browser_config_tls_pin_certificate/);
  writeFileSync(file('invalid.pem'), 'not a certificate');
  assert.throws(() => browserBrokerTlsOptions(file('invalid.pem')), /browser_config_tls_pin_certificate/);
  writeFileSync(file('large.pem'), Buffer.alloc(65537));
  assert.throws(() => browserBrokerTlsOptions(file('large.pem')), /browser_config_tls_pin_certificate/);
  assert.deepEqual(browserBrokerTlsOptions(), { rejectUnauthorized: true });
});
