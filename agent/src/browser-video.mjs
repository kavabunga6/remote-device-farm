import { randomUUID } from 'node:crypto';
import { BrowserH264Parser } from './browser-h264.mjs';
import { workerFetch } from './browser-container-http.mjs';

const fail = code => new Error(`browser_video_${code}`);
export function browserVideoFormat(headers) {
  const values = ['width', 'height', 'frame-rate'].map(key => headers?.get(`x-rdf-video-${key}`));
  // Old worker images have no format headers. They remain 720p/20, never pretend HD.
  if (values.every(value => value == null)) return { width: 1280, height: 720, frameRate: 20 };
  if (!values.every(value => typeof value === 'string' && /^[1-9][0-9]{0,3}$/.test(value))) throw fail('format');
  const [width, height, frameRate] = values.map(Number);
  if (![[1280, 720], [1600, 900], [1920, 1080]].some(([w, h]) => width === w && height === h) || frameRate < 15 || frameRate > 60) throw fail('format');
  return { width, height, frameRate };
}
function endpointUrl(endpoint) {
  if (typeof endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(endpoint)) throw fail('endpoint');
  const port = Number(endpoint.slice(endpoint.lastIndexOf(':') + 1));
  if (port < 1 || port > 65535) throw fail('endpoint');
  return `${endpoint}/video`;
}

// The endpoint and resource token must come from the provider, never command params.
export class BrowserVideoStreams {
  constructor({ emit = () => false, fetchImpl = workerFetch, idleMs = 10_000 } = {}) {
    Object.assign(this, { emit, fetchImpl, idleMs, sessions: new Map() });
  }

  setEmitter(emit) { this.emit = emit; }

  start(sessionId, { endpoint, resourceId, signal } = {}) {
    const url = endpointUrl(endpoint);
    if (typeof resourceId !== 'string' || !resourceId || !(signal instanceof AbortSignal)) throw fail('lease');
    signal.throwIfAborted();
    const previous = this.sessions.get(sessionId);
    if (previous) {
      if (previous.resourceId !== resourceId || previous.endpoint !== endpoint || previous.abort.signal.aborted) throw fail('lease_busy');
      this.keyframe(sessionId);
      return previous.ready;
    }
    const entry = { resourceId, endpoint, generation: randomUUID(), abort: new AbortController(), needsKeyframe: true, frameIndex: -1 };
    this.sessions.set(sessionId, entry);
    let resolve, reject;
    entry.ready = new Promise((yes, no) => { resolve = yes; reject = no; });
    const abort = () => { entry.stopping = true; entry.abort.abort(); };
    signal.addEventListener('abort', abort, { once: true });
    const current = () => !entry.abort.signal.aborted && this.sessions.get(sessionId) === entry;
    const emit = event => current() && this.emit({ ...event, sessionId, generation: entry.generation }) !== false;
    const parser = new BrowserH264Parser({
      onConfig: data => { entry.config = data.toString('base64'); entry.needsKeyframe = true; },
      onFrame: ({ data, keyframe }) => {
        entry.timestamp = Math.round(++entry.frameIndex * 1_000_000 / entry.format.frameRate);
        if (!current() || (entry.needsKeyframe && !keyframe)) return;
        if (keyframe && !emit({ type: 'video-config', codec: 'h264', ...entry.format, data: entry.config })) {
          entry.needsKeyframe = true;
          return;
        }
        entry.needsKeyframe = !emit({ type: 'video-frame', keyframe, timestamp: entry.timestamp, data: data.toString('base64') });
      },
    });
    let reader, timer, cancellation, readFailed = false;
    const cancelReader = () => {
      if (reader) { cancellation ??= reader.cancel(); cancellation.catch(() => {}); }
    };
    entry.abort.signal.addEventListener('abort', cancelReader, { once: true });
    const touch = () => { clearTimeout(timer); timer = setTimeout(() => entry.abort.abort(), this.idleMs); timer.unref?.(); };
    entry.done = (async () => {
      try {
        touch();
        const response = await this.fetchImpl(url, { method: 'GET', redirect: 'error', signal: entry.abort.signal });
        if (!response.ok || !response.body || !current()) {
          await response.body?.cancel();
          throw fail('response');
        }
        reader = response.body.getReader();
        entry.format = browserVideoFormat(response.headers);
        entry.started = true;
        resolve({ streaming: true });
        for (;;) {
          const { done, value } = await reader.read().catch(error => { readFailed = true; throw error; });
          if (!current()) break;
          if (done) { parser.end(); break; }
          touch();
          parser.push(value);
        }
      } catch { reject(fail('unavailable')); }
      finally {
        if (entry.started && !entry.stopping && !signal.aborted && this.sessions.get(sessionId) === entry) {
          try { this.emit({ type: 'video-error', sessionId, generation: entry.generation, reason: 'browser_video_unavailable' }); } catch { /* Still release the reader. */ }
        }
        entry.abort.abort();
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        cancelReader();
        try { await cancellation; } catch (error) { if (!readFailed) throw error; } finally {
          reader?.releaseLock();
          entry.abort.signal.removeEventListener('abort', cancelReader);
        }
        if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId);
      }
    })();
    // Cleanup failures remain observable to stop/close without unhandled rejections.
    entry.done.catch(() => {});
    return entry.ready;
  }

  async stop(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (entry) { entry.stopping = true; entry.abort.abort(); await entry.done; }
    return { stopped: true };
  }

  keyframe(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (entry) entry.needsKeyframe = true;
    // The worker repeats headers and IDR twice per target second (old images: once).
    return { requested: Boolean(entry) };
  }

  async close() {
    const results = await Promise.allSettled([...this.sessions.keys()].map(id => this.stop(id)));
    if (results.some(result => result.status === 'rejected')) throw fail('cleanup_pending');
  }
}
