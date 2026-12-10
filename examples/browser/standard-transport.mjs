import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { ClientError, MAX_RESPONSE_BYTES } from './client.mjs';
import { config } from './config.mjs';

export function standardConfig(env = process.env) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new ClientError('TLS verification must remain enabled');
  const settings = config({ ...env, RDF_ALLOW_INSECURE_HTTP: undefined });
  const entryPath = env.RDF_WEBDRIVER_PATH ?? '/wd/hub';
  if (!['', '/wd/hub'].includes(entryPath)) throw new ClientError('RDF_WEBDRIVER_PATH must be empty or /wd/hub');
  return { ...settings, entryPath };
}

// Selenium's serializer/executor remain stock. Bound its native HTTP transport
// through the supported Builder.usingHttpAgent hook, never a global patch.
export function standardTransport(settings, signal, { commandMs = 30_000, creationMs = 300_000,
  workMs = 600_000, cleanupMs = 60_000 } = {}) {
  const target = new URL(settings.base);
  const host = value => String(value).toLowerCase().replace(/^\[|\]$/g, '');
  const hosts = new Set([host(target.hostname), ...(target.hostname === 'localhost' ? ['127.0.0.1'] : [])]);
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const active = new Set();
  let phase = 'creating', deadline = Date.now() + creationMs;
  let creationSent = false, creationStatus, lastFailure;
  const error = message => new ClientError(message);
  const interrupt = () => { for (const cancel of active) cancel(); };
  const abort = () => { if (phase !== 'cleanup') interrupt(); };
  signal?.addEventListener('abort', abort);
  const BaseAgent = target.protocol === 'https:' ? HttpsAgent : HttpAgent;
  const agent = new class extends BaseAgent {
    addRequest(request, options) {
      // Before super.addRequest there is no socket to finish destroy(). Throw
      // synchronously so stock Selenium rejects instead of waiting forever.
      const reject = message => { lastFailure = message; throw error(message); };
      const path = String(options.path || '');
      const prefix = settings.entryPath + '/session';
      if (phase === 'closed' || (phase !== 'cleanup' && signal?.aborted)) {
        reject('WebDriver request interrupted');
      }
      if (options.protocol !== target.protocol || !hosts.has(host(options.hostname))
        || Number(options.port || (options.protocol === 'https:' ? 443 : 80)) !== port
        || !(path === prefix || path.startsWith(prefix + '/'))) {
        reject('Unexpected WebDriver destination');
      }
      const bytes = Number(request.getHeader('content-length') || 0);
      if (!Number.isFinite(bytes) || bytes > 2 * 1024 * 1024) {
        reject('WebDriver request body too large');
      }
      const remaining = Math.min(phase === 'creating' ? creationMs : commandMs, deadline - Date.now());
      if (remaining <= 0) reject('WebDriver request deadline exceeded');
      request.setHeader('Authorization', 'Bearer ' + settings.token);
      if (phase === 'creating' && options.method === 'POST' && path === prefix) creationSent = true;
      let response, finished = false;
      const finish = () => {
        if (finished) return false;
        finished = true; clearTimeout(timer); active.delete(cancel); return true;
      };
      const fail = message => {
        if (finished) return;
        const cause = error(message);
        // ClientRequest can close before a truncated IncomingMessage ends.
        // Stock Selenium only settles on request error or response end.
        request.emit('error', cause);
        request.destroy(cause); response?.destroy();
      };
      const cancel = () => fail('WebDriver request interrupted');
      const timer = setTimeout(() => fail('WebDriver request deadline exceeded'), remaining);
      active.add(cancel);
      request.once('close', () => {
        if (!response) fail('WebDriver request interrupted or unavailable');
      });
      const emit = request.emit;
      request.emit = function(event, ...args) {
        if (event === 'error') {
          if (!finish()) return false;
          // Stock Selenium retries several native network error codes. An
          // ambiguous command/creation must instead fail once, without replay.
          args[0] = args[0] instanceof ClientError ? args[0] : error('WebDriver request interrupted or unavailable');
          lastFailure = args[0].message;
        } else if (event === 'response') {
          response = args[0];
          response.on('error', () => fail('WebDriver response interrupted or unavailable'));
          response.once('aborted', () => fail('WebDriver response interrupted or unavailable'));
          response.once('close', () => {
            if (!response.complete) fail('WebDriver response interrupted or unavailable');
          });
          response.once('end', finish);
          if (phase === 'creating') creationStatus = response.statusCode;
          const reject = message => { fail(message); return false; };
          if (response.statusCode >= 300 && response.statusCode < 400) return reject('WebDriver redirects are not permitted');
          if (response.statusCode < 200 || response.statusCode >= 400) return reject(`Farm request failed (HTTP ${response.statusCode})`);
          if (Number(response.headers['content-length']) > MAX_RESPONSE_BYTES) return reject('WebDriver response too large');
          let size = 0;
          response.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) reject('WebDriver response too large');
          });
        }
        return Reflect.apply(emit, this, [event, ...args]);
      };
      super.addRequest(request, options);
    }
  }({ keepAlive: false, maxSockets: 2, rejectUnauthorized: true });
  return {
    agent,
    ready() { phase = 'working'; deadline = Date.now() + workMs; },
    cleanup() { phase = 'cleanup'; deadline = Date.now() + cleanupMs; interrupt(); },
    get creationUncertain() { return creationSent && !(creationStatus >= 400 && creationStatus < 500); },
    get failure() { return lastFailure; },
    close() { phase = 'closed'; signal?.removeEventListener('abort', abort); interrupt(); agent.destroy(); },
  };
}
