# Версии интеграций и порядок обновления

Начните с [выбора интеграции](README.md). Для обновления уже работающей схемы определите, где установлен каждый инструмент. Например, обновление сервера фермы само по себе не меняет версию Maestro на машине CI.

## 1. Что обновляется вместе с кодом фермы

| Компонент | Версия или источник | Что делать после обновления кода |
| --- | --- | --- |
| [Maestro](maestro.md) | CLI устанавливает команда тестов. Для проверки синтаксиса используется [2.14.0](https://github.com/mobile-dev-inc/Maestro/releases/tag/cli-2.14.0) | Закрепите версию CLI в runner, проверьте YAML, затем тест с ADB |
| [Gradle](gradle.md) и [Jenkins Shared Library](jenkins-library.md) | [Wrapper 8.14.9](https://services.gradle.org/versions/all), JDK от 17, JUnit 4.13.2 для тестов плагина | Пересоберите плагин. Gradle и Android Gradle Plugin тестируемого приложения управляются отдельно |
| [TeamCity](teamcity.md) | Компиляция с TeamCity API 2024.12 | Соберите ZIP и проверьте на целевом контроллере с агентом. Изменение базовой версии API может повлиять на старые серверы |
| [Локальный Appium](appium.md) | Appium 3.9.1, UiAutomator2 8.7.0 из закреплённой ревизии, TypeScript 5.9.3 | Установите зависимости по lock-файлу, соберите драйвер и проверьте загрузку |
| [Appium на агенте](managed-appium.md) | Общий `examples/appium/package-lock.json` | Пересоберите вариант агента с Appium, проверьте native и WebView на отдельном устройстве |
| [MCP](mcp.md) | `@modelcontextprotocol/sdk` 1.32.3, Zod 4.6.7 | Установите зависимости и проверьте stdio. Перезапустите процесс MCP на клиенте |
| [Azure Pipelines](azure-pipelines.md) | `tfx-cli` 0.24.2 для сборки расширения | Соберите VSIX, проверьте установку и завершающее действие |
| [GitHub Actions](github-actions.md), [GitLab CI](gitlab-ci.md), [GitLab Component](gitlab-component.md), [CircleCI](circleci.md), [Bitbucket](bitbucket-pipelines.md), [Jenkins](jenkins.md) | Общие скрипты, шаблоны и адаптеры. Для проверки YAML в репозитории используется `yaml` 2.9.1 | Закрепите ревизию, проверьте встроенные ресурсы, возврат кода ошибки и освобождение устройства |

### Почему сохраняется линейка Appium 3

[Переход на Appium 4](https://appium.io/docs/en/latest/guides/migrating-3-to-4/) меняет требования к среде. Например, у [UiAutomator2 10.13.0](https://registry.npmjs.org/appium-uiautomator2-driver/10.13.0) в `peerDependencies` требуется Appium 4. Обновляйте сервер, драйвер и тесты совместимости вместе после отдельной проверки. Локальный пример и управляемый агент читают один lock-файл.

## 2. Проверить зависимости без аренды Android

Запускайте команды из корня проекта в отдельной рабочей копии. Нужны Node.js 24, npm, JDK 17, Bash, curl, jq и GNU timeout. Для холодной установки потребуется доступ к реестрам пакетов и репозиториям Gradle. Для Maestro предварительно установите CLI на машине тестов.

```bash
npm ci --prefix integrations --ignore-scripts
npm ci --prefix integrations/mcp --ignore-scripts
npm ci --prefix integrations/azure-pipelines --ignore-scripts
npm ci --prefix examples/appium --include=dev --ignore-scripts
npm run build:driver --prefix examples/appium
npm run test:dependencies --prefix examples/appium
npm test --prefix integrations/mcp
node scripts/check-integrations.mjs
node scripts/sync-mcp-resources.mjs --check
maestro check-syntax examples/maestro/settings-smoke.yaml
```

```bash
integrations/gradle/gradlew -p integrations/gradle check publishAllPublicationsToLocalBuildRepository
integrations/gradle/gradlew -p integrations/teamcity check assemble
```

Эти проверки выявляют ошибки формата сценария, зависимостей, упаковки и поведения на тестовых ответах. Для Appium `test:dependencies` запускает локальный сервер, проверяет драйвер и ответ `/status`. Команда `npm test` внутри `examples/appium` предназначена для отдельного теста с устройством.

Для аудита зависимостей используйте утверждённый организацией реестр. Команда передаёт ему сведения о зависимостях.

```bash
for dir in integrations integrations/mcp integrations/azure-pipelines examples/appium; do
  npm audit --prefix "$dir" --audit-level=moderate || exit 1
done
```

## 3. Подтвердить обновление в CI

1. Сохраните прежнюю ревизию, lock-файлы, собранный плагин и конфигурацию runner. Подготовьте изолированный тестовый проект с минимальными правами.
2. Запустите один сценарий с новой версией. Убедитесь, что заявка получила нужный профиль, а `ANDROID_SERIAL` указывает на выданное устройство. Для Maestro проверьте [доступ к ADB на машине тестов](maestro.md).
3. Проверьте запуск приложения, действие, результат, вложения и JUnit. Для Appium проверьте создание и удаление W3C-сессии. Если тест использует WebView, отдельно проверьте переключение контекста.
4. Выполните ещё два прогона, один с намеренной ошибкой теста и один с отменой задания. Проверьте статус CI, освобождение слота, закрытие ADB и отсутствие токенов в логах.
5. Если проверка не прошла, верните предыдущий пакет вместе с его зависимостями. При потере связи проверьте [восстановление после прерывания](native-packages.md), прежде чем повторно выдавать устройство.

[Фактические результаты проверок](../verification.md) · [Команды CLI и API](../api/README.md)
