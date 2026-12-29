# Run Maestro on a farm device

[CI integrations and status](README.md) · [API and CLI](../api/README.md)

Your existing Maestro flows can run against a remote Android device through ADB. The farm assigns the device and the CLI connects it, then passes its address to your test command.

## Storage and launch options

Before `rdf.sh run`, set `RDF_DISK_GB` for internal storage, `RDF_SD_CARD_MB` for the SD card and `RDF_EMULATOR_PARAMS` for additional permitted arguments. The CLI uses the [same limits as the UI](../api/README.md#storage-sd-card-and-emulator-arguments).

## Prepare the worker

- Install Bash, `curl`, `jq`, GNU `timeout`, `adb` and the [Maestro CLI](https://docs.maestro.dev/maestro-cli/how-to-install-maestro-cli).
- Check that the worker can reach the farm's HTTPS and ADB ports over a trusted network or VPN.
- Create a personal API token and register the public ADB key in your farm account. Load the corresponding private key into the local ADB server before the test.
- For an application test, prepare an APK and a flow such as `.maestro/smoke.yaml`. To check the connection first, try the Settings example below.

Copy [rdf.sh](../../../scripts/rdf.sh) to `ci/rdf.sh` in your application repository.

## Run your first flow

In one terminal, enter your farm address, profile ID and the ID of your registered ADB key. Replace the sample values and enter your token at the prompt. In CI, supply `RDF_TOKEN` through your secret store.

```sh
export RDF_URL='https://farm.example.com'
export RDF_PROFILE='android-30'
export RDF_ADB_KEY_ID='33333333-3333-4333-8333-333333333333'
read -rsp 'API token: ' RDF_TOKEN
printf '\n'
export RDF_TOKEN
```

For an application test, adjust the APK path and flow name before running the next block. To check the connection through Android Settings first, skip to the next section.

```sh
bash ci/rdf.sh run -- bash -c '
  set -euo pipefail
  env -u RDF_TOKEN adb -s "$ANDROID_SERIAL" install -r app/build/outputs/apk/debug/app-debug.apk
  env -u RDF_TOKEN maestro --device "$ANDROID_SERIAL" test .maestro/smoke.yaml
'
```

The nested `bash -c` expands `$ANDROID_SERIAL` **after** the device connects. Place the global `--device` option before `test` as shown in the [Maestro CLI reference](https://docs.maestro.dev/maestro-cli/maestro-cli-commands-and-options).

## Check the connection without your own APK

The repository includes a [short Android Settings flow](../../../examples/maestro/settings-smoke.yaml). It opens the system settings, checks for the Network & Internet item and saves `settings-home.png`. It targets Android 11 phones or tablets with English or Russian UI and leaves settings and app data intact.

Copy the flow to `examples/maestro/settings-smoke.yaml` in your application repository. Configure `RDF_URL`, `RDF_PROFILE`, `RDF_ADB_KEY_ID` and `RDF_TOKEN` as above, then run the test.

```bash
bash ci/rdf.sh run -- bash -c 'env -u RDF_TOKEN maestro --device "$ANDROID_SERIAL" test examples/maestro/settings-smoke.yaml'
```

If you are working at the root of the farm repository, both files are already available.

```bash
bash scripts/rdf.sh run -- bash -c 'env -u RDF_TOKEN maestro --device "$ANDROID_SERIAL" test examples/maestro/settings-smoke.yaml'
```

The CLI allocates a device, waits for ADB and passes the address to Maestro. Maestro installs its own test helpers on the device. Once the test finishes, the CLI waits for release.

## Save JUnit and Logcat

For CI, put the test commands in `ci/maestro-tests.sh`.

```bash
#!/usr/bin/env bash
set -euo pipefail
mkdir -p artifacts
collect_logs() {
  result=$?
  trap - EXIT
  bash ci/rdf.sh logs 2000 > artifacts/logcat.txt || true
  exit "$result"
}
trap collect_logs EXIT

env -u RDF_TOKEN adb -s "$ANDROID_SERIAL" install -r app/build/outputs/apk/debug/app-debug.apk
env -u RDF_TOKEN maestro --device "$ANDROID_SERIAL" test \
  --format JUNIT --output artifacts/maestro.xml .maestro/
```

Run the script under the CLI.

```sh
bash ci/rdf.sh run -- bash ci/maestro-tests.sh
```

The wrapper keeps the API token for Logcat collection and removes it before running Maestro and ADB.

Archive `artifacts/` using your CI platform after the command finishes. Normally the device will already be free. If cleanup failed, keep the state file whose path the CLI printed before the run. Pass it to a subsequent `release`.

## Isolate parallel runs

Each job needs its own session, state file and ADB environment. Start with a dedicated runner handling one job at a time.

**Maestro 2.11.0 looks for devices on the local ADB server at port 5037.** Setting `ANDROID_ADB_SERVER_PORT` does not change discovery for `--device`. Make sure the CLI and Maestro can see the same device through the same server on 5037. Use separate runner environments for concurrent jobs. See [AndroidDeviceConnection.byId](https://github.com/mobile-dev-inc/Maestro/blob/cli-2.11.0/maestro-client/src/main/java/maestro/android/AndroidDeviceConnection.kt) and [Maestro issue 3461](https://github.com/mobile-dev-inc/Maestro/issues/3461).

Avoid running `adb kill-server` against a shared server. It would disconnect other jobs.

During a managed run the CLI renews the lease. If the process disappears, renewal stops and the server requests cleanup when the lease expires. A disconnected agent must return before final cleanup can be confirmed.

## Troubleshoot a flow

- **Device not found.** Run `adb devices` and compare the address to `ANDROID_SERIAL`. Both tools must see the same server on 5037.
- **Unauthorized.** Verify that the public key in `RDF_ADB_KEY_ID` matches the private key loaded by your ADB server.
- **A Settings item is missing.** Update the selector for other Android versions, languages or TV devices. The example targets Android 11 in Russian or English.
- **No JUnit report.** Check that Maestro started and received `--format JUNIT --output ...`. Queueing or connection problems may have interrupted the run earlier.

See [cancellation and release recovery](README.md#cancellation-failures-and-release-retries). The integration uses the standard Maestro CLI and flows, so no additional Maestro plugin is required.

## Before upgrading Maestro

Choose the CLI version on the test worker. The example passed the following syntax check with [2.14.0](https://github.com/mobile-dev-inc/Maestro/releases/tag/cli-2.14.0) without starting a device.

```bash
maestro check-syntax examples/maestro/settings-smoke.yaml
```

[Device lookup in 2.14.0](https://github.com/mobile-dev-inc/Maestro/blob/cli-2.14.0/maestro-client/src/main/java/maestro/android/AndroidDeviceConnection.kt#L371-L379) also uses the default ADB server. Once YAML validation passes, run the flow on a real lease with your runner. Verify the report and slot release. See [integration versions](compatibility.md).

## Verified scenario

The original live test ran `examples/maestro/settings-smoke.yaml` on Android 11 with Maestro 2.11.0. It opened Settings, found the expected element and captured a screenshot. The CLI acquired the device through the queue, connected ADB and released the session.

Check your own image, APK and flows separately. See the [integration status](README.md) for other tools.
