import { pathToFileURL } from 'node:url';
import { loadBrowserAgentConfig } from './browser-agent-config.mjs';
import { createBrowserAgentRuntime } from './browser-agent-runtime.mjs';
import { createBrowserAgentConnection } from './browser-agent-connection.mjs';
import { BrowserProvider, createDockerBrowserRuntime } from './providers/browser.mjs';
import { BrowserVideoStreams } from './browser-video.mjs';

export async function createBrowserAgent({ config = loadBrowserAgentConfig(), provider, request, streams, logger = console, WebSocketImpl,
  dockerRuntimeFactory = createDockerBrowserRuntime } = {}) {
  if (!provider) {
    request ??= (await import('./browser-webdriver.mjs')).createBrowserWebDriverGateway();
    provider = new BrowserProvider({ slots: config.slots, profiles: config.profiles, request, runtime: dockerRuntimeFactory({
      owner: config.owner, ...(config.profiles ? { profiles: config.profiles } : { image: config.image }), stateDir: config.stateDir, isolationMode: config.isolationMode,
      seccompProfile: config.seccompProfile,
    }) });
  }
  streams ??= new BrowserVideoStreams();
  const runtime = createBrowserAgentRuntime({ provider, config, streams, logger });
  return createBrowserAgentConnection({ config, runtime, logger, WebSocketImpl });
}

export async function runBrowserAgent(options = {}) {
  const agent = await createBrowserAgent(options);
  const shutdown = () => { void agent.stop(); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  try {
    const startup = agent.start().catch(() => agent.stop('startup-failed'));
    await Promise.race([startup, agent.done]);
    return (await agent.done).exitCode;
  } finally {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await runBrowserAgent();
    if (process.exitCode) process.exit(process.exitCode);
  }
  catch (error) {
    console.error(/^browser_config_[a-z_]+$/.test(error.message) ? error.message : 'browser_agent_start_failed');
    process.exitCode = 1;
  }
}
