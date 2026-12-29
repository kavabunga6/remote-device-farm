# Run Appium on your own test worker

[Integration status](README.md) · [API and CLI](../api/README.md) · [Run Appium on the agent](managed-appium.md)

The farm allocates an Android device. Appium runs on the machine that runs your tests. The CLI connects the device through ADB and passes its address in `ANDROID_SERIAL`. To reuse existing Appium tests, set the `appium:udid` capability to that value.

## Storage and launch options

Before `rdf.sh run`, set `RDF_DISK_GB` for internal storage, `RDF_SD_CARD_MB` for the SD card and `RDF_EMULATOR_PARAMS` for additional launch arguments. The CLI applies the [same limits as the UI](../api/README.md#storage-sd-card-and-emulator-arguments).

The Appium 3.9.1 check covered installation, compilation, driver loading and a local `/status` response. This version still needs a complete run on Android.

## Prepare the worker

- Install Node.js 24 and npm 10 or later.
- Install JDK 17 or 21 and point `JAVA_HOME` at the JDK directory.
- Install the Android SDK with Platform Tools and Build Tools. Set `ANDROID_HOME` to the SDK directory and add `adb` to `PATH`.
- Install Bash, `curl`, `jq` and GNU `timeout` for the farm CLI.
- Allow connections to the farm's HTTPS and ADB ports.

The farm starts the selected device profile. Appium uses the worker's SDK tools to connect over ADB and install test helpers.

The example pins Appium 3.9.1 and UiAutomator2 8.7.0. Its [small W3C client](../../../examples/appium/client.mjs) uses the built-in `fetch` in Node.js 24 and implements only the commands needed for this test. Keep using your normal client for your own tests. Install the example dependencies as follows.

```bash
npm ci --ignore-scripts --prefix examples/appium
npm run build:driver --prefix examples/appium
```

These commands work on Linux, macOS and Windows. Installation skips the upstream `prepare` script. A separate command compiles the runtime from `lib` with TypeScript and the dependencies in the shared lockfile.

Appium discovers UiAutomator2 in the local project. You can skip global installation and `appium driver install`. See [managing drivers with npm](https://appium.io/docs/en/latest/guides/managing-exts/#do-it-yourself-with-npm).

## Run the Settings test

Use an Android 11 phone or tablet with English or Russian UI. The test opens Android Settings, finds Network & Internet and takes a screenshot. UiAutomator2 installs its test helpers on the device. You can run this check without an application APK.

From the farm repository root, substitute your URL, profile and key ID in the following commands.

```bash
export RDF_URL='https://farm.example.com'
export RDF_PROFILE='android-30'
export RDF_ADB_KEY_ID='33333333-3333-4333-8333-333333333333'
read -rsp 'API token: ' RDF_TOKEN
printf '\n'
export RDF_TOKEN

bash scripts/rdf.sh run -- node examples/appium/run.mjs
```

The local ADB server needs the private key matching the public key in your farm account. The CLI leaves the default key and shared ADB server in place.

The command starts Appium on `127.0.0.1:4723`, runs the test, stops Appium and releases the device. If the port is busy, the command fails. Set `APPIUM_PORT` to another free port such as `4725`.

[Settings test](../../../examples/appium/settings.test.mjs) · [Appium startup and reporting](../../../examples/appium/run.mjs)

## Find the results

Look in `examples/appium/artifacts/` unless you set an absolute path in `RDF_ARTIFACTS_DIR`.

| File | Contents |
| --- | --- |
| `appium.xml` | A JUnit report if test execution began |
| `appium.log` | Local server logs, including connection errors |
| `settings-home.png` | Screenshot of the successful test |
| `failure.png` | Best-effort screenshot if the check failed while the device was reachable |

Before each run the example clears only the four files listed above. This prevents a stale report or screenshot from passing for a new result. Give concurrent runs separate directories. A PID in `.appium.lock` protects each directory against simultaneous writes. A second run exits without touching the first run's results. If a job was killed, confirm the previous process has stopped before removing its lock.

Archive the files even if the CI job fails. If the CLI cannot confirm cleanup it retains a state file and prints its path. Follow the [release recovery procedure](../api/README.md#recover-an-interrupted-request-or-release).

## Connect your tests

Configure your client with these capabilities.

```js
const capabilities = {
  platformName: 'Android',
  'appium:automationName': 'UiAutomator2',
  'appium:udid': process.env.ANDROID_SERIAL,
  'appium:suppressKillServer': true,
  'appium:noReset': true,
};
```

Run your test command inside `rdf.sh run` so the CLI renews the lease while tests run. Close the Appium session in `finally` or in a framework teardown hook. The CLI handles the farm lease.

The CLI and Appium must use the same local ADB server, normally on port 5037. The example passes `ANDROID_ADB_SERVER_PORT` to `appium:adbPort` when set. Use the same port in your tests or the server will not see the device connected by the CLI.

Leave `remoteAdbHost` unset. It addresses an ADB server, while `udid` selects the device already connected to local ADB. Keep Appium on loopback with its normal security settings. See [UiAutomator2 capabilities](https://github.com/appium/appium-uiautomator2-driver#capabilities) and [Appium security](https://appium.io/docs/en/latest/guides/security/).

Use separate workers, devices, state files and artifact directories for parallel jobs. The example runs one test on one device. Give Appium and Maestro exclusive control at different times.

## Troubleshoot startup

| Problem | What to check |
| --- | --- |
| The device is missing | `adb devices` should show the exact `ANDROID_SERIAL` address with status `device` |
| `unauthorized` | Compare the public key registered with the farm to the private key used by local ADB |
| The port is busy | Stop your previous Appium instance or change `APPIUM_PORT` |
| `Appium artifacts are locked` | Use a separate `RDF_ARTIFACTS_DIR`. After a crash check the PID in `.appium.lock` before removing the file |
| Java or the Android SDK is missing | Check `JAVA_HOME` and `ANDROID_HOME`. With `APPIUM_HOME` unset, run `npx appium driver doctor uiautomator2` in `examples/appium` |
| The Settings item is missing | Adapt the selector in `settings.test.mjs` for your Android version and language |

## What has been tested

Checks cover UiAutomator2 diagnostics, starting Appium on loopback and the response from `/status`. Clean lockfile installs, runtime compilation and driver loading have been exercised on Windows and Linux. Automated tests cover protocol responses, cancellation, startup failure and child-process cleanup. A live run of this example is still pending. See the [separate Maestro test](maestro.md#verified-scenario).

## Dependency pins and audits

UiAutomator2 stays at **8.7.0** and comes from the [upstream release commit](https://github.com/appium/appium-uiautomator2-driver/tree/7a54db007aa8a44f5df21cd0b52afc13c0d277ae). The npm archive bundles older dependencies that npm cannot replace with `overrides`. The lockfile pins the source archive checksum and resolved dependencies. The `build:driver` command compiles only `lib`, skipping upstream tests and their dependencies.

The project pins compatible versions of `axios` 1.23.0, `morgan` 1.12.1, `proxy-addr` 2.0.8, `shell-quote` 1.12.0, `sharp` 0.35.5, `body-parser` 2.4.0 and `fast-uri` 4.2.3. The source archive uses the same Appium and driver APIs. Return to the npm archive once its bundled dependencies are fixed and installation, driver loading and audit checks pass again.

CI checks Appium and driver installation and loading, and blocks high and critical vulnerabilities. Run the package checks locally as follows.

```bash
npm ci --ignore-scripts --prefix examples/appium
npm run build:driver --prefix examples/appium
npm run test:dependencies --prefix examples/appium
npm audit --prefix examples/appium --audit-level=high
```

Before releasing, run a live test covering UiAutomator2 installation, actions in Settings, a screenshot, WebDriver session deletion and device release. Review compatibility before applying forced dependency updates. See [integration status](README.md).
