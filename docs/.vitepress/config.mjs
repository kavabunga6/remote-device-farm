import { englishSidebar, sidebar } from './sidebar.mjs';
import { defineConfig } from 'vitepress';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repository, rewriteDocumentationLink } from './links.mjs';
import { prepareDownloads } from './downloads.mjs';
import { wikiBase } from './base.mjs';

const docsRoot = fileURLToPath(new URL('..', import.meta.url));
const base = wikiBase();
await prepareDownloads(docsRoot, base);

// Keep Cyrillic letters intact so source Markdown and site fragments agree.
const slugify = text => text.normalize('NFC').trim().toLowerCase()
  .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');

const russian = {
  label: 'Русский',
  lang: 'ru-RU',
  titleTemplate: ':title · Документация',
  description: 'Пошаговые руководства по установке, работе с Android и автоматизации тестов.',
  themeConfig: {
    langMenuLabel: 'Выбрать язык',
    siteTitle: 'Device Farm · Вики',
    nav: [
      { text: 'Карта вики', link: '/' },
      { text: 'Установка', link: '/deployment/first-run' },
      { text: 'Интеграции', link: '/ci/' },
      { text: 'GitHub', link: repository },
    ],
    sidebar,
    outline: { level: [2, 3], label: 'На этой странице' },
    docFooter: { prev: 'Предыдущая страница', next: 'Следующая страница' },
    editLink: { pattern: `${repository}/edit/main/docs/:path`, text: 'Изменить страницу на GitHub' },
    sidebarMenuLabel: 'Разделы',
    returnToTopLabel: 'Наверх',
    darkModeSwitchLabel: 'Тема',
    lightModeSwitchTitle: 'Светлая тема',
    darkModeSwitchTitle: 'Тёмная тема',
    skipToContentLabel: 'Перейти к содержимому',
    notFound: { title: 'Страница не найдена', quote: 'Выберите раздел слева или найдите нужную тему через поиск.', linkLabel: 'Открыть документацию', linkText: 'К началу' },
  },
};

const english = {
  label: 'English',
  lang: 'en-US',
  titleTemplate: ':title · Device Farm',
  description: 'Set up a device farm, run Android sessions and automate tests.',
  themeConfig: {
    siteTitle: 'Device Farm · Wiki',
    langMenuLabel: 'Change language',
    nav: [
      { text: 'Wiki home', link: '/en/' },
      { text: 'Installation', link: '/en/deployment/first-run' },
      { text: 'Automation', link: '/en/ci/' },
      { text: 'GitHub', link: repository },
    ],
    sidebar: englishSidebar,
    sidebarMenuLabel: 'Sections',
    outline: { level: [2, 3], label: 'On this page' },
    editLink: { pattern: `${repository}/edit/main/docs/:path`, text: 'Edit on GitHub' },
    notFound: { title: 'Page not found', quote: 'Search for a topic or browse the wiki.', link: '/en/', linkText: 'Wiki home' },
  },
};

export default defineConfig({
  base,
  lang: 'ru-RU',
  title: 'Device Farm',
  locales: { root: russian, en: english },
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: base + 'logo.svg' }]],
  appearance: true,
  cleanUrls: false,
  srcExclude: ['public/**'],
  ignoreDeadLinks: "localhostLinks",
  rewrites: Object.fromEntries(['', 'en/'].flatMap(prefix =>
    ['', 'api/', 'ci/', 'screenshots/'].map(dir => [prefix + dir + 'README.md', prefix + dir + 'index.md']))),
  markdown: {
    anchor: { slugify },
    headers: { slugify },
    theme: { light: 'github-light', dark: 'github-dark' },
    config(md) {
      const renderCode = md.renderer.rules.code_inline;
      md.renderer.rules.code_inline = (...args) => renderCode(...args).replace("<code", "<code v-pre");
      const renderLink = md.renderer.rules.link_open;
      md.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
        const token = tokens[index];
        const href = token.attrGet('href');
        if (href) {
          const rewritten = rewriteDocumentationLink(href, env.relativePath);
          token.attrSet('href', rewritten);
          // Standalone indexes have no VitePress page module. Bypass its SPA router.
          if (rewritten.startsWith('/downloads/')) {
            // VitePress leaves links with a target or download attribute untouched.
            token.attrSet('href', base + rewritten.slice(1));
            if (rewritten.endsWith('.html')) token.attrSet('target', '_self');
            else token.attrSet('download', '');
          }
        }
        return renderLink(tokens, index, options, env, renderer);
      };
    },
  },
  themeConfig: {
    logo: '/logo.svg',
    i18nRouting: true,
    search: { provider: 'local', options: { locales: { root: { translations: {
      button: { buttonText: 'Поиск', buttonAriaLabel: 'Поиск по документации' },
      modal: { displayDetails: 'Показать подробности', resetButtonTitle: 'Очистить поиск', backButtonTitle: 'Закрыть поиск', noResultsText: 'Ничего не найдено', footer: { selectText: 'выбрать', navigateText: 'перейти', closeText: 'закрыть' } },
    } } } } },
  },
  vite: { server: { host: '127.0.0.1', port: 5174, strictPort: true, fs: { allow: [docsRoot] } } },
  async buildEnd({ outDir }) {
    for (const file of ['api/openapi.yaml', 'security/dependency-licenses.json', 'screenshots/manifest.json', 'examples/profiles-test-images.json']) {
      const destination = path.join(outDir, file);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(path.join(docsRoot, file), destination);
    }
  },
});
