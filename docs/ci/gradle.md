# Gradle-плагин

[Все интеграции](README.md) · [Исходники плагина](../../integrations/gradle/)

Плагин `io.github.kavabunga6.device-farm` добавляет задачу `deviceFarmTest` в корневой проект. Сначала она собирает APK, поэтому устройство не простаивает в ожидании сборки. Затем задача получает устройство через очередь, подключает ADB и запускает тесты. В конце она сохраняет Logcat и снимок экрана и освобождает сессию.

Для запуска нужны JDK 17 или новее, Gradle от 8.14.5 и Linux с Bash, curl, jq, GNU timeout, tee и ADB. Командная утилита фермы уже включена в JAR.

## Подключить из исходников

Закрепите репозиторий фермы на выбранном коммите. Добавьте путь к плагину в `settings.gradle` Android-проекта. В примере оба репозитория расположены рядом.

```groovy
pluginManagement {
    includeBuild('../remote-device-farm/integrations/gradle')
}
```

В корневом `build.gradle` укажите адрес фермы, ID профиля и ID открытого ключа ADB. Замените `app` и `Debug` на свой модуль и вариант сборки.

```groovy
plugins {
    id 'io.github.kavabunga6.device-farm'
}

deviceFarm {
    url = 'https://farm.example.com'
    profile = 'android-30'
    adbKeyId = '33333333-3333-4333-8333-333333333333'
    prepareTasks = [':app:assembleDebug', ':app:assembleDebugAndroidTest']
    testCommand = ['./gradlew', ':app:connectedDebugAndroidTest', '--no-daemon']
}
```

Если используете Kotlin DSL, внесите те же настройки в `settings.gradle.kts` и `build.gradle.kts`.

```kotlin
// settings.gradle.kts
pluginManagement {
    includeBuild("../remote-device-farm/integrations/gradle")
}
```

```kotlin
// build.gradle.kts
plugins { id("io.github.kavabunga6.device-farm") }
deviceFarm {
    url.set("https://farm.example.com")
    profile.set("android-30")
    adbKeyId.set("33333333-3333-4333-8333-333333333333")
    prepareTasks.set(listOf(":app:assembleDebug", ":app:assembleDebugAndroidTest"))
    testCommand.set(listOf("./gradlew", ":app:connectedDebugAndroidTest", "--no-daemon"))
}
```

Настройте закрытый ключ ADB на машине тестов. Передайте `RDF_TOKEN` через хранилище секретов CI и вызовите задачу из корня приложения.

```bash
./gradlew deviceFarmTest --no-daemon
```

Плагин читает токен во время выполнения и удаляет его из окружения тестовой команды. Не записывайте значение в файлы Gradle, свойства сборки и аргументы команд. Если секрет уже называется иначе, укажите имя переменной, например `tokenEnvironmentVariable = 'ANDROID_TEST_API_TOKEN'`.

## Настройки

| Свойство | Назначение и начальное значение |
| --- | --- |
| `url`, `profile`, `adbKeyId` | Задайте адрес сервиса, ID профиля и ID открытого ключа. Все три значения обязательны. |
| `prepareTasks` | До аренды выполняются `:app:assembleDebug` и `:app:assembleDebugAndroidTest`. |
| `testCommand` | Передайте команду как список аргументов. По умолчанию запускается `./gradlew :app:connectedDebugAndroidTest --no-daemon`. |
| `tokenEnvironmentVariable` | Плагин ищет токен в `RDF_TOKEN`. |
| `bashExecutable` | По умолчанию запускается `bash` из системного пути. |
| `artifactsDirectory` | Каждый запуск получает подкаталог в `build/device-farm`. |
| `startTimeoutSeconds`, `testTimeoutSeconds` | По умолчанию отводится 900 секунд на запуск и 1200 секунд на тесты. |

Тестовая команда выполняется из корневого каталога проекта и получает `ANDROID_SERIAL`, `RDF_SESSION` и `RDF_ARTIFACT_DIR`. Чтобы использовать Maestro или Appium, задайте нужные задачи подготовки и собственную команду тестов.

При прямом вложенном вызове `gradlew` или `gradle` плагин передаёт отдельный `--project-cache-dir`. Так дочерняя сборка не ждёт, пока внешняя освободит кэш. Для настройки дисков и параметров эмулятора используйте `RDF_DISK_GB`, `RDF_SD_CARD_MB` и `RDF_EMULATOR_PARAMS` по [правилам CLI](../api/README.md#память-устройства-sd-карта-и-аргументы-запуска).

## Артефакты и ошибки

После запуска найдите в каталоге прогона `test.log`, `logcat.txt`, `screenshot.png` и сообщения об ошибках сбора. Отчёты JUnit и HTML создаёт выбранный тестовый инструмент. Настройте их публикацию в CI отдельно. Каждый запуск выполняет тесты заново, без повторного использования результатов из кэша Gradle.

Если тест завершился с ошибкой или ферма не подтвердила очистку, задача вернёт ошибку. Если остался `session.json`, сохраните каталог запуска. От имени того же аккаунта [повторите освобождение](../api/README.md#если-запрос-или-освобождение-прервались) через извлечённый `tools/rdf.sh`. При аварийном завершении процесса сервер запросит остановку после истечения аренды.

## Собрать и установить пакет

Выполните команду в каталоге `integrations/gradle`.

```bash
./gradlew check publishAllPublicationsToLocalBuildRepository
```

В `build/repository/` появятся JAR, исходники, POM и маркер плагина. Опубликуйте этот Maven-репозиторий во внутреннем хранилище компании, подключите его через `pluginManagement.repositories` и укажите ID плагина с версией `0.1.0`. В Gradle Plugin Portal пакет пока не опубликован.

## Проверки

В репозитории используется Gradle Wrapper 8.14.9 с проверкой SHA-256 дистрибутива. Обновлять Gradle в самом приложении для этого не нужно. Текущую версию проверили с JDK 17. Ранее проверки проходили с Gradle 8.14.5 и 9.3.1.

Gradle TestKit устанавливает собранный Maven-пакет, проверяет Groovy и Kotlin DSL, применение плагина, запуск через CLI и обработку сбоев теста и очистки. Отдельно проверяются изоляция токена, каталоги прогонов и повторный запуск с кэшем конфигурации. Из этого же проекта запускаются тесты Groovy для Jenkins.

Перед внедрением [проверьте обновление](compatibility.md) на своей версии Android Gradle Plugin и SDK. Инструментальные тесты на настоящем устройстве и публикация во внешний Maven или Gradle Plugin Portal ещё не проверялись.
