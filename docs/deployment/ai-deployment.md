# Развёртывание фермы для ИИ-агента

Используй этот порядок, когда оператор поручил установить или обновить Remote Device Farm. Команды запускай на целевом хосте и в каталоге нужной ревизии. Сначала определи адрес фермы, сервер и узлы в рамках задачи, тип каждого агента и состояние установки. Для действующего узла сохрани его ID, учётную запись, каталог состояния и параметры Compose.

Запускай команды из консоли. Храни TLS-ключи, пароли, токены узлов и cookie администратора в закрытых файлах или менеджере секретов. Публикуй только очищенные журналы и выбранные поля ответов API. Не включай трассировку оболочки в командах, которые читают секреты.

## Сервер на Linux

1. Проверь ревизию репозитория, `docker version` и `docker compose version`. Для новой установки подготовь `.env`, сертификат с цепочкой и настройки порта по [руководству сервера](server.md). Для действующей установки используй её `.env`, параметры Compose, доверенный сертификат и постоянные тома. Перед обновлением с миграциями подготовь [резервную копию](server.md#резервные-копии-и-перенос).
2. Проверь конфигурацию командой `docker compose config --quiet`. Запусти новую установку через `docker compose up -d --build`. Для обновления сервера и интерфейса используй `docker compose up -d --build server web`. Передавай те же `--env-file`, `-f` и `-p`, которые использует установка.
3. Проверь Compose и готовность приложения. Задай `RDF_FARM_URL` равным HTTPS-адресу фермы без завершающего слеша. Для частной CA передай curl доверенный PEM через `CURL_CA_BUNDLE`.

```sh
docker compose ps
docker compose exec -T server node -e 'fetch("http://127.0.0.1:8080/health").then(async r => { if (!r.ok || !(await r.json()).ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })'
curl --fail --silent --show-error -o /dev/null "${RDF_FARM_URL:?}/api/config"
```

При сбое проверь `docker compose logs --tail=100 server web postgres`. Исправь причину и повтори проверки. Для очистки томов, восстановления поверх действующих данных и ротации ключей используй отдельное поручение оператора.

## Регистрация узлов

Для нового агента используй отдельный токен узла. Через авторизованный API администратора вызови `POST /api/admin/agents` с телом `{}`, сохрани `token` из ответа в закрытом файле, а `agent.hostId` — в отчёте установки. Для запросов с cookie передавай `Origin` с HTTPS-адресом фермы. Если передать уже существующий `hostId`, сервер заменит токен этого узла, поэтому при повторном запуске установки используй ранее выданные данные. Токен узла и токен пользователя имеют разные назначения. [Контракт API](../api/openapi.yaml)

Пример для Bash, curl и jq. Укажи закрытый cookie-файл действующей сессии администратора в формате curl и абсолютный путь нового файла токена. Команда печатает только ID узла.

```bash
(
  set -euo pipefail
  umask 077
  set -o noclobber
  command -v jq >/dev/null
  test -r "${RDF_ADMIN_COOKIE_FILE:?}"
  test ! -e "${RDF_NODE_TOKEN_FILE:?}"
  enrollment=$(curl --fail --silent --show-error \
    --cookie "$RDF_ADMIN_COOKIE_FILE" --header "Origin: ${RDF_FARM_URL:?}" \
    --header 'Content-Type: application/json' --data '{}' "$RDF_FARM_URL/api/admin/agents")
  printf '%s\n' "$enrollment" | jq -er '.token' > "$RDF_NODE_TOKEN_FILE"
  printf '%s\n' "$enrollment" | jq -er '.agent.hostId'
)
```

### Android на Linux

Проверь доступ к Docker и `/dev/kvm`. Установи [сетевую политику узла](../../deploy/firewall/README.md) до аренды. Подготовь закрытый `.env.agent` по [руководству агента](agent.md) с адресом фермы, токеном и подходящим режимом GPU. Используй идентификатор проекта действующей установки. В примере для новой выделенной установки это `rdf-agent`.

```sh
docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml config --quiet
docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml up --build -d
docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml ps -a
```

Проверь, что `agent` и `agent-control` работают, а разовый `agent-keys` завершился с кодом 0. Перед заменой агента с работающими устройствами приостанови выдачу новых аренд на узле и дождись завершения текущих.

### iOS Simulator на Mac

Запускай [установщик macOS](ios-simulator.md#подготовка-mac) из сеанса служебной учётной записи, которой принадлежит закрытый файл токена. Задай его абсолютный путь в `RDF_NODE_TOKEN_FILE`. Если Xcode ещё нет, добавь `--xcode-xip` с путём к подписанному архиву Apple. `NONINTERACTIVE=1` подходит для установки через MDM с подготовленными правами. Для частной CA укажи `NODE_EXTRA_CA_CERTS` с путём к PEM перед установкой.

```sh
bash agent/scripts/install-ios-agent-macos.sh \
  --server "${RDF_FARM_URL:?}" --token-file "${RDF_NODE_TOKEN_FILE:?}"
launchctl print "gui/$(id -u)/org.remote-device-farm.ios-agent" >/dev/null
DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}" xcrun simctl list runtimes
```

Обычная установка оставляет скачивание рантаймов агенту при первом запросе. Проверь регистрацию, версии зависимостей, каталог рантаймов и место на диске. При обновлении приостанови узел, дождись окончания аренд и выгрузи его `LaunchAgent` командой `launchctl bootout "gui/$(id -u)/org.remote-device-farm.ios-agent"` перед запуском установщика. Сохрани каталог состояния, токен и установленные рантаймы. Если консоль возвращает ошибку доступа к CoreSimulator или домену `gui`, проверь наличие обычного сеанса macOS у служебной учётной записи. Для диагностики используй журнал `$HOME/.rdf-ios/agent.log` или соответствующий файл под `RDF_IOS_DIR`. [Резерв места и очистка образов](ios-simulator.md#рантаймы-и-свободное-место)

### Браузерный агент на Linux

Используй отдельный токен, постоянный каталог состояния и сервисную учётную запись. Подготовь одобренные образы, песочницу, сеть и закрытый `.env.browser` по [руководству браузерного агента](browser-agent.md). Под этой учётной записью выполни `npm ci --prefix agent`, затем запусти `node --env-file=.env.browser agent/src/browser-agent.mjs` через штатный менеджер сервисов или в консоли для приёмки.

## Приёмка после установки или обновления

1. После проверки сервера дождись, пока `GET /api/hosts` с учётными данными администратора покажет ожидаемый ID узла, свежий `lastSeenAt`, `status: online` и `status: ready` у нужного провайдера. Для iOS проверь `metrics.iosDependencies`, `metrics.iosStorage`, `metrics.iosRuntimes` и `iosDiskReserveGiB`.
2. Создай одну аренду через [API запросов ресурсов](../guides/resource-requests.md) и дождись готовности. На Android проверь загрузку, установку и запуск тестовой сборки, экран и ввод. На iOS проверь установку и запуск сборки для Simulator, Safari, видео и касание. Для браузерного агента проверь открытие тестовой страницы, заголовок и снимок через WebDriver.
3. Освободи аренду через API и дождись освобождения ресурса. Для управляемого iOS проверь, что временный UDID исчез из `xcrun simctl list devices`, а рантайм остался в `xcrun simctl list runtimes`. Если нужно подтвердить скачивание по запросу, выбери совместимую версию со статусом `downloadable` на выделенном проверочном Mac.
4. Сообщи оператору ревизию, ID узла, результаты тестов и результаты запуска на настоящем устройстве. Для непроверенных шагов укажи конкретный блокер.

Для изменений iOS запусти быстрые регрессии из корня репозитория после `npm ci` в компонентах. Полные проверки и необходимые инструменты перечислены в [CI](../../.github/workflows/ci.yml).

```sh
(cd server && node --import tsx --test test/ios-node.test.ts test/ios-safari.test.ts)
(cd agent && node --experimental-test-module-mocks --test src/ios-*.test.mjs src/providers/ios-simulator.test.mjs)
```
