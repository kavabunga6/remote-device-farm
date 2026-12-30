# Remote Device Farm · Android Image Kit v1

[English instructions](README.en.md)

Комплект добавляет в итоговый образ запуск Android под управлением фермы, проверку ADB, сохранение диска, снимки и поддержку ускорения. Он берёт из доверенного образа поставщика SDK и одну систему Android. Собственная точка входа поставщика, его процессы и домашний каталог в результат не входят.

## 1. Подготовить сборку

Используйте Linux, Docker с BuildKit и Dockerfile frontend версии 1.11 или новее. В репозитории выполните `node scripts/package-image-kit.mjs` из корня на Node.js 24. Файлы появятся в `build/image-kit/`. Если скачали архив и файл суммы из вики, исходники репозитория не нужны.

В каталоге с обоими файлами проверьте контрольную сумму, распакуйте в новый каталог и соберите комплект. Потребуется доступ к базовому образу Ubuntu и репозиторию пакетов. SDK Google не загружается.

```bash
sha256sum --strict -c rdf-image-kit-v1.tar.gz.sha256 &&
  (umask 077 && mkdir -m 700 rdf-image-kit) &&
  tar -xzf rdf-image-kit-v1.tar.gz -C rdf-image-kit &&
  cd rdf-image-kit &&
  docker build --target image-kit -t rdf-image-kit:v1 .
```

## 2. Подключить свой SDK

В `Dockerfile.android` замените `vendor-android:local` на доверенную ссылку с digest. Сохраните имя стадии `rdf-sdk`. Для общего реестра закрепите по digest и сам комплект. Проверяйте происхождение исходного образа и его ONBUILD до сборки. Используйте сборщик с доступом к обоим образам.

```dockerfile
FROM vendor-android:local AS rdf-sdk
FROM rdf-image-kit:v1
```

По умолчанию ожидаются `/opt/android/emulator/emulator`, `/opt/android/platform-tools/adb` и каталог `/opt/android/system-images/android-36.1/google_apis/x86_64/` с диском системы и `ramdisk.img`. При другом пути SDK задайте `--build-arg RDF_SDK_ROOT=/android/sdk`. Укажите точное имя установленного пакета. Для нестандартной сборки с зависимостями от оболочки поставщика нужен отдельный адаптер. Часть систем Android 12 (API 31) требует исходной платформенной политики SELinux при подготовке ramdisk. Для таких систем используйте [специализированный адаптер](https://github.com/kavabunga6/remote-device-farm/tree/main/deploy/hqarroum-emulator) для поддерживаемых им сборок.

```bash
docker build -f Dockerfile.android \
  --build-arg 'SYSTEM_IMAGE=system-images;android-36.1;google_apis;x86_64' \
  -t android-rdf:local . &&
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges android-rdf:local --check-image
```

Команда проверки читает структуру образа без загрузки Android. Результат — `image layout is valid`. Для публикации используйте итоговый образ `android-rdf:local`. Сам комплект не содержит устройства.

## 3. Проверить и включить

На изолированном узле Linux/KVM проверьте каждый новый digest. ADB эмулятора должен принять доверенный ключ фермы и отклонить независимый, а завершение сессии должно вернуть слот. Оставьте ADB и gRPC внутри сети фермы. До этой проверки держите профиль выключенным.

В профиле с образом из внешнего реестра доступны временные сессии. Для сохранения диска нужен включённый встроенный реестр с образом `<адрес>/rdf-emulator@sha256:…`, совместимый агент и пустые переменные контейнера в профиле. У встроенного реестра право публикации получает сборщик. Токен пользователя фермы для `docker push` не подходит.

Ускорение графики выбирается на узле. Для VP9 нужен узел NVIDIA с Android Emulator 37.2.12 или 37.3.10. Проверьте установленную версию в `emulator/source.properties`. Временный профиль с `VP9_PLAYBACK=nvdec-gles` включает NVDEC и OpenGL ES при холодном старте. При этом Vulkan отключён. Кодирование экрана через NVENC включается в агенте отдельно. По умолчанию используется scrcpy.

[Инструкция по образам](https://github.com/kavabunga6/remote-device-farm/blob/main/docs/guides/image-kit.md) · [Настройка NVIDIA](https://github.com/kavabunga6/remote-device-farm/blob/main/docs/guides/nvenc.md)
