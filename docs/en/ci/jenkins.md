# Run Android tests in Jenkins

[Jenkins Shared Library](jenkins-library.md) · [Integration status](README.md) · [API and CLI](../api/README.md) · [Maestro](maestro.md)

Place the sample [Jenkinsfile](../../../examples/jenkins/Jenkinsfile) in the Android application repository. The pipeline builds APKs, requests a device with `ci/rdf.sh run`, runs instrumentation tests and archives the results. The CLI handles the queue, renews the lease and waits for release confirmation.

## Storage and launch options

Before `rdf.sh run`, set `RDF_DISK_GB` for internal storage, `RDF_SD_CARD_MB` for the SD card and `RDF_EMULATOR_PARAMS` for additional launch arguments. The CLI applies the [same limits as the UI](../api/README.md#storage-sd-card-and-emulator-arguments).

Set these variables in the Jenkinsfile's `environment` block. For example, use `RDF_DISK_GB = '16'` and `RDF_SD_CARD_MB = '1024'`.

## Prepare a Jenkins agent

Use a dedicated Linux agent with the labels `linux` and `device-farm`. Install Bash, `curl`, `jq`, GNU `timeout`, `tee`, `adb`, a JDK and your Android SDK. Allow access to the farm's HTTPS and ADB ports over a trusted network or VPN.

Create a personal API token for the CI account on the farm. Register the public ADB key, then copy its ID into `RDF_ADB_KEY_ID`. Separately load the matching private key into ADB on the Jenkins agent.

Use one Jenkins executor and a dedicated OS account per ADB server. The `disableConcurrentBuilds()` setting applies only to this pipeline. Isolate other jobs on the same host. For parallel runs, use separate agents or containers with independent ADB servers and home directories.

## Connect the application repository

Copy the following files with LF line endings.

| Farm file | Destination in the application repository |
| --- | --- |
| [scripts/rdf.sh](../../../scripts/rdf.sh) | `ci/rdf.sh` |
| [examples/jenkins/android-tests.sh](../../../examples/jenkins/android-tests.sh) | `ci/android-tests.sh` |
| [examples/jenkins/Jenkinsfile](../../../examples/jenkins/Jenkinsfile) | `Jenkinsfile` |

Mark `gradlew` as executable in Git. Jenkins invokes the shell scripts through Bash, so they need no executable bit. Add `rdf-artifacts/` to the application's `.gitignore`.

Create a **Secret text** entry named `rdf-api-token` in Jenkins Credentials, scoped to this job. Use the CI account's personal farm token. Replace `RDF_URL`, `RDF_PROFILE` and `RDF_ADB_KEY_ID` in the Jenkinsfile.

Create a Pipeline from SCM or Multibranch Pipeline with that Jenkinsfile. Install Declarative Pipeline, Credentials Binding and JUnit. You do not need a farm plugin.

The example binds the token to `RDF_TOKEN` with `withCredentials`. The `sh` step avoids Groovy interpolation and disables tracing with `set +x`. Keep tokens out of the Jenkinsfile and avoid printing the environment. See [Jenkins credential binding](https://www.jenkins.io/doc/pipeline/steps/credentials-binding/).

## Follow the pipeline

1. The pipeline checks the tools and runs `clean` to remove previous results before building `assembleDebug` and `assembleDebugAndroidTest`. The device is still free during the build.
2. It runs `bash ci/rdf.sh run -- bash ci/android-tests.sh`. The CLI passes `ANDROID_SERIAL` to the script.
3. The script runs `connectedDebugAndroidTest` with a 20-minute limit. An exit handler collects Logcat before release and returns the original test exit code.
4. In `post { always }`, Jenkins publishes JUnit and archives logs, HTML and XML. Archiving also runs if JUnit publication fails. See [Jenkins test results and artifacts](https://www.jenkins.io/doc/pipeline/tour/tests-and-artifacts/).

The example assumes the `app` module and `debug` variant. Adjust the Gradle tasks and both Jenkinsfile patterns, `app/build/outputs/androidTest-results/connected/**/*.xml` and `app/build/reports/androidTests/**`. The `allowEmptyResults` flag lets publication finish if startup failed before testing. Check the reports separately to confirm tests actually ran.

For Maestro, replace the command inside `ci/android-tests.sh` with the APK installation and flow from the [Maestro guide](maestro.md#save-junit-and-logcat). Write JUnit to `RDF_ARTIFACT_DIR` and update `junit testResults` to match.

For Appium, copy the [sample directory](../../../examples/appium/) to `ci/appium`. Before requesting a device, run `npm ci --prefix ci/appium --include=dev --ignore-scripts` followed by `npm run build:driver --prefix ci/appium`. From `ci/android-tests.sh` run `RDF_ARTIFACTS_DIR="$RDF_ARTIFACT_DIR" node ci/appium/run.mjs`. Publish `appium.xml` from the build's artifact directory. See [Appium setup](appium.md).

## Timeouts, cancellation and recovery

Each build has a separate `rdf-artifacts/<BUILD_NUMBER>/session.json` in the job workspace. The sample allows 900 seconds for the queue and startup, 60 seconds for ADB, 20 minutes for tests and 180 seconds for release. The entire pipeline has 60 minutes. Allow time for building, queueing, Logcat and cleanup when changing limits.

If the CLI cannot confirm cleanup it keeps `session.json` and fails an otherwise successful run. Failed tests retain their original code. The archived results include `build.log`, `rdf-run.log`, `logcat.txt`, `logcat-errors.txt` and any recovery file. The state file contains request parameters and IDs without the API token or private key.

Keep the workspace until you have saved the recovery file. Download `session.json` and configure the original `RDF_URL` and a token for the same account through a protected environment. Retry release as follows.

```bash
export RDF_STATE_FILE="$PWD/session.json"
bash ci/rdf.sh release 180
```

If `session.json.lock` remains, confirm the previous process has stopped before removing the stale lock. See [CLI recovery](../api/README.md#recover-an-interrupted-request-or-release).

The CLI handles normal cancellation signals. A hard stop or agent loss can prevent final logs and artifacts from being written. When renewal stops, the server requests cleanup on lease expiry. The slot becomes available once the farm agent confirms cleanup. Avoid running `adb kill-server` on a shared server.

## Diagnose a failed pipeline

| Symptom | Check |
| --- | --- |
| The job waits for an agent | Both labels, agent availability and executor count |
| Jenkins cannot find the credential | The job must be able to access the Secret text item `rdf-api-token` |
| Failure before allocation | Open `build.log` and check tools, `gradlew` and build tasks |
| JUnit is missing | Check the test log and module and variant paths. `allowEmptyResults` accepts a missing report if tests never started |
| Logcat is missing | Open `logcat-errors.txt`. Losing the CI agent can interrupt collection |

## Verification

The example uses [Declarative Pipeline syntax](https://www.jenkins.io/doc/book/pipeline/syntax/). Verify this Jenkinsfile with your installed plugins and Android project. A live run of this specific template is still pending.
