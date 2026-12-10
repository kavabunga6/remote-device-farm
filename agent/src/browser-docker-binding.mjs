import path from 'node:path';

const options = Object.freeze({ timeout: 30_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', windowsHide: true });
const failure = code => Object.assign(new Error(code), { code });

function localSocket(value) {
  if (typeof value !== 'string' || value.length > 4096 || !value.startsWith('unix:///')) throw failure('browser_docker_local_socket_required');
  const socket = value.slice('unix://'.length);
  if (socket === '/' || socket.endsWith('/') || path.posix.normalize(socket) !== socket ||
      /[\x00-\x20\x7f\\?#%]/.test(socket)) throw failure('browser_docker_local_socket_required');
  return value;
}

// Let Docker resolve DOCKER_CONTEXT, DOCKER_HOST and its saved currentContext.
// Inspecting this local CLI metadata does not contact the selected daemon.
// Pin the verified socket afterwards so context changes cannot redirect cleanup.
export function createLocalDockerBinding(execute, env = process.env) {
  const initialEnv = { ...env };
  let binding;
  function resolve() {
    binding ??= (async () => {
      let endpoint;
      try {
        const result = await execute('docker', ['context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}'],
          { ...options, env: { ...initialEnv } });
        if (result.exitCode != null && result.exitCode !== 0) throw failure('browser_docker_context_unavailable');
        endpoint = JSON.parse(String(result.stdout ?? '').trim());
      } catch { throw failure('browser_docker_context_unavailable'); }
      const pinned = { ...initialEnv, DOCKER_HOST: localSocket(endpoint) };
      // DOCKER_CONTEXT overrides DOCKER_HOST; TLS options are irrelevant to a Unix socket.
      for (const key of ['DOCKER_CONTEXT', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']) delete pinned[key];
      return Object.freeze(pinned);
    })();
    return binding;
  }
  return {
    async ready() { await resolve(); },
    async execute(args) {
      const env = await resolve();
      try {
        const result = await execute('docker', args, { ...options, env: { ...env } });
        if (result.exitCode != null && result.exitCode !== 0) throw failure('browser_docker_failed');
        return String(result.stdout ?? '');
      } catch { throw failure('browser_docker_failed'); }
    },
  };
}
