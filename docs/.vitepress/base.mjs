// The portable ZIP is served at /. Project sites live under /repository/.
export function wikiBase(value = process.env.RDF_WIKI_BASE ?? '/') {
  if (!/^\/(?:[\w.-]+\/)*$/.test(value) || value.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('RDF_WIKI_BASE must be / or a path such as /repository/');
  }
  return value;
}

// An absolute link can work on localhost while silently leaving the project on Pages.
export function resolveWikiLink(href, file, base) {
  const origin = 'https://wiki.invalid';
  const url = new URL(href.replaceAll('&amp;', '&'), origin + base + file);
  const path = decodeURIComponent(url.pathname);
  if (url.origin !== origin || !path.startsWith(base) || path.includes('\\') ||
      path.split('/').some(segment => segment === '..' || segment === '.')) {
    throw new Error('Link leaves the published wiki');
  }
  return { path: path.slice(base.length), anchor: decodeURIComponent(url.hash.slice(1)) };
}
