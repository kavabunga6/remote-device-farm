import { readFile, writeFile } from 'node:fs/promises';

// Docker builds the standalone agent from agent/ without the repository root.
for (const name of ['agent-identity', 'apk-set-guard', 'image-build-state', 'image-cache-references', 'image-cleanup-timeouts']) {
  const source = await readFile(new URL(`../shared/${name}.mjs`, import.meta.url), 'utf8');
  const target = new URL(`../agent/src/generated/${name}.mjs`, import.meta.url);
  if (process.argv.includes('--check')) {
    if (await readFile(target, 'utf8') !== source) throw new Error(`${name} differs from shared/. Run node scripts/sync-agent-helpers.mjs`);
  } else await writeFile(target, source);
}
