export function validIosControl(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  const { action } = params;
  const fields = { connect: [], home: [], settings: [], rotate: [], tap: ['x', 'y'], swipe: ['direction'], text: ['text'] };
  if (action === 'touch') {
    fields.touch = ['phase', 'gestureId', 'x', 'y'];
    if (!['down', 'move', 'up'].includes(params.phase) || typeof params.gestureId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(params.gestureId) ||
        ![params.x, params.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return false;
  }
  if (action === 'swipe' && Object.hasOwn(params, 'startX')) {
    const coordinates = ['startX', 'startY', 'endX', 'endY'];
    if (!coordinates.every(key => Number.isFinite(params[key]) && params[key] >= 0 && params[key] <= 1) ||
        !Number.isInteger(params.durationMs) || params.durationMs < 50 || params.durationMs > 1500) return false;
    fields.swipe = ['direction', ...coordinates, 'durationMs'];
  }
  if ((action === 'swipe' || action === 'touch' && params.phase === 'down') && Object.hasOwn(params, 'landscape')) {
    if (typeof params.landscape !== 'boolean') return false;
    fields[action].push('landscape');
  }
  if (typeof action !== 'string' || !Object.hasOwn(fields, action) || Object.keys(params).length !== fields[action].length + 1 ||
      fields[action].some(key => !Object.hasOwn(params, key))) return false;
  if (action === 'tap' && ![params.x, params.y].every(n => Number.isFinite(n) && n >= 0 && n < 16384)) return false;
  if (action === 'swipe' && !['up', 'down', 'left', 'right'].includes(params.direction)) return false;
  if (action === 'text' && (typeof params.text !== 'string' || !params.text || params.text.length > 1000 ||
      /[\u0000-\u0008\u000b-\u001f\u007f\ue000-\uf8ff]/u.test(params.text))) return false;
  return true;
}
