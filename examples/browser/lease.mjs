import { setTimeout as delay } from 'node:timers/promises';
import { createClient, ClientError } from './client.mjs';
import { selectResource } from './inventory.mjs';

// Options are for bounded local tests, not additional runtime environment knobs.
export async function withLease(settings, work, { clientOptions, renewMs = 30_000, startupMs = 600_000,
  pollMs = 1000, cleanupMs = 60_000, signals = process } = {}) {
  const running = new AbortController(), heartbeat = new AbortController();
  const client = createClient(settings, running, clientOptions);
  const stop = () => running.abort(new ClientError('Interrupted'));
  signals.once('SIGINT', stop);
  signals.once('SIGTERM', stop);
  let sessionId, renewing, failure, disposeDriver;
  let creationPending = false;
  const farmPath = () => `/api/sessions/${sessionId}`;
  try {
    // Retry only an explicit 409 for automatic inventory selection, never an
    // ambiguous POST outcome: the service has no idempotent creation key.
    for (let attempt = 0; attempt < 3; attempt++) {
      const resource = await selectResource(client, settings);
      running.signal.throwIfAborted();
      creationPending = true;
      let data;
      try {
        data = await client.request('POST', '/api/sessions', { ...resource, deviceKind: 'browser', leaseTtlSeconds: 120 });
      } catch (error) {
        if (error.status >= 400 && error.status < 500) creationPending = false;
        if (error.status === 409 && !settings.hostId && attempt < 2) continue;
        throw error;
      }
      const id = data.session?.id;
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) throw new ClientError('Missing farm session ID');
      sessionId = id;
      creationPending = false;
      break;
    }
    renewing = (async () => {
      try {
        while (!heartbeat.signal.aborted) {
          await delay(renewMs, undefined, { signal: heartbeat.signal });
          await client.request('POST', farmPath() + '/keepalive', undefined,
            { signal: AbortSignal.any([heartbeat.signal, running.signal]) });
        }
      } catch {
        if (!heartbeat.signal.aborted) running.abort(new ClientError('Lease renewal failed'));
      }
    })();
    const deadline = Date.now() + startupMs;
    for (;;) {
      const { session } = await client.request('GET', farmPath(), undefined, { deadline });
      if (session?.state === 'running') break;
      if (session?.state !== 'starting') throw new ClientError('Browser allocation did not become running');
      await delay(Math.max(0, Math.min(pollMs, deadline - Date.now())), undefined, { signal: running.signal });
    }
    await work({ client, sessionId, signal: running.signal, setDriverCleanup: callback => { disposeDriver = callback; } });
    running.signal.throwIfAborted();
  } catch (error) {
    failure = running.signal.aborted ? running.signal.reason : error;
  } finally {
    // Stop and join renewal before releasing the lease. Cleanup ignores the work
    // cancellation but every operation shares this one absolute deadline.
    const deadline = Date.now() + cleanupMs;
    heartbeat.abort();
    await renewing;
    const options = { deadline, signal: null };
    if (disposeDriver) {
      // Reserve at least half the remaining budget for farm release.
      try { await disposeDriver({ ...options, deadline: Date.now() + Math.max(0, deadline - Date.now()) / 2 }); }
      catch {
        console.error('Driver deletion was not confirmed; attempting farm release.');
        failure ??= new ClientError('Driver deletion failed');
      }
    }
    if (sessionId) {
      try {
        let released = false;
        while (!released && Date.now() < deadline) {
          try { released = (await client.request('DELETE', farmPath(), undefined, options)).released === true; }
          catch (error) {
            if (error.status === 404) released = true;
            else if (error.status !== 502) throw error;
          }
          if (!released) await delay(Math.max(0, Math.min(pollMs, deadline - Date.now())));
        }
        if (!released) throw new ClientError('Farm cleanup is still pending');
      } catch {
        console.error('Farm release was not confirmed. Check the session before reusing the resource:', sessionId);
        failure ??= new ClientError('Farm release failed');
      }
    } else if (creationPending) {
      console.error('Farm creation outcome unknown; no safe creation retry is available. Check owned sessions; lease expiry is the fallback.');
    }
    signals.removeListener('SIGINT', stop);
    signals.removeListener('SIGTERM', stop);
  }
  if (failure) throw failure;
}

export async function runExample(main) {
  try { await main(); }
  catch (error) {
    console.error(error instanceof ClientError ? error.message : 'Browser example failed; check configuration and authorized target.');
    process.exitCode = 1;
  }
}
