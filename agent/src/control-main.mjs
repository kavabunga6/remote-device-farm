import { diagnostic } from './diagnostics.mjs';
import { initializeControl } from './control-startup.mjs';
import { AgentControl, loadControlConfig } from './agent-control.mjs';
import { createControlServer } from './control-ipc.mjs';
import { recoverGuardWorkers } from './proxy-only/guard-worker.mjs';

const control = new AgentControl(loadControlConfig());
try { await initializeControl(control); }
catch { console.error(JSON.stringify({ event: 'control.startup_failed', code: 'dependency_unavailable' })); process.exit(1); }
const server = await createControlServer(control);
console.log(diagnostic('control-main.3ed4ec8404'));

// Docker may finish a lost create even after all targeted retries. Allow
// normal startup and cleanup to finish. Run at most one sweep at a time.
let sweeping = false;
const sweep = setInterval(async () => {
  if (sweeping) return;
  sweeping = true;
  try { await recoverGuardWorkers(control.docker, control.config.agentId, Math.floor(Date.now() / 1000) - 120); }
  catch { console.warn(JSON.stringify({ event: 'guard.cleanup_deferred' })); }
  finally { sweeping = false; }
}, 5 * 60_000);
sweep.unref();

function shutdown() {
  clearInterval(sweep);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
