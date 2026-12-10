// VitePress 1.6.4 exposes one lazy module per locale containing a JSON string.
// Keep its loader's { default: string } contract without compiling data as JS.
export function localSearchAsset() {
  return {
    name: 'docs-local-search-asset',
    apply: (config, { command }) => command === 'build' && !config.build?.ssr,
    async transform(code, id) {
      if (id !== '/@localSearchIndex') return;
      const imports = [...code.matchAll(/import\((['"])(@localSearchIndex[^'"]+)\1\)/g)];
      if (!imports.length) this.error('VitePress local search loader changed; review the asset adapter.');
      for (const [expression, , source] of imports) {
        const resolved = await this.resolve(source, id);
        const module = resolved && await this.load(resolved);
        const match = module?.code?.match(/^export default (".*")\s*;?$/s);
        if (!match) this.error('VitePress local search index changed; expected an exported JSON string.');
        const index = JSON.parse(match[1]);
        JSON.parse(index);
        const reference = this.emitFile({ type: 'asset', name: `search-index-${source.slice('@localSearchIndex'.length)}.json`, source: index });
        code = code.replace(expression, `loadIndex(import.meta.ROLLUP_FILE_URL_${reference})`);
      }
      return { code: `
        const indexes = new Map();
        function loadIndex(url) {
          if (!indexes.has(url)) indexes.set(url, fetch(url).then(async response => {
            if (!response.ok) throw new Error('Search index request failed: ' + response.status);
            return { default: await response.text() };
          }).catch(error => {
            indexes.delete(url);
            throw error;
          }));
          return indexes.get(url);
        }
        ${code}`, map: null };
    },
  };
}

export function docsBundleBudget() {
  return {
    name: 'docs-bundle-budget',
    apply: (config, { command }) => command === 'build' && !config.build?.ssr,
    enforce: 'post',
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter(item => item.type === 'chunk');
      for (const chunk of chunks.sort((a, b) => Buffer.byteLength(b.code) - Buffer.byteLength(a.code)).slice(0, 8)) {
        const modules = Object.entries(chunk.modules)
          .sort((a, b) => b[1].renderedLength - a[1].renderedLength).slice(0, 3)
          .map(([id, info]) => `${id.replaceAll('\\', '/').split('/node_modules/').at(-1)}=${info.renderedLength}`);
        console.info(`[docs-bundle] ${chunk.fileName}: ${Buffer.byteLength(chunk.code)} bytes; ${modules.join(', ')}`);
      }
      for (const asset of Object.values(bundle).filter(item => item.type === 'asset' && /search-index-.*\.json$/.test(item.fileName))) {
        console.info(`[docs-bundle] ${asset.fileName}: ${Buffer.byteLength(asset.source)} bytes (lazy search data)`);
      }
      const oversized = chunks.filter(chunk => Buffer.byteLength(chunk.code) > 500_000);
      if (oversized.length) this.error(`Docs JavaScript exceeds 500000 bytes: ${oversized.map(chunk => chunk.fileName).join(', ')}`);
    },
  };
}
