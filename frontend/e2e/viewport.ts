// Keep desktop checks in mixed scenarios, even when small screens are excluded.
export const desktopOnly = process.env.RDF_E2E_VIEWPORTS !== 'all';
const desktopWidth = 1024;

export function includeViewport(width: number) {
  return !desktopOnly || width >= desktopWidth;
}

export function viewportCase(width: number) {
  return { tag: width < desktopWidth ? '@narrow' : '@desktop' };
}
