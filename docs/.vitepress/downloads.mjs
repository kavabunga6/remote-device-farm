import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkPublicDirectory } from '../../scripts/wiki-privacy.mjs';
import { kitName, writeImageKit } from '../../scripts/package-image-kit.mjs';

// Explicit public source files only: never copy working directories, secrets or dependencies.
export const downloadFiles = [
  'scripts/rdf.sh',
  'templates/device-farm.yml',
  'integrations/common/run-tests.sh',
  'examples/maestro/settings-smoke.yaml',
  'examples/jenkins/Jenkinsfile',
  'examples/jenkins/android-tests.sh',
  'examples/teamcity/run-tests.sh',
  'examples/teamcity/android-tests.sh',
  'deploy/emulator/image-kit/Dockerfile.android',
  'deploy/emulator/image-kit/README.md',
  'deploy/emulator/image-kit/README.en.md',
  'examples/appium/build-driver.mjs',
  'examples/appium/dependencies.test.mjs',
  'examples/appium/package.json',
  'examples/appium/package-lock.json',
  'examples/appium/client.mjs',
  'examples/appium/process.mjs',
  'examples/appium/run.mjs',
  'examples/appium/settings.test.mjs',
];

export async function prepareDownloads(docsRoot, base) {
  const repositoryRoot = path.dirname(docsRoot);
  const destinationRoot = path.join(docsRoot, 'public/downloads');
  const kit = 'deploy/emulator/image-kit';
  const outputs = [...downloadFiles, kit + '/' + kitName, kit + '/' + kitName + '.sha256'];
  const allowed = new Set(['logo.svg']);
  for (const file of outputs) {
    allowed.add('downloads/' + file);
    for (const index of ['index.html', 'index.en.html']) allowed.add('downloads/' + path.posix.dirname(file) + '/' + index);
  }
  checkPublicDirectory(path.join(docsRoot, 'public'), allowed);
  for (const file of downloadFiles) {
    const destination = path.join(destinationRoot, file);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(path.join(repositoryRoot, file), destination);
  }
  await writeImageKit(path.join(destinationRoot, kit));
  for (const directory of new Set(outputs.map(file => path.posix.dirname(file)))) {
    const files = outputs.filter(file => path.posix.dirname(file) === directory);
    for (const [file, language] of [['index.html', 'ru'], ['index.en.html', 'en']]) {
      const content = directoryPage(directory, files, directory === kit, language, base);
      await writeFile(path.join(destinationRoot, directory, file), content, 'utf8');
    }
  }
}

function directoryPage(directory, files, kit, lang, base) {
  const en = lang === 'en';
  const page = base + (en ? 'en/' : '') + (kit ? 'guides/image-kit.html' : 'ci/');
  const title = kit ? 'Android Image Kit' : directory;
  const help = en
    ? (kit ? 'Save the archive and its checksum in the same folder. Both guides and the sample Dockerfile are in the archive.'
      : 'Save these files in one directory and keep their original names. They come from the same revision as this wiki.')
    : (kit ? 'Скачайте архив и его контрольную сумму в одну папку. Обе инструкции и пример Dockerfile уже входят в архив.'
      : 'Скачайте файлы в одну папку, сохранив имена. Они взяты из той же версии проекта, что и эта вики.');
  const back = en
    ? (kit ? 'Image Kit instructions' : 'Integration guides')
    : (kit ? 'Как установить Image Kit' : 'Руководства по интеграциям');
  const links = files.map(file => path.posix.basename(file)).sort((a, b) =>
    Number(b.startsWith(kitName)) - Number(a.startsWith(kitName)))
    .map(name => `<li><a download href="./${name}">${name}</a></li>`).join('\n');
  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Device Farm</title>
  <style>
    :root{color-scheme:light dark;--link:#11624e}
    @media(prefers-color-scheme:dark){:root{--link:#5dd8b6}}
    body{font:16px/1.65 system-ui;max-width:760px;margin:40px auto;padding:0 24px;overflow-wrap:anywhere}
    h1{font-size:clamp(22px,4vw,32px)}
    a{color:var(--link);text-underline-offset:3px}
    nav{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px 20px}
    nav a,li a{display:block;padding:10px 0}
    li+li{border-top:1px solid #72878755}
    ul{padding:0;list-style:none}
  </style>
</head>
<body>
  <nav>
    <a href="${page}">← ${back}</a>
    <a hreflang="${en ? 'ru' : 'en'}" lang="${en ? 'ru' : 'en'}" href="./${en ? 'index' : 'index.en'}.html">${en ? 'Русский' : 'English'}</a>
  </nav>
  <main>
    <h1>${title}</h1>
    <p>${help}</p>
    <ul>${links}</ul>
  </main>
</body>
</html>`;
}
