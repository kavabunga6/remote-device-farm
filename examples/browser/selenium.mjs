import { WebDriver, By } from 'selenium-webdriver';
import seleniumHttp from 'selenium-webdriver/http/index.js';
import { config } from './config.mjs';
import { withLease, runExample } from './lease.mjs';
import { ClientError, commandValue, DRIVER_ID } from './client.mjs';
import { screenshotArtifact } from './artifact.mjs';

await runExample(async () => {
  const settings = config();
  await withLease(settings, async ({ client, sessionId, setDriverCleanup }) => {
    const route = `/api/sessions/${sessionId}/webdriver`;
    let cleanupOptions;
    // The official executor and WebDriver perform command serialization and
    // element/session decoding. Override transport for bounded bodies, total
    // deadlines, cancellation and no redirects (stock HttpClient lacks these).
    class FarmHttpClient extends seleniumHttp.HttpClient {
      async send(request) {
        // Auth is injected only by the shared transport, not into Selenium's
        // request objects (which its optional diagnostic logger can stringify).
        const data = await client.request(request.method, route + request.path,
          request.method === 'POST' ? request.data : undefined, cleanupOptions);
        const value = commandValue(data, { scriptResult: /\/execute\/(sync|async)$/.test(request.path) });
        if (request.method === 'POST' && request.path === '/session' &&
            (typeof value?.sessionId !== 'string' || !DRIVER_ID.test(value.sessionId))) throw new ClientError('Invalid WebDriver session ID');
        return new seleniumHttp.Response(200, { 'content-type': 'application/json' }, JSON.stringify(data));
      }
    }
    const transport = new FarmHttpClient(settings.base + route);
    const executor = new seleniumHttp.Executor(transport);
    // Omit X-RDF-WebDriver-Client to exercise the gateway's automation default.
    const status = commandValue(await client.request('GET', route + '/status'));
    if (status?.ready !== true) throw new ClientError('Remote WebDriver is not ready');
    // No Builder, Selenium Manager, local browser or local driver process.
    const driver = WebDriver.createSession(executor, { browserName: settings.browserName,
      ...(settings.browserVersion ? { browserVersion: settings.browserVersion } : {}) });
    await driver.getSession();
    setDriverCleanup(async options => { cleanupOptions = options; await driver.quit(); });
    await driver.get(settings.target);
    const title = await driver.getTitle();
    if (settings.expectedTitle !== undefined && title !== settings.expectedTitle) throw new ClientError('Page title assertion failed');
    if (settings.selector) await driver.findElement(By.css(settings.selector));
    // Selectors only locate elements. No purchase, submit or other automatic click.
    if (settings.output) await screenshotArtifact(await driver.takeScreenshot(), settings.output);
    console.log('Selenium navigation and requested assertions completed.');
  });
});
