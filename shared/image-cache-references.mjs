// Compare Docker Hub's familiar and fully qualified forms. Never rewrite
// the spelling of a name in a destructive Docker API request.
export const cacheReferenceKey = ref => ref.replace(/^(?:index\.)?docker\.io\//i, '').replace(/^library\/(?=[^/]+$)/, '');

export const farmCacheReference = ref => /(^|\/)rdf-emulator(?=[:@])/.test(ref);

// Docker may drop an inferred repository digest with its last tag. Explicit
// digest pins in RepoTags and names in other repositories must survive.
export function retainedCacheReferences({ tags, digests = [] }, tag) {
  const repository = tag.slice(0, tag.lastIndexOf(':'));
  return [...new Set([...tags.filter(ref => ref !== tag),
    ...digests.filter(ref => !ref.startsWith(repository + '@'))])].sort();
}
