import { constants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { X509Certificate, timingSafeEqual } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';

const invalid = () => { throw new Error('browser_config_tls_pin_certificate'); };
const validNow = certificate => {
  const now = Date.now();
  return now >= Date.parse(certificate.validFrom) && now <= Date.parse(certificate.validTo);
};

// Operator-configured trust for this broker connection only; never supplied by a lease.
export function browserBrokerTlsOptions(pinFile) {
  if (pinFile === undefined) return { rejectUnauthorized: true };
  let descriptor;
  let pem;
  let certificate;
  try {
    descriptor = openSync(pinFile, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size < 1 || before.size > 65536 || before.nlink !== 1 ||
        (process.platform !== 'win32' && ((before.mode & 0o022) !== 0 || ![0, process.getuid()].includes(before.uid)))) invalid();
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fstatSync(descriptor);
    if (length !== before.size || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) invalid();
    pem = bytes.subarray(0, length).toString('utf8');
    if (!/^\s*-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(pem)) invalid();
    certificate = new X509Certificate(pem);
    if (!validNow(certificate)) invalid();
  } catch { invalid(); } finally { if (descriptor !== undefined) closeSync(descriptor); }
  return {
    ca: pem, allowPartialTrustChain: true, rejectUnauthorized: true,
    // Separate connections always verify the certificate, including reconnects.
    agent: false,
    checkServerIdentity(hostname, peer) {
      const identityError = checkServerIdentity(hostname, peer);
      if (identityError) return identityError;
      if (!validNow(certificate) || !Buffer.isBuffer(peer.raw) || peer.raw.length !== certificate.raw.length ||
          !timingSafeEqual(peer.raw, certificate.raw)) {
        return Object.assign(new Error('browser_broker_certificate_pin_mismatch'), { code: 'ERR_TLS_CERT_PIN_MISMATCH' });
      }
      return undefined;
    },
  };
}
