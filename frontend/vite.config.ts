import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineConfig, searchForWorkspaceRoot } from 'vite';
import react from '@vitejs/plugin-react';
import { bundleBudget } from './bundle-budget';

export default defineConfig(async () => {
  const plugins = [react(), bundleBudget()];
  if (process.env.VITE_MOCK) {
    const moduleUrl = pathToFileURL(resolve(process.cwd(), 'dev/mock-api.mjs')).href;
    const { default: mockApi } = await import(/* @vite-ignore */ moduleUrl);
    plugins.push(mockApi());
  }
  return {
    plugins,
    build: {
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (id.replaceAll('\\', '/').endsWith('/shared/messages.json')) return 'messages';
            if (/[/\\]node_modules[/\\](?:react|react-dom|scheduler)[/\\]/.test(id)) return 'react';
          },
        },
      },
    },
    optimizeDeps: { include: ['prettier/standalone', 'prettier/plugins/html'] },
    server: {
      fs: { allow: [searchForWorkspaceRoot(process.cwd()), resolve(process.cwd(), '../shared')] },
      proxy: {
        '/api': {
          target: process.env.VITE_API_PROXY ?? 'http://localhost:8080',
          changeOrigin: true,
          ws: true,
        },
      },
    },
  };
});
