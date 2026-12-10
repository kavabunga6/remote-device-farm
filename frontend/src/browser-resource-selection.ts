import type { Resource } from './resource-api';

export const CONCRETE_BROWSER_FIELDS = ['browserName', 'browserVersion', 'browserProfile'] as const;

export function resourceFieldValue(resource: Resource | undefined, field: string): string | undefined {
  if (!resource) return undefined;
  const advertised = (resource as unknown as Record<string, unknown>)[field];
  const value = typeof advertised === 'string' && advertised ? advertised
    : (resource.selector as unknown as Record<string, unknown>)[field];
  return typeof value === 'string' && value ? value : undefined;
}

// Prefer a free advertised configuration initially. Never pin an arbitrary device:
// the queue can assign one matching slot on any eligible host unless requested.
export function concreteBrowserFilters(resources: readonly Resource[], previous: Record<string, string>): Record<string, string> {
  let candidates = resources.filter(resource => resource.kind === 'browser' && resourceFieldValue(resource, 'browserName'))
    .sort((a, b) => Number(a.state !== 'free') - Number(b.state !== 'free') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const result = { ...previous };
  for (const field of CONCRETE_BROWSER_FIELDS) {
    // A selected value disappearing from a later catalogue must disable matching,
    // not silently retarget an uncertain request to a different browser.
    const value = previous[field] || resourceFieldValue(candidates.find(resource => resourceFieldValue(resource, field)), field);
    if (value) {
      result[field] = value;
      candidates = candidates.filter(resource => resourceFieldValue(resource, field) === value);
    } else delete result[field];
  }
  return result;
}
