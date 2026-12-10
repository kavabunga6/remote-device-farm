import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { Agent, type ClientRequest, type RequestOptions } from 'node:http';
import { resourceFixture } from './support/resource-fixture.js';

test('stock Selenium 4.40 Builder uses root and hub remote endpoints with injected bearer headers', async t => {
  const require = createRequire(new URL('../../examples/browser/package.json', import.meta.url));
  let selenium;
  try { selenium = require('selenium-webdriver'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    t.skip('Install examples/browser dependencies to run the official Selenium client integration'); return;
  }
  assert.equal(require('selenium-webdriver/package.json').version, '4.40.0');
  const edge = require('selenium-webdriver/edge');
  const f = await resourceFixture(); f.automate();
  let injected = 0;
  try {
    await f.pool.query('UPDATE hosts SET devices=$1', [JSON.stringify([...f.devices,
      { ...f.devices[0], id: 'edge', browserName: 'edge' }])]);
    const issued = await f.request('POST', '/api/tokens', { name: 'Synthetic standard Selenium test' });
    assert.equal(issued.status, 201); const token = (await issued.json() as any).token;
    class AuthAgent extends Agent {
      override addRequest(req: ClientRequest, options: RequestOptions) {
        req.setHeader('Authorization', 'Bearer ' + token); injected++;
        super.addRequest(req, options);
      }
    }
    const agent = new AuthAgent();
    try {
      for (const prefix of ['', '/wd/hub']) {
        for (const browserName of ['chrome', 'MicrosoftEdge']) {
        const builder = new selenium.Builder().usingServer(f.url + prefix).usingHttpAgent(agent)
          .withCapabilities({ browserName, platformName: 'Linux', browserVersion: '123.0', 'rdf:options': { queueTimeoutMs: 5000 } });
        if (browserName === 'MicrosoftEdge') builder.setEdgeOptions(new edge.Options());
        const driver = builder.build();
        try {
          await driver.getSession();
          await driver.get('https://example.invalid/authorized-test');
          assert.equal(await driver.getTitle(), 'Synthetic title');
        } finally { await driver.quit(); }
        assert.equal((await f.pool.query('SELECT id FROM sessions')).rowCount, 0);
        const forwarded = (f.calls.findLast(c => c.action === 'webdriver' && c.params.path === '/session')!.params.body as any).capabilities.alwaysMatch;
        assert.equal(forwarded.browserName, browserName);
        assert.ok(!Object.hasOwn(forwarded, 'platformName'));
        }
      }
      assert.equal(injected, 16);
      assert.equal(f.calls.filter(c => c.action === 'start').length, 4);
      assert.ok(f.calls.filter(c => c.action === 'webdriver').every(c => c.params.client === 'automation'));
    } finally { agent.destroy(); }
  } finally { await f.close(); }
});
