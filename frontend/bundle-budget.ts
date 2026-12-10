import type { Plugin } from 'vite';
import type { OutputChunk } from 'rollup';

const chunkLimit = 500_000;
const entryLimit = 150_000;
const initialLimit = 800_000;

/** Check emitted bytes, including shared startup dependencies and worker assets. */
export function bundleBudget(): Plugin {
  return {
    name: 'bundle-budget',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (!output.fileName.endsWith('.js')) continue;
        const bytes = output.type === 'chunk' ? Buffer.byteLength(output.code)
          : typeof output.source === 'string' ? Buffer.byteLength(output.source) : output.source.byteLength;
        const limit = output.type === 'chunk' && output.isEntry ? entryLimit : chunkLimit;
        if (bytes > limit) this.error(`${output.fileName}: ${bytes} bytes exceeds the ${limit}-byte JavaScript budget`);
      }
      for (const entry of Object.values(bundle)) {
        if (entry.type !== 'chunk' || !entry.isEntry) continue;
        const visited = new Set<string>();
        const pending: OutputChunk[] = [entry];
        let bytes = 0;
        while (pending.length) {
          const chunk = pending.pop()!;
          if (visited.has(chunk.fileName)) continue;
          visited.add(chunk.fileName);
          bytes += Buffer.byteLength(chunk.code);
          for (const name of chunk.imports) {
            const dependency = bundle[name];
            if (dependency?.type === 'chunk') pending.push(dependency);
          }
        }
        if (bytes > initialLimit) this.error(`${entry.fileName}: ${bytes} initial JavaScript bytes exceeds the ${initialLimit}-byte budget`);
      }
    },
  };
}
