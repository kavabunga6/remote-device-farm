// A single route table keeps translated pages and the order of steps in sync.
const sections = [
  { ru: 'Начало работы', en: 'Get started', collapsed: false, pages: [
    { ru: 'Карта вики', en: 'Wiki home', route: '/' },
    { ru: 'Первая установка', en: 'Install your first farm', route: '/deployment/first-run' },
    { ru: 'Первый тест приложения', en: 'Test an app', route: '/guides/first-test' },
    { ru: 'Поиск неисправностей', en: 'Troubleshooting', route: '/troubleshooting' },
    { ru: 'Интерфейс в картинках', en: 'Interface tour', route: '/screenshots/' },
  ] },
  { ru: 'Сервер и узлы', en: 'Server and nodes', collapsed: true, pages: [
    { ru: 'Сервер, HTTPS и вход', en: 'Server, HTTPS and sign-in', route: '/deployment/server' },
    { ru: 'Linux-агент и GPU', en: 'Linux agent and GPU', route: '/deployment/agent' },
    { ru: 'Подключение Registry', en: 'Connect a registry', route: '/deployment/registry' },
    { ru: 'Узлы, профили и пользователи', en: 'Nodes, profiles and users', route: '/guides/administration' },
    { ru: 'Права и роли', en: 'Roles and permissions', route: '/guides/roles' },
    { ru: 'Слоты и туннели ADB', en: 'Slots and ADB tunnels', route: '/guides/node-scaling' },
  ] },
  { ru: 'Образы и сборки', en: 'Android images', collapsed: false, pages: [
    { ru: 'Выбор и сборка Android', en: 'Choose and build Android', route: '/guides/build-android' },
    { ru: 'Сторонний SDK · Image Kit', en: 'Use a vendor SDK with Image Kit', route: '/guides/image-kit' },
    { ru: 'Профили и откат версии', en: 'Profiles and rollback', route: '/guides/images' },
    { ru: 'Registry, кэш и очистка', en: 'Registry and node caches', route: '/guides/image-management' },
    { ru: 'Устройство Docker-образа', en: 'Inside the Docker image', route: '/emulator-images' },
  ] },
  { ru: 'Сессии и отладка', en: 'Sessions and debugging', collapsed: true, pages: [
    { ru: 'Экран, запись, файлы и ADB', en: 'Screen, recording, files and ADB', route: '/guides/sessions' },
    { ru: 'Интернет только через прокси', en: 'Proxy-only networking', route: '/guides/emulator-proxy' },
    { ru: 'Сохранённые сессии', en: 'Saved sessions', route: '/guides/virtual-phones' },
    { ru: 'Quick Boot и снимки', en: 'Quick Boot and snapshots', route: '/guides/boot-and-snapshots' },
    { ru: 'Установка наборов APK', en: 'Install APK sets', route: '/guides/apk-sets' },
    { ru: 'Трафик и WebView', en: 'Traffic and WebView', route: '/guides/device-debugging' },
    { ru: 'Виртуальная камера', en: 'Virtual camera', route: '/guides/virtual-camera' },
    { ru: 'Диагностика сессии', en: 'Session diagnostics', route: '/guides/session-diagnostics' },
  ] },
  { ru: 'Экран и видео', en: 'Display and video', collapsed: true, pages: [
    { ru: 'NVIDIA · NVDEC и NVENC', en: 'NVIDIA decoding and encoding', route: '/guides/nvenc' },
    { ru: 'Сравнение трансляций', en: 'Compare streaming modes', route: '/guides/transport-comparison' },
    { ru: 'Захват экрана эмулятора', en: 'Native emulator video', route: '/guides/native-emulator-stream' },
    { ru: 'Транспорт устройств', en: 'Device connections', route: '/device-transports' },
  ] },
  { ru: 'Обслуживание', en: 'Operations', collapsed: true, pages: [
    { ru: 'Обновление и восстановление', en: 'Upgrade and recover', route: '/deployment/maintenance' },
    { ru: 'Удаление и освобождение места', en: 'Remove data or uninstall', route: '/deployment/removal' },
    { ru: 'Резервная копия диска Android', en: 'Back up an Android disk', route: '/deployment/android-disk' },
    { ru: 'Проверка первой установки', en: 'Pilot acceptance test', route: '/validation/android-pilot' },
    { ru: 'Нагрузочные испытания', en: 'Measure node capacity', route: '/validation/android-capacity' },
    { ru: 'Проверка сохранения данных', en: 'Verify persistent storage', route: '/validation/android-persistence' },
    { ru: 'Что проверено', en: 'Verification status', route: '/verification' },
  ] },
  { ru: 'API и автотесты', en: 'API and automation', collapsed: true, pages: [
    { ru: 'API и команды CLI', en: 'API and CLI', route: '/api/' },
    { ru: 'Выбор интеграции', en: 'Choose an integration', route: '/ci/' },
    { ru: 'Версии и обновление', en: 'Versions and upgrades', route: '/ci/compatibility' },
    { ru: 'Maestro', en: 'Maestro', route: '/ci/maestro' },
    { ru: 'Gradle', en: 'Gradle', route: '/ci/gradle' },
    { ru: 'Appium у разработчика', en: 'Appium on the test runner', route: '/ci/appium' },
    { ru: 'Appium на агенте', en: 'Appium on the agent', route: '/ci/managed-appium' },
    { ru: 'MCP для ИИ-ассистентов', en: 'MCP for AI assistants', route: '/ci/mcp' },
  ] },
  { ru: 'Системы CI', en: 'CI systems', collapsed: true, pages: [
    { ru: 'Требования и восстановление', en: 'Requirements and recovery', route: '/ci/native-packages' },
    { ru: 'Jenkins', en: 'Jenkins', route: '/ci/jenkins' },
    { ru: 'Jenkins Shared Library', en: 'Jenkins Shared Library', route: '/ci/jenkins-library' },
    { ru: 'TeamCity', en: 'TeamCity', route: '/ci/teamcity' },
    { ru: 'GitHub Actions', en: 'GitHub Actions', route: '/ci/github-actions' },
    { ru: 'GitLab CI', en: 'GitLab CI', route: '/ci/gitlab-ci' },
    { ru: 'GitLab CI Component', en: 'GitLab CI component', route: '/ci/gitlab-component' },
    { ru: 'Azure Pipelines', en: 'Azure Pipelines', route: '/ci/azure-pipelines' },
    { ru: 'CircleCI', en: 'CircleCI', route: '/ci/circleci' },
    { ru: 'Bitbucket Pipelines', en: 'Bitbucket Pipelines', route: '/ci/bitbucket-pipelines' },
  ] },
  { ru: 'Физические устройства', en: 'Physical devices', collapsed: true, pages: [
    { ru: 'Подключение USB', en: 'Connect a USB device', route: '/device-providers' },
    { ru: 'Очистка устройств', en: 'Reset a physical device', route: '/usb-reset-script' },
    { ru: 'Границы безопасности', en: 'Security boundaries', route: '/security-audit-devices' },
  ] },
  { ru: 'Разработка', en: 'Development', collapsed: true, pages: [
    { ru: 'Локальная разработка', en: 'Local development', route: '/development' },
    { ru: 'Сервер и протокол', en: 'Server protocol', route: '/reference/server' },
    { ru: 'Переводы интерфейса', en: 'Translate the interface', route: '/guides/localization' },
    { ru: 'Поиск секретов', en: 'Secret scanning', route: '/security/secret-scan' },
    { ru: 'Чек-лист релиза', en: 'Release checklist', route: '/release-checklist' },
    { ru: 'Сборка и публикация вики', en: 'Build and publish this wiki', route: '/site' },
  ] },
];

function navigation(language, prefix) {
  return sections.map(section => ({
    text: section[language],
    collapsed: section.collapsed,
    items: section.pages.map(page => ({ text: page[language], link: prefix + page.route })),
  }));
}

export const sidebar = navigation('ru', '');
export const englishSidebar = navigation('en', '/en');
