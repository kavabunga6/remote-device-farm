export function cacheReferenceKey(ref: string): string;
export function farmCacheReference(ref: string): boolean;
export function retainedCacheReferences(item: { tags: string[]; digests?: string[] }, tag: string): string[];
