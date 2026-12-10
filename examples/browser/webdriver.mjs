import { config } from './config.mjs';
import { withLease, runExample } from './lease.mjs';
import { ClientError, DRIVER_ID } from './client.mjs';
import { screenshotArtifact } from './artifact.mjs';

// Built-in fetch only; installing the optional Selenium example is unnecessary.
await runExample(async () => {
  const settings = config();
  await withLease(settings, async ({ client, sessionId, setDriverCleanup }) => {
    const command = (method, suffix, body, options) => client.command(sessionId, method, suffix, body, options);
    const caps = { browserName: settings.browserName,
      ...(settings.browserVersion ? { browserVersion: settings.browserVersion } : {}) };
    const created = await command('POST', '/session', { capabilities: { alwaysMatch: caps } });
    if (typeof created?.sessionId !== 'string' || !DRIVER_ID.test(created.sessionId)) throw new ClientError('Invalid WebDriver session ID');
    const driverPath = `/session/${created.sessionId}`;
    setDriverCleanup(options => command('DELETE', driverPath, undefined, options));
    await command('POST', driverPath + '/url', { url: settings.target });
    await screenshotArtifact(await command('GET', driverPath + '/screenshot'), settings.output);
  });
});
