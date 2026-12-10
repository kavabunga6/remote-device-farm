import { Builder, By } from 'selenium-webdriver';
import edge from 'selenium-webdriver/edge.js';
import { ClientError } from './client.mjs';
import { runExample } from './lease.mjs';
import { screenshotArtifact } from './artifact.mjs';
import { standardConfig, standardTransport } from './standard-transport.mjs';

await runExample(async () => {
  const settings = standardConfig();
  const running = new AbortController();
  const stop = () => running.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const transport = standardTransport(settings, running.signal);
  let driver, confirmed = false, failure;
  try {
    const options = { ...(settings.hostId ? { hostId: settings.hostId, deviceId: settings.deviceId } : {}) };
    const builder = new Builder().disableEnvironmentOverrides()
      .usingServer(settings.base + settings.entryPath).usingHttpAgent(transport.agent)
      .withCapabilities({ browserName: settings.browserName, platformName: 'Linux',
        ...(settings.browserVersion ? { browserVersion: settings.browserVersion } : {}),
        ...(Object.keys(options).length ? { 'rdf:options': options } : {}) });
    if (settings.browserName === 'MicrosoftEdge') builder.setEdgeOptions(new edge.Options());
    driver = await builder.build();
    await driver.getSession();
    confirmed = true;
    transport.ready();
    await driver.get(settings.target);
    if (settings.expectedTitle !== undefined && await driver.getTitle() !== settings.expectedTitle) {
      throw new ClientError('Page title assertion failed');
    }
    if (settings.selector) await driver.findElement(By.css(settings.selector));
    if (settings.output) await screenshotArtifact(await driver.takeScreenshot(), settings.output);
    running.signal.throwIfAborted();
    console.log('Standard Selenium navigation and requested assertions completed.');
  } catch (error) {
    failure = error instanceof ClientError ? error
      : new ClientError(transport.failure || 'Standard Selenium check failed');
  } finally {
    const uncertain = !confirmed && transport.creationUncertain;
    transport.cleanup();
    if (confirmed) {
      try { await driver.quit(); }
      catch {
        console.error('Driver quit was not confirmed. Inspect owned sessions before reusing the resource.');
        failure ??= new ClientError('Standard Selenium cleanup failed');
      }
    } else if (uncertain) {
      console.error('Session creation was not confirmed. Inspect owned sessions; server cleanup or lease expiry is the fallback.');
    }
    transport.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
  if (failure) throw failure;
});
