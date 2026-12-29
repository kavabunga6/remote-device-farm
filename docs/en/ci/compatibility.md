# Integration versions and upgrades

[Choose an integration](README.md) before you decide what to upgrade. First identify where each tool runs. For example, upgrading the farm server leaves the Maestro CLI on your CI worker unchanged.

## 1. Identify what the repository supplies

| Component | Version or source | What to do after pulling an update |
| --- | --- | --- |
| [Maestro](maestro.md) | Your team installs the CLI. The example passed a syntax check on [2.14.0](https://github.com/mobile-dev-inc/Maestro/releases/tag/cli-2.14.0) | Pin the CLI on the runner. Check the YAML first, then run it with ADB |
| [Gradle](gradle.md) and [Jenkins Shared Library](jenkins-library.md) | [Wrapper 8.14.9](https://services.gradle.org/versions/all), JDK 17 or newer, JUnit 4.13.2 for plugin tests | Rebuild the plugin. Manage your application's Gradle and Android Gradle Plugin versions separately |
| [TeamCity](teamcity.md) | Compiles against the TeamCity 2024.12 API | Build the ZIP and test on the target server and agent. Raising the minimum API could exclude older servers |
| [Client-side Appium](appium.md) | Appium 3.9.1, UiAutomator2 8.7.0 from a pinned revision, TypeScript 5.9.3 | Install from the lockfile, build the driver and check that it loads |
| [Agent-side Appium](managed-appium.md) | Shares `examples/appium/package-lock.json` | Rebuild the optional agent image and verify native and WebView commands on a dedicated device |
| [MCP](mcp.md) | `@modelcontextprotocol/sdk` 1.32.3, Zod 4.6.7 | Install dependencies and check stdio, then restart the MCP process on the client |
| [Azure Pipelines](azure-pipelines.md) | `tfx-cli` 0.24.2 builds the extension | Package the VSIX, then check installation and finalization |
| [GitHub Actions](github-actions.md), [GitLab CI](gitlab-ci.md), [GitLab Component](gitlab-component.md), [CircleCI](circleci.md), [Bitbucket](bitbucket-pipelines.md), [Jenkins](jenkins.md) | Shared scripts, templates and adapters. Repository checks use `yaml` 2.9.1 | Pin the revision and verify bundled files, failure codes and device release |

### Why the examples use Appium 3

[Appium 4 changes the runtime requirements](https://appium.io/docs/en/latest/guides/migrating-3-to-4/). For example, [UiAutomator2 10.13.0](https://registry.npmjs.org/appium-uiautomator2-driver/10.13.0) declares Appium 4 in `peerDependencies`. Plan a separate migration and test the server and driver together. A change to the shared lockfile affects both the local example and the agent.

## 2. Check the packages without allocating a device

Run the following commands at the root of a clean checkout. Use Node.js 24, npm, JDK 17, Bash, curl, jq and GNU timeout. An uncached install needs access to package registries and Gradle repositories. Install Maestro CLI separately on the test machine.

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

These checks exercise syntax, dependency loading, packaging and behavior with test responses. Appium's `test:dependencies` starts a local server, loads the driver and checks `/status`. Reserve `npm test` in `examples/appium` for a separate run with a device.

Use a package registry approved by your organization for the dependency audit. The command sends dependency information to that registry.

```bash
for dir in integrations integrations/mcp integrations/azure-pipelines examples/appium; do
  npm audit --prefix "$dir" --audit-level=moderate || exit 1
done
```

## 3. Verify the upgrade in CI

1. Keep the previous revision, lockfiles, packaged plugin and runner configuration. Prepare an isolated test project with the minimum permissions.
2. Run one scenario with the new version. Check that the request obtained the correct profile and `ANDROID_SERIAL` points to the assigned device. For Maestro, verify [ADB access on the worker](maestro.md).
3. Confirm that the app opens, the test action takes effect and the results include attachments and JUnit reports. With Appium, check W3C session creation and deletion. For WebView, verify context switching separately.
4. Force a test failure in one run and cancel another run. Check the CI result, slot release and ADB shutdown. Make sure the logs contain no tokens.
5. If verification fails, restore the previous package and its dependencies. If the connection dropped, [recover the interrupted request](native-packages.md) before allocating another device.

[Verification results](../verification.md) · [CLI and API](../api/README.md)
