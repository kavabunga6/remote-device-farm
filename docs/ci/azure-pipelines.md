# Задача Azure Pipelines

[Интеграции](README.md) · [Требования к машине CI](native-packages.md) · [Версии](compatibility.md)

Расширение добавляет задачу `RemoteDeviceFarm@0` с обработчиком на Node.js 24 и восстановлением после задания. Скрипты уже упакованы в VSIX. Во время сборки задачи скачивать их отдельно не требуется.

## 1. Собрать и установить расширение

```bash
npm ci --prefix integrations/azure-pipelines --ignore-scripts
RDF_AZURE_PUBLISHER=your-publisher node scripts/package-native-ci.mjs azure
```

Найдите VSIX в `integrations/azure-pipelines/build/distributions/`. Перед установкой укажите издателя вашей организации вместо значения из примера. Загрузите пакет через управление расширениями организации. Публичной публикации в Marketplace нет.

## 2. Подключить к конвейеру

Используйте Linux-агент Azure от 4.265.1. Установите инструменты Android и заранее подготовьте домашний каталог ADB для конкретного задания. Сохраните токен в секретной переменной конвейера. Для закрытого ключа и при необходимости файла доверенных сертификатов используйте **Secure Files**.

```yaml
pool:
  name: AndroidLinux
jobs:
  - job: AndroidTests
    timeoutInMinutes: 60
    cancelTimeoutInMinutes: 5
    steps:
      - checkout: self
      - task: DownloadSecureFile@1
        name: adbkey
        inputs:
          secureFile: ci-adbkey
      - task: RemoteDeviceFarm@0
        name: device
        inputs:
          url: https://farm.example.com
          profile: android-30
          adbKeyId: 33333333-3333-4333-8333-333333333333
          adbKeyFile: $(adbkey.secureFilePath)
          prepareScript: ci/build.sh
          testScript: ci/android-tests.sh
        env:
          RDF_TOKEN: $(RDF_TOKEN)
      - task: PublishTestResults@2
        condition: always()
        inputs:
          testResultsFormat: JUnit
          testResultsFiles: rdf-artifacts/**/junit/**/*.xml
          failTaskOnFailedTests: true
      - task: PublishPipelineArtifact@1
        condition: always()
        inputs:
          targetPath: $(Build.SourcesDirectory)/rdf-artifacts
          artifact: device-results
```

Если задача повторяется в одном конвейере, каждый экземпляр хранит состояние в своём каталоге. В имени переменной состояния используется ID экземпляра. Завершающий обработчик получает защищённое окружение задачи и повторяет сохранённый запрос освобождения.

## 3. Проверить результат

Локально проверены упаковка VSIX через официальный `tfx`, автономный запуск обработчиков, параметры и сохранение состояния. В своей организации проверьте установку, выдачу и удаление защищённых файлов, загрузку JUnit и отмену задания.
