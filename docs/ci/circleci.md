# CircleCI Orb

[Интеграции](README.md) · [Требования к машине CI](native-packages.md) · [Версии](compatibility.md)

В `integrations/circleci/orb.yml` собран Orb со встроенными скриптами, повторно используемой командой и тестовым заданием. Шаг восстановления выполняется при любом исходе. Для JUnit и артефактов используются стандартные шаги CircleCI.

## 1. Подключить Orb к проекту

Готовой версии в Orb Registry нет. Включите упакованный YAML как встроенный Orb в конфигурацию приложения или после приёмки опубликуйте его в пространстве имён вашей организации. Команда `circleci orb validate integrations/circleci/orb.yml` проверит файл средствами CircleCI.

Для генерации конфигурации со встроенным Orb выполните команды из корня проекта.

```bash
npm ci --prefix integrations
node scripts/package-native-ci.mjs circleci
node --input-type=module - <<'NODE'
import fs from 'node:fs';
import {createRequire} from 'node:module';
const {parse,stringify}=createRequire(new URL('./integrations/package.json',import.meta.url))('yaml');
const config={
  version:2.1,
  orbs:{rdf:parse(fs.readFileSync('integrations/circleci/orb.yml','utf8'))},
  jobs:{android:{docker:[{image:'registry.example.com/android-ci:1.0.0'}],steps:[
    'checkout',
    {'rdf/run-tests':{
      url:'https://farm.example.com',profile:'android-30',
      'adb-key-id':'33333333-3333-4333-8333-333333333333',
      'adb-key-file':'/run/ci-secrets/adbkey',
      'prepare-script':'ci/build.sh','test-script':'ci/android-tests.sh'
    }}
  ]}},
  workflows:{tests:{jobs:[{android:{context:'android-tests'}}]}}
};
fs.writeFileSync('circleci-config.yml',stringify(config));
NODE
```

## 2. Подготовить окружение

До `rdf/run-tests` установите Android и Node.js на Linux-исполнитель. Передайте защищённый `RDF_TOKEN` через контекст `android-tests`. Подготовьте закрытый ключ отдельным защищённым файлом и изолированный домашний каталог ADB. В сгенерированной конфигурации выберите исполнитель, подходящий проекту.

Задание `rdf/test` также принимает параметр исполнителя и шаги `before-tests`. Для параллельных заданий выделите отдельные рабочие каталоги. Восстановление использует `rdf-artifacts/ci-state.json` без повторного выделения устройства.

## 3. Проверить задание

Локально проверены YAML, синхронизация встроенных ресурсов, шаги сохранения артефактов и общие скрипты. В CircleCI отдельно проверьте валидатор, работу с контекстом, загрузку JUnit и отмену задания.
