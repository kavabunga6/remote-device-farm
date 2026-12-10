import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

for (const browser of ['chrome', 'edge']) test(`${browser} Dockerfile preserves worker and integrity contracts`, async () => {
  const source = await readFile(new URL(`Dockerfile.${browser}`, import.meta.url), 'utf8');
  assert.match(source, /ARG BASE_IMAGE=debian:bookworm-slim/);
  assert.match(source, /test "\$TARGETARCH" = amd64/);
  assert.match(source, /arm64 is unsupported/);
  assert.ok(source.indexOf('sha256sum --check --strict') < source.indexOf(browser === 'chrome' ? 'unzip -q /tmp/browser' : 'dpkg-deb -f'));
  for (const dependency of ['bash', 'xvfb', 'x11-utils', 'openbox', 'ffmpeg', 'xdotool', 'python3', 'libnss3', 'libgbm1', 'fonts-liberation']) assert.ok(source.includes(dependency));
  assert.match(source, /COPY --chmod=0555 entrypoint.sh \/opt\/browser-worker\/entrypoint.sh/);
  assert.match(source, /COPY --chmod=0444 \*\.py \/opt\/browser-worker\//);
  assert.match(source, /USER 1200:1201/);
  assert.match(source, /EXPOSE 4444 9000/);
  assert.match(source, new RegExp(`RDF_BROWSER_NAME=${browser}`));
  assert.match(source, /exec \/opt\/.* "\$@"/);
  assert.match(source, new RegExp(browser === 'chrome' ? '/usr/bin/chromedriver' : '/usr/bin/msedgedriver'));
  assert.doesNotMatch(source, /--no-sandbox|--disable-setuid-sandbox|--privileged|docker\.sock|AGENT_TOKEN|curl |wget /);
});

test('common entrypoint uses headed Xvfb and correct vendor drivers', async () => {
  const entrypoint = await readFile(new URL('entrypoint.sh', import.meta.url), 'utf8');
  assert.match(entrypoint, /chromium\|chrome\) driver=\(\/usr\/bin\/chromedriver/);
  assert.match(entrypoint, /edge\) driver=\(\/usr\/bin\/msedgedriver/);
  assert.match(entrypoint, /python3 \/opt\/browser-worker\/video\.py --desktop-size/);
  assert.match(entrypoint, /\$\{desktop_size\}x24/);
  assert.doesNotMatch(entrypoint, /--no-sandbox|--headless/);
});
