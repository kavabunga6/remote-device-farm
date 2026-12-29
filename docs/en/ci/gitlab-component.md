# GitLab CI Component

[CI integrations](README.md) · [Component template](../../../templates/device-farm.yml)

The component creates a job that prepares your app, requests a device, connects ADB and runs the test script. It collects Logcat and a screenshot before releasing the session. The job downloads the shared CLI files from a pinned commit and verifies their SHA256 checksums before it runs them.

## Connect your project

Use GitLab 17 or later and a Linux runner with Bash, curl, jq, GNU timeout, sha256sum, tee, Android Platform Tools and your build tools. Load a private ADB key on the runner's ADB server and register the public part with your farm account. Store the API token in a masked and protected variable called `RDF_TOKEN`.

Create `ci/build.sh` and `ci/android-tests.sh` in the application repository.

```bash
# ci/build.sh
set -euo pipefail
./gradlew assembleDebug assembleDebugAndroidTest --no-daemon
```

```bash
# ci/android-tests.sh
set -euo pipefail
: "${ANDROID_SERIAL:?device is not connected}"
./gradlew connectedDebugAndroidTest --no-daemon
```

To use the template from GitHub, add a remote include.

```yaml
stages: [test]
include:
  - remote: https://raw.githubusercontent.com/kavabunga6/remote-device-farm/main/templates/device-farm.yml
    inputs:
      url: https://farm.example.com
      profile: android-30
      adb-key-id: 33333333-3333-4333-8333-333333333333
      prepare-script: ci/build.sh
      test-script: ci/android-tests.sh
```

Replace `main` with a full commit SHA for a reproducible build. To use `include: component`, mirror this repository in the same GitLab instance as the application project.

```yaml
include:
  - component: $CI_SERVER_FQDN/platform/remote-device-farm/device-farm@<commit-sha>
    inputs:
      url: https://farm.example.com
      profile: android-30
      adb-key-id: 33333333-3333-4333-8333-333333333333
      prepare-script: ci/build.sh
```

The component is not published in the GitLab CI/CD Catalog. You can use a mirror pinned to a SHA without publishing to the catalog. See [GitLab components](https://docs.gitlab.com/ci/components/).

## Configure inputs

| Input | Meaning or default |
| --- | --- |
| `url`, `profile`, `adb-key-id` | Required service URL, profile and public key ID |
| `job-name`, `stage` | `device-farm-tests` and `test` |
| `runner-tags` | An array of runner tags, defaulting to `[device-farm]` |
| `resource-group` | `device-farm` limits concurrency within one project |
| `token-variable` | Name of a secret variable, normally `RDF_TOKEN`. Keep the token itself out of component inputs |
| `prepare-script` | Optional build script that runs before device allocation |
| `test-script` | `ci/android-tests.sh` receives `ANDROID_SERIAL`, `RDF_SESSION` and `RDF_ARTIFACT_DIR` |
| `junit-report` | `app/build/outputs/androidTest-results/connected/**/*.xml` |
| `test-timeout-seconds`, `start-timeout-seconds` | Defaults of `1200` and `900`. Use positive integers up to 86400 |

Before `rdf.sh run`, set `RDF_DISK_GB` for internal storage, `RDF_SD_CARD_MB` for the SD card and `RDF_EMULATOR_PARAMS` for additional launch arguments. The CLI applies the [same limits as the UI](../api/README.md#storage-sd-card-and-emulator-arguments). The job timeout is 60 minutes. Leave time for preparation, queueing, tests and cleanup when adjusting individual limits.

## Collect results and handle cancellation

Look in `rdf-artifacts/$CI_JOB_ID/` for `test.log`, `logcat.txt`, `screenshot.png` and collection diagnostics. JUnit comes from the configured path. The CLI removes the API token from build and test environments. The recovery directory may contain `session.json` and does not store the token.

On normal cancellation the CLI waits for cleanup confirmation. If the runner disappears, lease expiry triggers release. The slot stays occupied while the agent is unavailable. A hard stop can interrupt file collection. See [recovery](../api/README.md#recover-an-interrupted-request-or-release).

Concurrent jobs need separate ADB servers and runner home directories. The `resource-group` setting does not isolate different projects.

## Verification

Local tests cover script execution, token removal, failure codes, artifact storage and rejection of an incorrect SHA256. A live component run, CI Lint on your GitLab version, cancellation and JUnit publication remain **untested**.
