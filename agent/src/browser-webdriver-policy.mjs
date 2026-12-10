import { check, keys, object, prompt, timeouts, validateWebDriverCommand } from './webdriver-command-policy.mjs';
export { fail, identifier, object, safeCapabilities } from './webdriver-command-policy.mjs';

function capabilities(input, { browserName = 'chromium', browserVersion, timeoutMs = 150000 } = {}) {
  const engines = {
    chromium: ['chrome', 'goog:chromeOptions', '/usr/bin/chromium'],
    chrome: ['chrome', 'goog:chromeOptions', '/usr/bin/google-chrome'],
    edge: ['MicrosoftEdge', 'ms:edgeOptions', '/usr/bin/microsoft-edge'],
    firefox: ['firefox', 'moz:firefoxOptions', '/usr/bin/firefox-esr'],
  };
  check(Object.hasOwn(engines, browserName));
  const [driverName, optionsKey, binary] = engines[browserName];
  check(keys(input, ['capabilities']) && keys(input.capabilities, ['alwaysMatch', 'firstMatch']));
  const always = input.capabilities.alwaysMatch === undefined ? {} : input.capabilities.alwaysMatch;
  const alternatives = input.capabilities.firstMatch === undefined ? [{}] : input.capabilities.firstMatch;
  check(object(always) && Array.isArray(alternatives) && alternatives.length > 0 && alternatives.length <= 16);
  function validate(caps) {
    check(keys(caps, ['browserName', 'browserVersion', 'acceptInsecureCerts', 'pageLoadStrategy', 'timeouts', 'unhandledPromptBehavior', optionsKey]));
    for (const [key, value] of Object.entries(caps)) {
      if (key === 'browserName') check(browserName === 'chromium' || browserName === 'chrome'
        ? ['chrome', 'chromium'].includes(value) : [browserName, driverName].includes(value));
      if (key === 'browserVersion') check(browserVersion !== undefined && value === browserVersion);
      if (key === 'acceptInsecureCerts') check(typeof value === 'boolean');
      if (key === 'pageLoadStrategy') check(['normal', 'eager', 'none'].includes(value));
      if (key === 'timeouts') check(timeouts(value));
      if (key === 'unhandledPromptBehavior') check(prompt(value));
      if (key === optionsKey) check(keys(value, browserName === 'firefox' ? ['args'] : ['args', 'extensions']) &&
        Object.values(value).every(list => Array.isArray(list) && list.length === 0));
    }
  }
  validate(always);
  const firstMatch = alternatives.map(alternative => {
    validate(alternative);
    check(!Object.keys(alternative).some(key => Object.hasOwn(always, key)));
    const merged = { ...always, ...alternative };
    delete merged[optionsKey];
    delete merged.browserName;
    delete merged.browserVersion;
    merged.timeouts = { script: Math.min(30000, timeoutMs), pageLoad: Math.min(120000, timeoutMs), implicit: 0, ...merged.timeouts };
    return merged;
  });
  return { capabilities: { alwaysMatch: { browserName: driverName, ...(browserVersion === undefined ? {} : { browserVersion }), [optionsKey]: {
    binary, args: browserName === 'firefox' ? ['--width=1920', '--height=1080'] : ['--window-size=1920,1080', '--window-position=0,0', '--start-maximized'],
  } }, firstMatch } };
}

export function command(params, context) {
  return validateWebDriverCommand(params, body => capabilities(body, context));
}
