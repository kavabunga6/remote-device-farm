import path from 'node:path';
import { ClientError } from './client.mjs';

export function config(env = process.env) {
  const required = name => {
    if (!env[name]) throw new ClientError(`Set ${name}`);
    return env[name];
  };
  const source = required('RDF_URL');
  let endpoint;
  try { endpoint = new URL(source); } catch { throw new ClientError('Invalid RDF_URL'); }
  const root = /^https?:\/\/([^/?#]+)\/?$/.exec(source);
  if (!root || !['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
    throw new ClientError('RDF_URL must be a root HTTP(S) URL without credentials, query or fragment');
  }
  // Check the original authority too: URL normalizes aliases such as 127.1.
  const loopback = /^(localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(root[1]);
  if (endpoint.protocol === 'http:' && !loopback && env.RDF_ALLOW_INSECURE_HTTP !== '1') {
    throw new ClientError('RDF_URL requires HTTPS outside exact loopback; trusted labs may explicitly set RDF_ALLOW_INSECURE_HTTP=1');
  }
  const token = required('RDF_TOKEN');
  if (!/^[\x21-\x7e]{1,4096}$/.test(token)) throw new ClientError('RDF_TOKEN must contain 1-4096 visible ASCII characters without spaces');
  let target;
  try { target = new URL(required('TEST_URL')); } catch { throw new ClientError('Set a valid TEST_URL'); }
  if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) {
    throw new ClientError('TEST_URL must be an HTTP(S) URL without embedded credentials');
  }
  const output = env.SCREENSHOT_PATH;
  if (output && (path.isAbsolute(output) || path.win32.isAbsolute(output) || output.includes(':') || output.includes('\0') ||
      path.extname(output).toLowerCase() !== '.png' || output.split(/[\\/]/).some(part => part === '..'))) {
    throw new ClientError('SCREENSHOT_PATH must be a relative .png path without parent traversal');
  }
  const hostId = env.RDF_HOST_ID, deviceId = env.RDF_DEVICE_ID;
  if (Boolean(hostId) !== Boolean(deviceId)) throw new ClientError('Set both RDF_HOST_ID and RDF_DEVICE_ID, or neither for inventory selection');
  for (const value of [hostId, deviceId, env.BROWSER_VERSION]) {
    if (value !== undefined && !/^[^\x00-\x1f\x7f]{1,100}$/.test(value)) throw new ClientError('Invalid resource ID or browser version');
  }
  const browserName = env.BROWSER_NAME || 'chrome';
  if (!['chrome', 'firefox', 'MicrosoftEdge'].includes(browserName)) throw new ClientError('Unsupported BROWSER_NAME');
  if (env.TEST_SELECTOR && env.TEST_SELECTOR.length > 1024) throw new ClientError('TEST_SELECTOR is too long');
  return { base: endpoint.origin, token, hostId, deviceId, browserName, browserVersion: env.BROWSER_VERSION,
    target: target.href, output, selector: env.TEST_SELECTOR, expectedTitle: env.TEST_TITLE };
}
