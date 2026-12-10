import { once } from 'node:events';
import { serve } from 'vitepress';

export async function closePreview(app) {
  if (!app.server.listening) return;
  await new Promise((resolve, reject) => {
    app.server.close(error => error ? reject(error) : resolve());
    app.server.closeAllConnections();
  });
}

export async function startPreview(root, { serveImpl = serve, fetchImpl = fetch } = {}) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const app = await serveImpl({ root, port: 0 });
    let badPort = false;
    try {
      if (!app.server.listening) await once(app.server, 'listening', { signal: AbortSignal.timeout(5000) });
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('Docs preview address is unavailable');
      const origin = `http://127.0.0.1:${address.port}`;
      let response;
      try {
        response = await fetchImpl(origin, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(5000) });
      } catch (error) {
        badPort = error?.cause?.message === 'bad port';
        throw error;
      }
      await response.arrayBuffer();
      if (!response.ok) throw new Error(`Docs preview returned HTTP ${response.status}`);
      return { app, origin, close: () => closePreview(app) };
    } catch (error) {
      await closePreview(app);
      if (!badPort || attempt === 9) throw error;
    }
  }
  throw new Error('Docs preview attempts exhausted');
}
