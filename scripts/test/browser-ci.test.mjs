import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const { parse } = createRequire(new URL('../../integrations/package.json', import.meta.url))('yaml');
const { jobs } = parse(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));

test('browser jobs cover each Playwright shard once and retain independent traces', () => {
  const job = jobs['browser-ui'];
  const { shard } = job.strategy.matrix;
  assert.ok(shard.length > 1);
  assert.deepEqual(job.strategy.matrix, { shard: Array.from(shard, (_, i) => i + 1) });
  assert.equal(job.strategy['fail-fast'], false);
  assert.equal(job.env.SHARD, '${{ matrix.shard }}/${{ strategy.job-total }}');
  assert.equal(job.env.RDF_E2E_VIEWPORTS, 'desktop');
  assert.ok(job.steps.some(step => step.run === 'npm run e2e -- --shard="$SHARD"'));
  const upload = job.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.ok(upload.with.name.includes('${{ matrix.shard }}'));
  assert.ok(upload.with.name.includes('${{ github.run_attempt }}'));
});
