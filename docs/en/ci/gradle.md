# Gradle plugin

[CI integrations](README.md) · [Plugin source](../../../integrations/gradle/)

The `io.github.kavabunga6.device-farm` plugin adds a `deviceFarmTest` task. It prepares the APKs, queues a device, connects ADB and runs your test command. It then collects Logcat and a screenshot before releasing the session. The JAR includes the CLI. Use JDK 17 or later, Gradle 8.14.5 or later and Linux with Bash, curl, jq, GNU timeout, tee and ADB.

## Use the plugin from source

Pin a checkout of this repository to a specific commit. In the Android project's `settings.gradle`, point Gradle to the plugin directory.

```groovy
pluginManagement {
    includeBuild('../remote-device-farm/integrations/gradle')
}
```

Apply the plugin in the root `build.gradle`.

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

For Kotlin DSL, configure the same properties in the following files.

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

Provision the private ADB key, expose the API token through the CI secret store and run the task.

```bash
./gradlew deviceFarmTest --no-daemon
```

The plugin reads `RDF_TOKEN` at execution time and removes it from the test process environment. Keep the token out of the Gradle DSL, command arguments and build properties. To use a different secret variable, set `tokenEnvironmentVariable = 'ANDROID_TEST_API_TOKEN'`.

## Configure the task

| Property | Meaning or default |
| --- | --- |
| `url`, `profile`, `adbKeyId` | Required service URL, profile and public key ID |
| `prepareTasks` | Build tasks to run before allocation. Defaults to `:app:assembleDebug` and `:app:assembleDebugAndroidTest` |
| `testCommand` | Argument list, defaulting to `./gradlew :app:connectedDebugAndroidTest --no-daemon` |
| `tokenEnvironmentVariable` | `RDF_TOKEN` |
| `bashExecutable` | `bash` |
| `artifactsDirectory` | `build/device-farm` with a separate subdirectory for each run |
| `startTimeoutSeconds`, `testTimeoutSeconds` | `900` and `1200` respectively |

Apply the plugin to the root project. Tests run from that directory. Substitute your module and build variant for `app` and `Debug`. For Maestro or Appium, supply your own preparation tasks and test command. The command receives `ANDROID_SERIAL`, `RDF_SESSION` and `RDF_ARTIFACT_DIR`.

A directly nested `gradlew` or `gradle` command gets its own `--project-cache-dir` so that it does not wait on a lock held by the outer build. If you invoke Gradle from a shell script, configure a separate project cache in that script. Avoid calling `deviceFarmTest` from the test command itself.

The plugin reads `RDF_DISK_GB`, `RDF_SD_CARD_MB` and `RDF_EMULATOR_PARAMS` from the environment using the [shared CLI rules](../api/README.md#storage-sd-card-and-emulator-arguments).

## Collect results and recover a failed release

The run directory contains `test.log`, `logcat.txt`, `screenshot.png` and collection diagnostics. Configure CI to publish the JUnit and HTML reports produced by your test tool. The device remains free while Gradle prepares the APKs. Each invocation runs the tests again without reusing test results from the Gradle build cache.

A failed test or unconfirmed cleanup fails the task. If `session.json` remains, keep the run directory and retry release with the extracted `tools/rdf.sh` as the original account. See [recovery](../api/README.md#recover-an-interrupted-request-or-release). The server lease deadline still applies if the process disappears.

## Build and install the package

From `integrations/gradle` run the following command.

```bash
./gradlew check publishAllPublicationsToLocalBuildRepository
```

Look for the JAR, sources, POM and plugin marker in `build/repository/`. You can host this Maven repository internally. Add it under `pluginManagement.repositories` and use the plugin ID with version `0.1.0`. The package has yet to be published to the Gradle Plugin Portal.

## Verification

The plugin's own Gradle Wrapper uses 8.14.9 and checks the distribution SHA-256. You can keep your application's wrapper. See [upgrade checks](compatibility.md).

The latest check used Gradle 8.14.9 with JDK 17. Previous checks covered 8.14.5 and 9.3.1. Gradle TestKit tests Maven installation, the Groovy and Kotlin DSLs, plugin application, the bundled CLI, test and cleanup failures, token isolation, separate directories and repeated runs with the configuration cache. This project also runs the Jenkins Groovy tests. Android instrumentation with a real AGP and SDK, a live device and publication to an external Maven repository or the Plugin Portal remain **untested**.
