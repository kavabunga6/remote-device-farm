# Bitbucket Pipelines Pipe

[Интеграции](README.md) · [Требования к машине CI](native-packages.md) · [Версии](compatibility.md)

Docker-образ Pipe содержит Node.js, JDK 17, ADB и общие скрипты. Он подключается к удалённому устройству без доступа к Docker-сокету, привилегированного режима и локального эмулятора. Дополнительные SDK и инструменты тестов устанавливает скрипт подготовки проекта.

## 1. Собрать образ Pipe

```bash
node scripts/package-native-ci.mjs bitbucket
docker build -t registry.example.com/remote-device-farm-pipe:0.1.0 \
  integrations/bitbucket-pipe/build/context
docker push registry.example.com/remote-device-farm-pipe:0.1.0
```

Используйте собственный реестр организации вместо адреса из примера. После сборки закрепите версию Pipe по digest. Публичного образа Pipe нет.

## 2. Настроить задание

Сохраните `RDF_TOKEN`, `RDF_ADB_KEY_BASE64` и при необходимости `RDF_CA_BASE64` в защищённых переменных. Закрытый ключ должен соответствовать UUID открытого ключа. Pipe декодирует секреты во временный домашний каталог вне рабочей копии и артефактов и удаляет их при выходе.

```yaml
pipelines:
  custom:
    android-tests:
      - step:
          name: Android tests
          max-time: 60
          script:
            - pipe: docker://registry.example.com/remote-device-farm-pipe:0.1.0
              variables: &device
                RDF_URL: https://farm.example.com
                RDF_PROFILE: android-30
                RDF_ADB_KEY_ID: 33333333-3333-4333-8333-333333333333
                RDF_TOKEN: $RDF_TOKEN
                RDF_ADB_KEY_BASE64: $RDF_ADB_KEY_BASE64
                RDF_PREPARE_SCRIPT: ci/build.sh
                RDF_TEST_SCRIPT: ci/android-tests.sh
          after-script:
            - pipe: docker://registry.example.com/remote-device-farm-pipe:0.1.0
              variables:
                <<: *device
                RDF_OPERATION: recover
          artifacts:
            upload:
              - name: device-results
                type: shared
                paths: ["rdf-artifacts/**"]
                capture-on: always
              - name: device-tests
                type: test-reports
                paths: ["rdf-artifacts/**/junit/**/*.xml"]
```

## 3. Проверить освобождение и отчёт

По умолчанию выполняется `run`. Для `recover` нужны исходный файл `ci-state.json` и та же учётная запись. Если используется частный центр сертификации, повторно предоставьте доверенный сертификат. При ошибке тестов или очистки задание возвращает ненулевой код. Шаг `after-script` сохраняет этот результат.

Новые файлы JUnit копируются в `rdf-artifacts/RUN_UUID/junit/`. В примере путь подключён к артефактам тестовых отчётов. Ограничьте сроки хранения и доступ к данным приложения.

Локально проверены контекст сборки, метаданные и общие скрипты. В GitHub CI образ запускается с имитацией API и ADB. Проверяются удаление закрытого ключа, ошибка тестов и восстановление во втором контейнере. Загрузку из реестра, запуск и отмену в Bitbucket нужно проверить отдельно.
