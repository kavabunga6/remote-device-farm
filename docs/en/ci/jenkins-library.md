# Jenkins Shared Library

[CI integrations](README.md) · [Standalone Jenkinsfile](jenkins.md) · [API and CLI](../api/README.md)

Use the `deviceFarm` step to prepare a build, request a device, run tests, save reports and release the session. The library bundles the CLI, so the application repository only needs its own build and test scripts.

## Register the library

In **Manage Jenkins → System → Global Pipeline Libraries**, create an entry with these settings.

| Field | Value |
| --- | --- |
| Name | `remote-device-farm` |
| Default version | Full SHA of the commit you want to run |
| Retrieval method | **Modern SCM → Git** |
| Project Repository | `https://github.com/kavabunga6/remote-device-farm.git` |

The repository root contains `vars/`, `src/` and `resources/` following the [Jenkins Shared Library layout](https://www.jenkins.io/doc/book/pipeline/shared-libraries/).

Install Bash, curl, jq, GNU timeout, tee, ADB and your build tools on the Linux agent. Configure a private ADB key for the agent user and add the public key to the farm account. Store the API token as **Secret text** in Jenkins Credentials, for example with ID `rdf-api-token`.

## Call the step

```groovy
@Library('remote-device-farm') _

pipeline {
    agent { label 'linux && device-farm' }
    options { timeout(time: 60, unit: 'MINUTES') }
    stages {
        stage('Android tests') {
            steps {
                deviceFarm(
                    url: 'https://farm.example.com',
                    profile: 'android-30',
                    adbKeyId: '33333333-3333-4333-8333-333333333333',
                    credentialsId: 'rdf-api-token',
                    prepareScript: 'ci/build.sh',
                    testScript: 'ci/android-tests.sh'
                )
            }
        }
    }
}
```

Use `ci/build.sh` to assemble the application and test APKs. Run tests from `ci/android-tests.sh`, for example with `./gradlew connectedDebugAndroidTest --no-daemon`. The script receives `ANDROID_SERIAL`, `RDF_SESSION` and `RDF_ARTIFACT_DIR`. Its environment excludes the API token.

For Scripted Pipeline, pass the configuration in a closure.

```groovy
node('linux && device-farm') {
    deviceFarm {
        url = 'https://farm.example.com'
        profile = 'android-30'
        adbKeyId = '33333333-3333-4333-8333-333333333333'
        credentialsId = 'rdf-api-token'
        testScript = 'ci/android-tests.sh'
    }
}
```

The closure sets parameters. Keep the actual test commands in the specified shell script so the CLI can renew the lease throughout the test.

## Set parameters

Provide `url`, `profile`, `adbKeyId` and `credentialsId`. The following settings are optional.

| Parameter | Default and purpose |
| --- | --- |
| `testScript` | `ci/android-tests.sh` |
| `prepareScript` | Empty by default. Supply a build script to prepare the app before allocation |
| `artifactsDirectory` | `rdf-artifacts`, with a unique run directory inside |
| `junitReport` | `app/build/outputs/androidTest-results/connected/**/*.xml` |
| `startTimeoutSeconds` | `'900'` |
| `testTimeoutSeconds` | `'1200'` |
| `adbKeyCredentialsId` | Empty by default. A Secret file containing a private ADB key enables a separate ADB server |
| `caCredentialsId` | Optional Secret file with a PEM certificate for HTTPS |
| `environmentScript` | Optional relative path to a shell file that sets up the tools |
| `publishReports` | `true`. With `false`, the calling pipeline publishes JUnit and archives files |
| `label` | Jenkins label with the build number, or a label of your choice |

Use strings for every value except the boolean `publishReports`. Keep paths relative and inside the workspace. Use `withEnv` for `RDF_DISK_GB`, `RDF_SD_CARD_MB` and `RDF_EMULATOR_PARAMS`. Parallel runs need separate ADB environments.

## Configure ADB and TLS with Jenkins Credentials

Set `adbKeyCredentialsId` to a Secret file ID for a job-specific ADB environment. The library copies the key to a private temporary directory, starts a build-owned ADB server on a separate loopback port and removes the copy at the end. The agent needs Python 3 and an existing user ADB key so ADB will not create a shared key.

After the shell stops, a Jenkins finalization step retries cleanup. It checks the directory ownership marker, stops only associated ADB processes and retries release of the original request through the CLI. It removes a lock only after the owner has stopped and leaves the shared ADB server running.

Use `caCredentialsId` for a Secret file with a trusted PEM certificate or chain. HTTPS verification stays on. Use `environmentScript` to set up tools such as a project-specific SDK or jq before both preparation and the managed run.

```groovy
deviceFarm(
    url: 'https://farm.example.com',
    profile: 'android-30',
    adbKeyId: '33333333-3333-4333-8333-333333333333',
    credentialsId: 'rdf-api-token',
    adbKeyCredentialsId: 'rdf-adb-key',
    caCredentialsId: 'rdf-tls-trust',
    environmentScript: 'ci/env.sh',
    testScript: 'ci/android-tests.sh',
    publishReports: false
)
```

With `publishReports: false`, publish reports in your own `post { always }`. Archive the run directory and retain it while it contains `session.json` or `session.json.lock`. Keep the source and workspace until release is confirmed. The test script already has a device, so calling `rdf.sh run` again would request a second one.

## Results and failures

The step returns the run directory. Open it to find `test.log`, `logcat.txt`, `screenshot.png`, collection diagnostics and, if cleanup is pending, `session.json`. Check `farm.log` for CLI output and `farm-result.json` for the exit code and release confirmation. The `adb-runtime.json` file records whether the dedicated ADB process stopped and its key copy was removed.

The library attempts JUnit and artifact publication even after preparation or test failures, preserving the original error. The CLI requests release on normal cancellation. If a Jenkins agent disappears, lease expiry triggers cleanup. A disconnected farm agent keeps its slot reserved. A hard stop can interrupt collection or publication. See [release recovery](../api/README.md#recover-an-interrupted-request-or-release).

## Verification

Groovy tests check configuration, credential scope, finalization, report publication and preservation of the first error. Linux tests cover a separate ADB server, TLS, a stopped shell, stale lock recovery and protection of unrelated files.

Live Jenkins checks covered loading the library by commit, Android instrumentation, ADB and TLS Secret files, JUnit and archiving. They included a successful smoke test, a failure with partial Allure results and a normal cancellation during device startup. After cancellation the checks confirmed slot release, removal of the container, networks, ADB process, key copy and lock, and preservation of the agent's original key.

Recovery after a Jenkins restart, loss of a CI or farm agent, forced termination and live concurrent runs still need testing. Run your own application's full suite before relying on the integration.
