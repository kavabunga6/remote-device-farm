# Run Android tests in GitLab CI

[Integration status](README.md) · [GitLab CI Component](gitlab-component.md) · [API and CLI](../api/README.md)

Use this example on a Linux runner with the Shell executor. The farm queue assigns a device. The CLI renews the lease while your test command runs and releases the device when it finishes.

## Storage and launch options

Before `rdf.sh run`, set `RDF_DISK_GB` for internal storage, `RDF_SD_CARD_MB` for the SD card and `RDF_EMULATOR_PARAMS` for additional launch arguments. The CLI applies the [same limits as the UI](../api/README.md#storage-sd-card-and-emulator-arguments).

## Prepare the runner

1. Install Bash, `curl`, `jq`, GNU `timeout`, `adb`, the JDK and your project's Android SDK.
2. Create a farm account for CI. Issue a personal API token, register a public ADB key and load the matching private key into the runner's ADB server.
3. Under **Settings → CI/CD → Variables**, set `RDF_URL`, `RDF_PROFILE`, `RDF_ADB_KEY_ID` and a masked `RDF_TOKEN` secret.
4. Connect the runner to the server's HTTPS and ADB ports over a trusted network or VPN.
5. Copy [rdf.sh](../../../scripts/rdf.sh) to `ci/rdf.sh` in your application repository.

Run one job at a time per ADB server. For concurrent jobs, use separate ADB servers and runner home directories. The `resource_group` below only coordinates jobs within a single project.

## Prepare the test command

Create `ci/android-tests.sh`. Adapt the Gradle task and report locations to your module.

```bash
#!/usr/bin/env bash
set +x
set -euo pipefail
collect_logs() {
  result=$?
  trap - EXIT
  bash ci/rdf.sh logs 2000 > logcat.txt || true
  exit "$result"
}
trap collect_logs EXIT
timeout --signal=TERM --kill-after=30s 20m \
  env -u RDF_TOKEN ./gradlew connectedDebugAndroidTest --no-daemon
```

The CLI passes `ANDROID_SERIAL` and the session ID. The wrapper keeps the API token for Logcat collection before release and removes it from the Gradle environment. Tests have a 20-minute limit. The overall job timeout also allows for the build, queue and cleanup.

## Add the job to `.gitlab-ci.yml`

```yaml
stages: [test]

instrumented-tests:
  stage: test
  tags: [device-farm]
  timeout: 60m
  resource_group: device-farm
  variables:
    RDF_LABEL: gitlab-$CI_PIPELINE_IID
    RDF_STATE_FILE: .rdf-session-$CI_JOB_ID
    RDF_START_TIMEOUT_SECONDS: '900'
  before_script:
    - for tool in adb curl jq timeout java; do command -v "$tool"; done
  script:
    - set +x
    - env -u RDF_TOKEN ./gradlew clean assembleDebug assembleDebugAndroidTest --no-daemon
    - bash ci/rdf.sh run -- bash ci/android-tests.sh
  artifacts:
    when: always
    paths:
      - logcat.txt
      - app/build/reports/androidTests/
      - app/build/outputs/androidTest-results/connected/
      - .rdf-session-*
    reports:
      junit: app/build/outputs/androidTest-results/connected/**/*.xml
    expire_in: 1 week
```

The `run` command includes cleanup. A successful test followed by an unconfirmed release fails the job. A failed test keeps its original exit code and any cleanup problems appear in the log.

## Recover after losing the runner

On a normal error or `SIGTERM`, the CLI requests release. If the runner disappears or the process receives `SIGKILL`, the server requests a stop when lease renewal expires. A disconnected agent keeps the slot reserved until it returns and confirms cleanup.

If you still have a `.rdf-session-*` file, retry release with that file under the same account.

```sh
export RDF_STATE_FILE='.rdf-session-12345'
bash ci/rdf.sh release 180
```

An abrupt stop can leave a `<RDF_STATE_FILE>.lock` directory. Confirm the original job has stopped before removing its lock. See [CLI recovery](../api/README.md#recover-an-interrupted-request-or-release).

## Verification

This example targets a Shell runner. A [parameterized component](gitlab-component.md) is also available. The commands have been checked against the CLI. A live GitLab job with an Android project is still pending. Check success, failure, cancellation, JUnit publication and slot release in your own project.
