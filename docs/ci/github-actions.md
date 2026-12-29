# GitHub Actions

[Интеграции](README.md) · [Требования к машине CI](native-packages.md) · [Версии](compatibility.md)

Корень репозитория содержит JavaScript Action с общими скриптами. До запроса устройства действие запоминает каталог запуска. Завершающий обработчик `post` выполняется с условием `always()` и повторяет незавершённое освобождение устройства.

## 1. Настроить workflow

Используйте Linux runner с изолированной средой ADB. Сохраните API-токен в `RDF_TOKEN` и подготовьте соответствующий закрытый ключ в защищённом файле. В примере файл `/run/ci-secrets/adbkey` создан за пределами репозитория.

```yaml
name: Android tests
on: [workflow_dispatch]
permissions:
  contents: read
jobs:
  android:
    runs-on: [self-hosted, linux, android]
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
      - name: Device tests
        id: device
        uses: kavabunga6/remote-device-farm@REPLACE_WITH_COMMIT_SHA
        with:
          url: https://farm.example.com
          profile: android-30
          adb-key-id: 33333333-3333-4333-8333-333333333333
          adb-key-file: /run/ci-secrets/adbkey
          prepare-script: ci/build.sh
          test-script: ci/android-tests.sh
        env:
          RDF_TOKEN: ${{ secrets.RDF_TOKEN }}
      - uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02
        if: always()
        with:
          name: android-device-results
          path: rdf-artifacts/
          retention-days: 7
```

Закрепите Action по полному SHA проверенного коммита. На облачном runner также потребуются инструменты Android, доставка закрытого ключа и домашний каталог ADB для конкретного задания. Предусмотрите время для завершения после отмены и ограничьте доступ к результатам тестов.

## 2. Получить результаты

Выходной параметр `artifacts-directory` указывает на каталог запуска с UUID. Загружайте родительский каталог с условием `always()`. Это сохранит сведения для восстановления при ошибке тестов. JUnit XML входит в артефакты. Для отображения отчёта установите подходящий обработчик в проекте приложения.

## 3. Проверить отмену

Локально на имитации API и ADB проверены обработчики, передача параметров, сохранение состояния, команды CLI, ошибки и повторное освобождение в `post`. Запуск и отмену на настоящем GitHub runner проверьте в отдельном workflow.
