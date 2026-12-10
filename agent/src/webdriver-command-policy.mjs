export const fail = () => Object.assign(new Error('browser_webdriver_rejected'), { code: 'browser_webdriver_rejected' });
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/.test(value) && !value.includes('..');
export const check = condition => { if (!condition) throw fail(); };
export const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const integer = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const text = (value, max = 4096) => typeof value === 'string' && value.length <= max;
const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
const element = value => keys(value, [elementKey]) && identifier(value[elementKey]);
export const timeouts = value => keys(value, ['script', 'pageLoad', 'implicit']) && Object.entries(value).every(([key, n]) =>
  integer(n, { script: 30000, pageLoad: 120000, implicit: 10000 }[key]));
export const prompt = value => ['dismiss', 'accept', 'dismiss and notify', 'accept and notify', 'ignore'].includes(value);

function actions(body) {
  check(keys(body, ['actions']) && Array.isArray(body.actions) && body.actions.length <= 16);
  const ids = new Set();
  let total = 0;
  for (const source of body.actions) {
    check(keys(source, ['type', 'id', 'parameters', 'actions']) && identifier(source.id) && !ids.has(source.id));
    ids.add(source.id);
    check(['none', 'key', 'pointer', 'wheel'].includes(source.type));
    check(Array.isArray(source.actions) && (total += source.actions.length) <= 2048);
    if (source.parameters !== undefined) check(source.type === 'pointer' && keys(source.parameters, ['pointerType']) &&
      ['mouse', 'pen', 'touch'].includes(source.parameters.pointerType));
    for (const action of source.actions) {
      check(object(action));
      if (action.type === 'pause') {
        check(keys(action, ['type', 'duration']) && (action.duration === undefined || integer(action.duration, 120000)));
      } else if (source.type === 'key') {
        check(keys(action, ['type', 'value']) && ['keyDown', 'keyUp'].includes(action.type) &&
          text(action.value, 2) && [...action.value].length === 1);
      } else if (source.type === 'pointer' && ['pointerDown', 'pointerUp'].includes(action.type)) {
        check(keys(action, ['type', 'button']) && integer(action.button, 4));
      } else {
        const wheel = source.type === 'wheel' && action.type === 'scroll';
        check(wheel || (source.type === 'pointer' && action.type === 'pointerMove'));
        check(keys(action, ['type', 'x', 'y', 'duration', 'origin', ...(wheel ? ['deltaX', 'deltaY'] : [])]));
        check(['x', 'y', ...(wheel ? ['deltaX', 'deltaY'] : [])].every(key => Number.isSafeInteger(action[key]) && Math.abs(action[key]) <= 1000000));
        check(action.duration === undefined || integer(action.duration, 120000));
        check(action.origin === undefined || action.origin === 'viewport' || (!wheel && action.origin === 'pointer') || (!wheel && element(action.origin)));
      }
    }
  }
}

export function validateWebDriverCommand(params, createCapabilities, extension) {
  check(keys(params, ['method', 'path', 'body', 'client']));
  const { method, path } = params;
  const body = params.body === undefined && method === 'POST' ? {} : params.body;
  const client = params.client === undefined ? 'automation' : params.client;
  check(['manual', 'automation'].includes(client) && ['GET', 'POST', 'DELETE'].includes(method));
  check(text(path, 1024) && /^\/[A-Za-z0-9_./-]+$/.test(path) && !path.includes('..') && !path.includes('//'));
  if (method !== 'POST') check(body === undefined);
  else check(object(body));
  if (method === 'GET' && path === '/status') return { method, path, client, status: true };
  if (method === 'POST' && path === '/session') return { method, path, client, create: true,
    body: createCapabilities(body) };
  const match = /^\/session\/([^/]+)(.*)$/.exec(path);
  check(match && identifier(match[1]));
  const route = match[2];
  if (extension?.(method, route, body)) return { method, path, client, body, backendId: match[1] };
  const id = '[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}';
  const name = '[A-Za-z0-9_-]{1,128}';
  const get = new RegExp(`^(?:/(?:timeouts|url|title|source|screenshot|window|window/(?:handles|rect)|alert/text|cookie|element/active)|/cookie/${name}|/element/${id}/(?:selected|text|name|rect|enabled|computedrole|computedlabel|screenshot|shadow|(?:attribute|property|css)/${name}))$`);
  const post = new RegExp(`^(?:/(?:timeouts|url|back|forward|refresh|window|window/(?:new|rect|maximize|minimize|fullscreen)|frame|frame/parent|element|elements|execute/(?:sync|async)|cookie|actions|alert/(?:dismiss|accept|text)|print)|/element/${id}/(?:element|elements|click|clear|value)|/shadow/${id}/(?:element|elements))$`);
  check(method === 'GET' ? get.test(route) : method === 'POST' ? post.test(route) : new RegExp(`^(?:|/window|/cookie|/cookie/${name}|/actions)$`).test(route));
  if (method === 'POST') validateBody(route, body);
  return { method, path, client, body, backendId: match[1], end: method === 'DELETE' && route === '' };
}

function validateBody(route, body) {
  if (route === '/timeouts') check(timeouts(body));
  else if (route === '/url') {
    check(keys(body, ['url']) && text(body.url, 16384));
    if (body.url !== 'about:blank') {
      let url;
      try { url = new URL(body.url); } catch { throw fail(); }
      check(/^https?:$/.test(url.protocol) && url.hostname && !url.username && !url.password && !/[\x00-\x20\\]/.test(body.url));
    }
  } else if (route.startsWith('/execute/')) {
    check(keys(body, ['script', 'args']) && text(body.script, 1024 * 1024) && !/^\s*mobile\s*:/i.test(body.script) && Array.isArray(body.args));
  } else if (route === '/actions') actions(body);
  else if (/\/(?:element|elements)$/.test(route)) check(keys(body, ['using', 'value']) &&
    ['css selector', 'link text', 'partial link text', 'tag name', 'xpath'].includes(body.using) && text(body.value, 65536));
  else if (/\/element\/[^/]+\/value$/.test(route)) check(keys(body, ['text', 'value']) &&
    (text(body.text, 65536) || (Array.isArray(body.value) && body.value.length <= 65536 && body.value.every(value => text(value, 2)))) &&
    (body.text === undefined || text(body.text, 65536)) && (body.value === undefined || (Array.isArray(body.value) && body.value.every(value => text(value, 2)))));
  else if (route === '/frame') check(keys(body, ['id']) && (body.id === null || integer(body.id, 65535) || element(body.id)));
  else if (route === '/window') check(keys(body, ['handle']) && identifier(body.handle));
  else if (route === '/window/new') check(keys(body, ['type']) && (body.type === undefined || ['tab', 'window'].includes(body.type)));
  else if (route === '/window/rect') check(keys(body, ['x', 'y', 'width', 'height']) && Object.entries(body).every(([key, n]) =>
    n === null || (Number.isSafeInteger(n) && Math.abs(n) <= 32768 && (!['width', 'height'].includes(key) || n >= 0))));
  else if (route === '/alert/text') check(keys(body, ['text']) && text(body.text, 65536));
  else if (route === '/cookie') {
    const c = body.cookie;
    check(keys(body, ['cookie']) && keys(c, ['name', 'value', 'path', 'domain', 'secure', 'httpOnly', 'expiry', 'sameSite']) && text(c.name) && text(c.value, 65536));
    check(['path', 'domain'].every(key => c[key] === undefined || text(c[key])) && ['secure', 'httpOnly'].every(key => c[key] === undefined || typeof c[key] === 'boolean'));
    check((c.expiry === undefined || integer(c.expiry, Number.MAX_SAFE_INTEGER)) && (c.sameSite === undefined || ['Strict', 'Lax', 'None'].includes(c.sameSite)));
  } else if (route === '/print') {
    check(keys(body, ['orientation', 'scale', 'background', 'page', 'margin', 'pageRanges', 'shrinkToFit']));
    check(body.orientation === undefined || ['portrait', 'landscape'].includes(body.orientation));
    check(body.scale === undefined || (Number.isFinite(body.scale) && body.scale >= 0.1 && body.scale <= 2));
    check(['background', 'shrinkToFit'].every(key => body[key] === undefined || typeof body[key] === 'boolean'));
    for (const [key, allowed] of [['page', ['width', 'height']], ['margin', ['top', 'bottom', 'left', 'right']]]) {
      check(body[key] === undefined || (keys(body[key], allowed) && Object.values(body[key]).every(n => Number.isFinite(n) && n >= 0 && n <= 1000)));
    }
    check(body.pageRanges === undefined || (Array.isArray(body.pageRanges) && body.pageRanges.length <= 100 && body.pageRanges.every(range => text(range, 32) && /^\d+(?:-\d+)?$/.test(range))));
  } else check(Object.keys(body).length === 0);
}

export function safeCapabilities(caps) {
  if (!object(caps)) throw fail();
  const safe = {};
  for (const key of ['browserName', 'browserVersion', 'platformName']) if (text(caps[key], 128)) safe[key] = caps[key];
  for (const key of ['acceptInsecureCerts', 'setWindowRect', 'strictFileInteractability']) if (typeof caps[key] === 'boolean') safe[key] = caps[key];
  if (['normal', 'eager', 'none'].includes(caps.pageLoadStrategy)) safe.pageLoadStrategy = caps.pageLoadStrategy;
  if (prompt(caps.unhandledPromptBehavior)) safe.unhandledPromptBehavior = caps.unhandledPromptBehavior;
  if (timeouts(caps.timeouts)) safe.timeouts = caps.timeouts;
  return safe;
}
