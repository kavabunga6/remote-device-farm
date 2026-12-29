// Public downloads and VitePress output must never inherit local files or credentials.
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, posix } from 'node:path';
import { checkPng, checkText } from './public-file-checks.mjs';

const credential = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:github_pat_|gh[oprsu]_|glpat-)[a-zA-Z0-9_-]{20,}|(?:https?|postgres(?:ql)?):\/\/[^\s/:@<>"']+:[^\s/@<>"']+@|Authorization:\s*Bearer\s+[a-z0-9._~-]{28,}/i;
// Personal and system tokens have a recognizable prefix even outside an HTTP header.
// Also catch pasted values in examples of shell, dotenv, Compose and JSON configuration.
const farmToken = /\brdf_[A-Za-z0-9_-]{43}/;
const assignment = /\b(?:AGENT_TOKEN|RDF_TOKEN|ADMIN_TOKEN|POSTGRES_PASSWORD|LOCAL_ADMIN_PASSWORD|OIDC_CLIENT_SECRET|LDAP_BIND_PASSWORD|(?:PREVIOUS_)?SECRETS_KEY)["']?\s*[:=]\s*["']?(?!REPLACE_WITH_)[A-Za-z0-9_+./~=-]{16,}/i;
const localPath = /(?:\b[a-z]:[\\/]+(?:Users|projects|development|Documents and Settings)[\\/]|\/Users\/[^/\s"'<>]+|file:\/\/\/[A-Za-z]:[\\/])/;
const privateHost = /(?:^|[\s/:@"'<>(=])[\da-z_-]+(?:\.[\da-z_-]+)*\.(?:local|lan|home\.arpa)(?![\da-z_-])/i;
const sourceMap = /(?:\/\/[#@]|\/\*#)\s*sourceMappingURL\s*=/;

export function assertPublicText(name, data) {
  const text = data.toString('utf8');
  if (text.includes('\0')) throw new Error(name + ': unexpected binary data');
  const reasons = [];
  // URLs in Markdown and rendered pages may percent-encode paths or credentials.
  const decoded = text.replace(/%([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  for (const value of decoded === text ? [text] : [text, decoded]) {
    reasons.push(...checkText('docs/' + name, value));
    if (localPath.test(value)) reasons.push('local path');
    if (privateHost.test(value)) reasons.push('local hostname');
    if (credential.test(value) || farmToken.test(value) || assignment.test(value)) reasons.push('possible credential');
  }
  if (/\.(js|css)$/.test(name) && sourceMap.test(text)) reasons.push('source map');
  if (reasons.length) throw new Error(name + ': ' + [...new Set(reasons)].join(', '));
}

// Vite copies public/ verbatim, including ignored files. Check it before writing generated examples.
export function checkPublicDirectory(root, allowed) {
  if (!lstatSync(root).isDirectory()) throw new Error('Expected a real public directory');
  const visit = folder => {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const file = posix.join(folder, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (!entry.isFile() || !allowed.has(file)) throw new Error('Unexpected public file or link. Check docs/public before building.');
    }
  };
  visit('');
}

export function checkSiteFiles(dist, output, pages, downloads) {
  const named = new Set([
    '404.html', 'hashmap.json', 'logo.svg', 'vp-icons.css', 'api/openapi.yaml',
    'security/dependency-licenses.json', 'examples/profiles-test-images.json', 'screenshots/manifest.json',
    ...pages, ...[...downloads].map(name => 'downloads/' + name),
  ]);
  for (const file of output) {
    if (!named.has(file) && !/^assets\/(?:chunks\/)?[@\w.-]+\.[\w-]{8,}(?:\.lean)?\.(?:js|css|woff2|png)$/.test(file)) {
      throw new Error('Unexpected file in built wiki. Check output before publishing.');
    }
    const data = readFileSync(join(dist, file));
    if (file.endsWith('.png')) checkPng(file, data);
    // The main checker verifies the exact archive bytes against the scanned source bundle.
    else if (!file.endsWith('.woff2') && !file.endsWith('.tar.gz')) assertPublicText(file, data);
  }
}
