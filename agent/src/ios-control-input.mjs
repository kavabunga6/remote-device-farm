export function validIosControl(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  const { action } = params;
  const fields = { connect: [], home: [], settings: [], rotate: [], tap: ['x', 'y'], swipe: ['direction'], text: ['text'] };
  if (typeof action !== 'string' || !Object.hasOwn(fields, action) || Object.keys(params).length !== fields[action].length + 1 ||
      fields[action].some(key => !Object.hasOwn(params, key))) return false;
  if (action === 'tap' && ![params.x, params.y].every(n => Number.isFinite(n) && n >= 0 && n < 16384)) return false;
  if (action === 'swipe' && !['up', 'down', 'left', 'right'].includes(params.direction)) return false;
  if (action === 'text' && (typeof params.text !== 'string' || !params.text || params.text.length > 1000 ||
      /[\u0000-\u0008\u000b-\u001f\u007f\ue000-\uf8ff]/u.test(params.text))) return false;
  return true;
}
