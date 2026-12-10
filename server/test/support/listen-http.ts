import { once } from 'node:events';
import type { Server } from 'node:http';

export async function listenHttp(server: Server, port = 0, fetchImpl: typeof fetch = fetch): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Listener address is unavailable');
      const url = `http://127.0.0.1:${address.port}`;
      // The OS can assign a port forbidden by fetch. Probe the bound listener, never a free-port reservation.
      const response = await fetchImpl(url + '/api/config', { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(5000) });
      await response.arrayBuffer();
      return url;
    } catch (error) {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (port !== 0 || attempt === 9 || (error as { cause?: { message?: string } } | null)?.cause?.message !== 'bad port') throw error;
    }
  }
  throw new Error('HTTP listener attempts exhausted');
}
