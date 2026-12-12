import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';

test('a rejected lazy tool leaves the mounted stream and another tool draft intact', { timeout: 30_000 }, async () => {
  const bundle = await build({
    stdin: { contents: `
      import { useEffect, useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { SessionToolPanel, LogcatPanel, DeviceInfoPanel } from './src/tools/SessionToolPanels';
      function Fixture() {
        const [active, setActive] = useState('info');
        const canvas = useRef(null);
        useEffect(() => {
          let frame = 0;
          const timer = setInterval(() => { canvas.current.dataset.frame = String(++frame); }, 10);
          return () => clearInterval(timer);
        }, []);
        return <><canvas id="stream" ref={canvas} />
          <button id="logs" onClick={() => setActive('logs')}>logs</button>
          <button id="info" onClick={() => setActive('info')}>info</button>
          <section hidden={active !== 'logs'}><SessionToolPanel id="logs" active={active === 'logs'}>
            <LogcatPanel />
          </SessionToolPanel></section>
          <section hidden={active !== 'info'}><SessionToolPanel id="info" active={active === 'info'}>
            <DeviceInfoPanel />
          </SessionToolPanel></section>
        </>;
      }
      createRoot(document.getElementById('root')).render(<Fixture />);
    `, loader: 'tsx', resolveDir: fileURLToPath(new URL('.', import.meta.url)) },
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    plugins: [{ name: 'browser-tool-fixtures', setup(build) {
      build.onResolve({ filter: /\/(?:LogcatPanel|DeviceInfoPanel|EnvPanel|NetworkPanel|PerformancePanel|WebViewsPanel|AppsPanel|SessionArtifactsPanel|env-api|i18n|LoadingDialog)$/ }, args => ({ path: args.path.split('/').at(-1), namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => {
        if (path === 'LogcatPanel') return { contents: `throw new Error('chunk load failed'); export function LogcatPanel() { return null; }`, loader: 'tsx' };
        if (path === 'DeviceInfoPanel') return { contents: `export function DeviceInfoPanel() { return <input id="draft" defaultValue="" />; }`, loader: 'tsx', resolveDir: fileURLToPath(new URL('.', import.meta.url)) };
        if (path === 'i18n') return { contents: 'export const t = key => key;' };
        if (path === 'env-api') return { contents: 'export async function loadEnv() { return { showTouches: true }; }' };
        return { contents: `export function ${path}() { return null; }` };
      });
    } }],
  });
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.locator('#draft').fill('retained draft');
    const stream = await page.locator('#stream').elementHandle();
    await page.locator('#logs').click();
    await page.getByRole('alert').waitFor({ state: 'visible' });
    assert.equal(await stream.evaluate(element => element.isConnected && element === document.querySelector('#stream')), true);
    const frame = Number(await stream.getAttribute('data-frame'));
    await page.waitForFunction(previous => Number(document.querySelector('#stream').dataset.frame) > previous, frame);
    await page.locator('#info').click();
    assert.equal(await page.locator('#draft').inputValue(), 'retained draft');
  } finally {
    await browser.close();
  }
});
