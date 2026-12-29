# Integrations and automated tests

[Wiki home](../README.md) · [Integration versions and upgrades](compatibility.md) · [API and CLI](../api/README.md)

Your tests run on your computer or a CI worker. Before they start, the farm allocates a device and the command-line tool (CLI) connects to it over ADB. When the test process finishes, the CLI releases the device and waits for cleanup confirmation.

If this is your first integration, [check the connection from a terminal](#check-the-connection) before configuring a plugin or moving your tests. This confirms your worker can reach the device.

## Choose an integration

| Integration | What you get | What has been checked | What to verify next |
| --- | --- | --- | --- |
| [MCP](mcp.md) | Local stdio adapter for assistants to manage a lease, install apps, inspect the screen, send input and read Logcat | MCP, HTTP API, isolation, lease expiry and release confirmation | Each external AI client |
| [Farm CLI](../api/README.md#ci-helper) | Bash script `scripts/rdf.sh` | Automated checks of queueing, ADB, failures and cleanup, plus a live Maestro run | Your environment and profile |
| [Maestro](maestro.md) | Sample flow and commands | Screenshot and slot release on Android 11 with Maestro 2.11.0. YAML syntax checked on 2.14.0 | Your Android versions and app flows |
| [Agent-side Appium](managed-appium.md) | Authenticated W3C endpoint with a process per session | Process lifecycle, allowed commands, permissions and driver loading. An earlier build passed Android and WebView tests | Repeat Android and WebView tests on Appium 3.9.1 |
| [Client-side Appium](appium.md) | Local server, UiAutomator2 and smoke test | Windows and Linux installation and compilation, driver loading, `/status` and process checks | A complete run on a device, cancellation and release |
| [Jenkins Shared Library](jenkins-library.md) | `deviceFarm` step with the CLI included, or a [standalone Jenkinsfile](jenkins.md) | Groovy and Linux tests, live CPS execution, ADB and TLS credentials, JUnit, Allure, failure and normal cancellation | Recovery after restart or agent loss and parallel live runs |
| [TeamCity](teamcity.md) | Installable ZIP with server and agent components and a Remote Device Farm step | Compilation against SDK 2024.12, settings, environment, commands and cancellation logic | Installation, form rendering, live run and cancellation |
| [GitHub Actions](github-actions.md) | JavaScript Action with a post hook | Inputs, state, outputs, CLI, failures and release retries | Execution and cancellation on a GitHub runner |
| [GitLab CI Component](gitlab-component.md) | Parameterized job with SHA256 verification, or a [regular job](gitlab-ci.md) | Component script with the real CLI and a simulated API, failures and cleanup | CI Lint, GitLab runner job, cancellation and JUnit |
| [Azure Pipelines](azure-pipelines.md) | VSIX extension with post-job recovery | VSIX packaging, self-contained entry points, inputs and state | Installation, Secure Files, live run and cancellation |
| [CircleCI](circleci.md) | Orb with bundled runtime, JUnit and artifacts | YAML, package contents and shared runtime | Platform validation, contexts, live run and cancellation |
| [Bitbucket Pipelines](bitbucket-pipelines.md) | Docker Pipe with `after-script` recovery | Build context, entry point, key handling, failures and recovery in a second container with simulated API and ADB | Registry pull, live run and cancellation |
| [Gradle](gradle.md) | `deviceFarmTest` plugin, JAR and Maven marker | TestKit with CLI, errors, token isolation, configuration cache and repeated allocation | Android instrumentation with AGP, SDK and a live device |
| IntelliJ IDEA / Android Studio | No dedicated plugin yet | — | Implementation and testing |

The CI packages share one CLI. GitHub CI builds and archives the TeamCity ZIP, Azure VSIX, CircleCI Orb and Docker Pipe context from source. They are not yet published in CI catalogs or the Gradle Plugin Portal. Read [worker requirements and recovery](native-packages.md) before trying your controller.

## Check the connection

Prepare Bash, `curl`, `jq`, GNU `timeout` or `gtimeout`, Android Platform Tools (`adb`) and access to the farm over HTTPS and to the [server’s ADB ports](../deployment/server.md#connect-with-adb-connect). For CI, use a Linux worker with an isolated ADB environment. Developers can also run the commands in Git Bash with a configured SDK and ADB.

1. Create a personal API token in the farm.
2. Add the worker's public ADB key to the account. Make its private counterpart available to the local ADB server.
3. Choose a ready profile. The example uses `android-30`. Check the ID in your installation.
4. Substitute your URL and IDs and run these commands from the repository root.

```bash
export RDF_URL='https://farm.example.com'
export RDF_PROFILE='android-30'
export RDF_ADB_KEY_ID='33333333-3333-4333-8333-333333333333'
read -rsp 'API token: ' RDF_TOKEN
printf '\n'
export RDF_TOKEN

bash scripts/rdf.sh run -- bash -c '
  set -euo pipefail
  env -u RDF_TOKEN adb -s "$ANDROID_SERIAL" shell getprop ro.build.version.release
'
```

The command waits for a device, prints its Android version and releases the slot. Look for `request released; cleanup confirmed` before moving to your tool's guide.

When moving the CLI into an application repository, save it as `ci/rdf.sh`. Keep LF line endings and take all files from one pinned farm revision so the examples match the documentation. Enter timeouts as positive integers without leading zeros, such as `60`.

## Run your own tests

Wrap the test command in `rdf.sh run`. The command receives `ANDROID_SERIAL`, `RDF_SESSION` and `RDF_STATE_FILE`. Select the device explicitly to avoid picking another connected phone.

```bash
bash ci/rdf.sh run -- bash ci/android-tests.sh
```

Build the APK and install dependencies **before** calling the CLI. This leaves the device available during preparation. Collect logs and screenshots inside `android-tests.sh` while the lease is active. Once the command exits the CLI releases the device, so you cannot collect additional artifacts.

| Task | Guide |
| --- | --- |
| Install an APK and run a Maestro flow | [Maestro](maestro.md#run-your-first-flow) |
| Use Appium with `appium:udid` | [Appium](appium.md#connect-your-tests) |
| Configure environment variables, leases and timeouts | [CLI reference](../api/README.md#run-a-command-with-automatic-release) |
| Save JUnit, Logcat and screenshots | Artifact section of your CI platform's guide |

Gradle examples assume the `app` module and `debug` variant. Substitute your tasks and report paths. For `deviceFarm { ... }` configuration, use the [Gradle plugin](gradle.md).

## Configure a device across integrations

Set any overrides before starting the CLI.

```bash
export RDF_DISK_GB=16
export RDF_SD_CARD_MB=1024
export RDF_EMULATOR_PARAMS='-no-snapshot -no-boot-anim'
bash ci/rdf.sh run -- bash ci/android-tests.sh
```

These variables control internal Android storage, the separate SD card and permitted emulator arguments. Set them as job variables in GitHub, GitLab or Jenkins. In TeamCity use `env.RDF_DISK_GB`, `env.RDF_SD_CARD_MB` and `env.RDF_EMULATOR_PARAMS`. Maestro and Appium receive a device that has already booted with those options.

Unset variables preserve the profile defaults. The administrator sets upper limits in `diskMaxGb` and `sdcardMaxGb`. Set `RDF_SD_CARD_MB=0` to disable the SD card or `RDF_EMULATOR_PARAMS=''` to clear extra profile arguments. The profile supplies CPU and RAM. Leave `RDF_PRIVILEGED` unset. The standard agent does not support privileged emulator containers. See [storage limits and permitted arguments](../api/README.md#storage-sd-card-and-emulator-arguments).

## Cancellation, failures and release retries

On success, test failure or normal cancellation signals, the CLI requests release and waits for confirmation. If the CI process disappears, lease renewal stops and the server requests cleanup. A disconnected farm agent keeps its slot reserved until cleanup is confirmed.

If confirmation is missing, keep the state file at the path printed in the log. Supply the original farm URL, a token for the same account and the saved file.

```bash
export RDF_STATE_FILE="$PWD/session.json"
bash ci/rdf.sh release 180
```

Do not start a new allocation over pending state. Confirm that the previous process has stopped before removing a stale `.lock`. See [detailed recovery steps](../api/README.md#recover-an-interrupted-request-or-release).

| Symptom | Where to start |
| --- | --- |
| Request stays queued | Check for a compatible node, a free slot and an available profile. Raise the timeout only if the delay is expected |
| ADB reports `unauthorized` or times out | Check that the selected public key ID matches the private key used by ADB |
| Only the CLI sees the device | Verify `ANDROID_SERIAL` and confirm that the CLI and tests use the same ADB server |
| Tests passed but the job failed | Check the release log. Unconfirmed cleanup can also fail the job |
| No JUnit report | Look for a build or startup error in the CI log and `rdf-run.log` if collected |

## Protect secrets and isolate jobs

- Keep API tokens in the CI secret store. Disable shell tracing and avoid printing the environment. Only trusted code should have access to tokens. Child scripts may need the API for tasks such as collecting Logcat.
- Keep the private ADB key on the test machine and out of Git and artifacts. Selecting `RDF_ADB_KEY_ID` leaves the account's default key unchanged.
- Give concurrent jobs separate ADB environments, state files and artifact directories. Separate state files alone cannot isolate ADB connections. Never kill a shared ADB server from a job.
- Grant access to reports and screenshots only to people allowed to use the session. These files can contain application data.

## Before releasing an integration

On each supported CI platform, try a passing test, a failing test, cancellation in the queue, cancellation during a test and loss of the runner. Confirm that available artifacts are saved, the original exit code is preserved and the slot is released. Also test recovery from the state file after an API outage.

The Appium example [pins driver dependencies](appium.md#dependency-pins-and-audits). Run a live smoke test that installs UiAutomator2, takes a screenshot and deletes the session. Check the Gradle plugin against a project that uses the Android Gradle Plugin.

### Local checks

At the repository root, use Node.js 24 with Bash, curl, jq and GNU timeout on `PATH`. On macOS you can use `gtimeout`. The command checks example syntax, documentation links and CLI and adapter behavior.

```bash
node scripts/check-integrations.mjs
```

Run Jenkins Groovy tests and Gradle TestKit with JDK 17 or later.

```bash
integrations/gradle/gradlew -p integrations/gradle check
```

Verify Appium dependencies separately.

```bash
cd examples/appium
npm ci --include=dev --ignore-scripts
npm run build:driver
npm run test:dependencies
npm audit --audit-level=high
```

Check the pinned dependency tree when installing and upgrading Appium. See the [local tests](../../../scripts/test/) and [CI workflow](../../../.github/workflows/ci.yml). Confirm the remaining platform-specific scenarios in the table before declaring an integration ready for your team.
