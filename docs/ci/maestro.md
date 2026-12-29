# Запуск Maestro на устройстве фермы

[Все интеграции и их статус](README.md) · [API и CLI](../api/README.md)

Maestro подключается к удалённому Android через ADB. Скрипт фермы получает устройство, дожидается готовности ADB и передаёт адрес тесту в переменной `ANDROID_SERIAL`. Когда тест заканчивается, скрипт освобождает сессию. Для такого запуска достаточно обычного Maestro CLI.

## Размеры памяти устройства и параметры запуска

Если нужны другие размеры разделов, до вызова `rdf.sh run` задайте объём внутренней памяти в `RDF_DISK_GB` и размер SD-карты в `RDF_SD_CARD_MB`. Через `RDF_EMULATOR_PARAMS` можно передать дополнительные разрешённые аргументы. Для них действуют [те же ограничения, что в интерфейсе](../api/README.md#память-устройства-sd-карта-и-аргументы-запуска).

## Что нужно

- Bash, `curl`, `jq`, GNU `timeout`, `adb` и установленный [Maestro CLI](https://docs.maestro.dev/maestro-cli/how-to-install-maestro-cli).
- Доступ к HTTPS фермы и её ADB-портам через доверенную сеть или VPN.
- Личный API-токен и публичный ADB-ключ в аккаунте фермы. Закрытая часть должна быть загружена локальным ADB-сервером до запуска.
- Для теста приложения подготовьте APK и сценарий Maestro, например `.maestro/smoke.yaml`. Если своего APK пока нет, подойдёт [сценарий с системными настройками](#проверить-ферму-без-своего-apk).

Скопируйте [rdf.sh](../../scripts/rdf.sh) в `ci/rdf.sh` репозитория приложения.

## Первый запуск

В одном терминале задайте адрес сервера, ID профиля и ID зарегистрированного ключа. Замените примеры своими значениями. При запросе введите токен. Для автоматического запуска передавайте `RDF_TOKEN` из хранилища секретов CI.

```sh
export RDF_URL='https://farm.example.com'
export RDF_PROFILE='android-30'
export RDF_ADB_KEY_ID='33333333-3333-4333-8333-333333333333'
read -rsp 'API-токен: ' RDF_TOKEN
printf '\n'
export RDF_TOKEN
```

Для теста своего приложения проверьте путь к APK и имя сценария, затем запустите их вместе. Если хотите сначала проверить подключение на встроенных настройках Android, перейдите к следующему разделу.

```sh
bash ci/rdf.sh run -- bash -c '
  set -euo pipefail
  env -u RDF_TOKEN adb -s "$ANDROID_SERIAL" install -r app/build/outputs/apk/debug/app-debug.apk
  env -u RDF_TOKEN maestro --device "$ANDROID_SERIAL" test .maestro/smoke.yaml
'
```

Вложенный `bash -c` подставит `ANDROID_SERIAL` после подключения устройства. Укажите `--device` перед `test`, как в [справочнике Maestro CLI](https://docs.maestro.dev/maestro-cli/maestro-cli-commands-and-options). Так Maestro выберет именно тот Android, который выделила ферма.

## Проверить ферму без своего APK

[Тестовый сценарий](../../examples/maestro/settings-smoke.yaml) открывает встроенные настройки, находит пункт «Сеть и Интернет» и сохраняет снимок `settings-home.png`. Он рассчитан на телефон или планшет с Android 11 и русским либо английским интерфейсом. Настройки и данные приложений сохранятся.

Скопируйте сценарий в `examples/maestro/settings-smoke.yaml` своего репозитория и выполните команду в терминале с переменными из предыдущего раздела.

```bash
bash ci/rdf.sh run -- bash -c 'env -u RDF_TOKEN maestro --device "$ANDROID_SERIAL" test examples/maestro/settings-smoke.yaml'
```

Если работаете из корня репозитория фермы, оба файла уже есть. Используйте этот вариант команды.

```bash
bash scripts/rdf.sh run -- bash -c 'env -u RDF_TOKEN maestro --device "$ANDROID_SERIAL" test examples/maestro/settings-smoke.yaml'
```

Maestro установит на устройство свои служебные компоненты. После теста проверьте, что появился снимок настроек и сессия освободилась.

## Сохранить JUnit и logcat

В CI удобно вынести установку приложения и запуск сценария в `ci/maestro-tests.sh`. Пример собирает последние 2000 строк Logcat даже при ошибке теста и возвращает исходный код завершения.

```bash
#!/usr/bin/env bash
set -euo pipefail
mkdir -p artifacts
collect_logs() {
  result=$?
  trap - EXIT
  bash ci/rdf.sh logs 2000 > artifacts/logcat.txt || true
  exit "$result"
}
trap collect_logs EXIT

env -u RDF_TOKEN adb -s "$ANDROID_SERIAL" install -r app/build/outputs/apk/debug/app-debug.apk
env -u RDF_TOKEN maestro --device "$ANDROID_SERIAL" test \
  --format JUNIT --output artifacts/maestro.xml .maestro/
```

Запустите этот файл через CLI фермы.

```sh
bash ci/rdf.sh run -- bash ci/maestro-tests.sh
```

Обёртка использует токен API для получения журнала. Перед запуском Maestro и ADB она убирает его из окружения этих команд.

Опубликуйте каталог `artifacts/` в CI с доступом только для участников проекта. Если очистка не подтверждена, сохраните файл состояния, путь к которому CLI сообщил перед запуском. Повторите [освобождение этой сессии](README.md#отмена-ошибки-и-повторное-освобождение).

## Параллельные тесты и ограничения

Начните с одного задания на выделенной машине. Для параллельной работы каждому заданию понадобятся собственная сессия, отдельный файл состояния и изолированное окружение ADB.

**Maestro 2.11.0 ищет устройства через локальный ADB-сервер на стандартном порту 5037.** Переменная `ANDROID_ADB_SERVER_PORT` не меняет порт поиска для `--device`. Поэтому ADB и Maestro должны видеть устройство через один сервер на 5037. Для изоляции заданий используйте отдельные runner-окружения. Это ограничение подтверждается [кодом `AndroidDeviceConnection.byId`](https://github.com/mobile-dev-inc/Maestro/blob/cli-2.11.0/maestro-client/src/main/java/maestro/android/AndroidDeviceConnection.kt) и отслеживается в [задаче Maestro №3461](https://github.com/mobile-dev-inc/Maestro/issues/3461).

Не выполняйте `adb kill-server` на общей машине. Это оборвёт подключения других заданий. Пока работает CLI, он продлевает аренду. Если процесс завершится аварийно, по истечении аренды сервер запросит остановку. При потере связи окончательная очистка произойдёт после возвращения агента.

## Если flow не запускается

| Симптом | Что проверить |
| --- | --- |
| Устройство не найдено | Сравните вывод `adb devices` с `ANDROID_SERIAL`. Проверьте, что обе команды видят сервер на порту 5037. |
| ADB показывает `unauthorized` | Проверьте, что `RDF_ADB_KEY_ID` указывает на открытый ключ из той же пары, что использует ваш сервер ADB. |
| Maestro не находит пункт настроек | Для другой версии Android, языка или TV подберите подходящий селектор в YAML. |
| Нет отчёта JUnit | Проверьте, дошло ли задание до запуска Maestro и переданы ли `--format JUNIT --output ...`. Сбой в очереди или при подключении может возникнуть раньше. |

## Перед обновлением Maestro

Версию Maestro CLI выбирают на машине запуска тестов. Для [2.14.0](https://github.com/mobile-dev-inc/Maestro/releases/tag/cli-2.14.0) мы проверили синтаксис примера без аренды устройства. Повторите эту команду на своей машине.

```bash
maestro check-syntax examples/maestro/settings-smoke.yaml
```

В [реализации поиска по ID для 2.14.0](https://github.com/mobile-dev-inc/Maestro/blob/cli-2.14.0/maestro-client/src/main/java/maestro/android/AndroidDeviceConnection.kt#L371-L379) также используется стандартный сервер ADB. После проверки YAML запустите один сценарий с настоящей арендой в своём CI. Проверьте отчёт и освобождение слота, как описано в [порядке обновления интеграций](compatibility.md).

## Проверенный сценарий

На Android 11 с Maestro 2.11.0 прошёл сценарий `settings-smoke.yaml`. CLI получил устройство через очередь и подключил ADB. Maestro открыл настройки, нашёл нужный пункт и сохранил снимок экрана. После теста CLI освободил устройство.

Совместимость выбранного образа, APK и сценариев приложения проверяется отдельно. Статус других интеграций находится в [общем руководстве](README.md).
