# Run a device check through the API

[← Contents](../README.md)

To run a script or a CI job, create a **personal API token** under **API tokens**. It has the same permissions as your account. Keep the system token for administrative work.

Use the same Bash terminal throughout this walkthrough. You will need `curl` and `jq`.

## 1. Set the server URL and token

```sh
export RDF_URL='https://farm.example.com'
read -rsp 'API token: ' RDF_TOKEN
printf '\n'
export RDF_TOKEN
```

Entering the token at the prompt keeps it out of the command history. In CI, store the token as a protected job secret.

## 2. Find an available node and profile

```sh
curl -fsS -H "Authorization: Bearer $RDF_TOKEN" \
  "$RDF_URL/api/hosts" | jq '.hosts[] | {id, name, status, slots, usedSlots}'

curl -fsS -H "Authorization: Bearer $RDF_TOKEN" \
  "$RDF_URL/api/profiles" | jq '.profiles[] | {id, name, image}'
```

Choose an enabled node with a free slot and a profile with a ready [Docker image](../guides/images.md). In the next command, replace `agent-1` and `android-30` with the IDs returned by your farm.

## 3. Create a session

```sh
export RDF_HOST='agent-1'
export RDF_PROFILE='android-30'

SESSION_ID=$(curl -fsS \
  -H "Authorization: Bearer $RDF_TOKEN" \
  -H 'Content-Type: application/json' \
  --data "$(jq -n --arg host "$RDF_HOST" --arg profile "$RDF_PROFILE" \
    '{hostId: $host, profileId: $profile, label: "API check"}')" \
  "$RDF_URL/api/sessions" | jq -er '.session.id')
export SESSION_ID
printf 'Session: %s\n' "$SESSION_ID"
```

The server returns `202 Accepted` as soon as it accepts the request. While Android boots, run this command every few seconds to see how far it has progressed.

```sh
curl -fsS -H "Authorization: Bearer $RDF_TOKEN" \
  "$RDF_URL/api/sessions/$SESSION_ID" | jq '.session'
```

Wait for `state: "running"` before sending device commands. If startup fails, the session disappears from the active list after cleanup. The history and logs keep the details.

## Android boot options and snapshots

By default, a new session starts with a clean disk and boots from scratch. You can enable two independent options under **Boot and snapshots** when you start the session. Recreating a session resets both options. A **cold boot** of a saved session still reads its existing disk, skipping the saved memory state. Create a new session for an empty disk.

Include either or both options in a direct or queued launch request.

```json
{
  "profileId": "emu-37-0-google-apis-x86-64",
  "hostId": "agent-1",
  "saveOnStop": true,
  "launchOptions": { "quickBoot": true, "snapshots": true }
}
```

- **Quick Boot** saves a copy of guest memory during a clean shutdown. The first boot is always cold. To use the cache later, choose Quick Boot on the saved session card. The farm ignores stale or unverified caches, so the first boot after a crash or a normal restart may still be cold. How much time this saves depends on the image, memory, graphics and storage.
- **Emulator snapshots** let you save a named checkpoint in the **Information** tab while the device is running. Save the session at shutdown and choose that checkpoint when you restart it. Restoring a snapshot also rolls back app and data changes. Copy anything you need to keep before restoring.
- **When you stop the session**, explicitly choose to save it if you want to use its disk again. Deleting the data removes both the cache and the snapshots. Snapshots contain application data and guest memory. They belong to the disk owner and cannot serve as a separate backup.

To manage snapshots, you must own the running session and have `sessions.view`, `sessions.control` and `sessions.create`. The profile and launch permissions still apply. Use 1–32 ASCII letters, digits, hyphens or underscores for the name. Start it with a letter or digit.

| Action | Request | Body |
|---|---|---|
| List snapshots | `GET /api/sessions/{id}/snapshots` | None |
| Save one | `POST /api/sessions/{id}/snapshots` | `{"action":"save","name":"before_login"}` |
| Delete one | `POST /api/sessions/{id}/snapshots` | `{"action":"delete","name":"before_login"}` |
| Start from the saved disk | `POST /api/virtual-devices/{id}/start` | `{}` |
| Request Quick Boot | `POST /api/virtual-devices/{id}/start` | `{"quickBoot":true}` |
| Restore a checkpoint | `POST /api/virtual-devices/{id}/start` | `{"snapshot":"before_login"}` |

When restarting, use the saved session ID from `GET /api/virtual-devices`. Include the latest `requestId` as `expectedRequestId` in the body and use a new `Idempotency-Key` for each new operation. Choose either `quickBoot` or a specific `snapshot`. After a `202` response, wait for `running`. If a checkpoint is unavailable, you can start without it.

If the connection drops during a write, refresh the list before trying again. Each disk can hold up to five named snapshots. The farm will not overwrite a name. An interrupted write may reserve a name and a slot without appearing in the list of ready snapshots.

The node must advertise `androidSnapshots`. Use the trusted built-in registry and an image labeled `remote-device-farm.persistence=avd-v1` and `remote-device-farm.snapshots=avd-snapshots-v1`. Rebuild the relevant Android images after upgrading the agent. Existing saved disks stay pinned to their original image.

Snapshots cannot be combined with privileged launch or with `-wipe-data`, `-no-snapshot*`, `-change-language` or `-change-country`. A changed ADB key or an incompatible graphics configuration prevents an old snapshot from loading. Boot the saved disk normally, remove the incompatible snapshots and restart before creating new ones.

## 4. Run an Android command

```sh
curl -fsS \
  -H "Authorization: Bearer $RDF_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"argv":["shell","getprop","ro.build.version.release"]}' \
  "$RDF_URL/api/sessions/$SESSION_ID/adb" | jq
```

Look for `stdout`, `stderr` and `exitCode` in the response. Pass an array of arguments without the leading `adb`. The agent checks each command against its policy and executes it on the selected device.

## 5. Install an APK and read the log

```sh
curl -fsS -H "Authorization: Bearer $RDF_TOKEN" \
  -F 'file=@app-debug.apk' \
  "$RDF_URL/api/sessions/$SESSION_ID/files" | jq

curl -fsS -H "Authorization: Bearer $RDF_TOKEN" \
  "$RDF_URL/api/sessions/$SESSION_ID/logcat?lines=200" | jq
```

The `/files` endpoint accepts one file of up to 50 MiB. For larger packages or a reusable APK library, use `/api/apps` and `/api/sessions/:id/apps/install`.

## 6. Release the device

This example uses a temporary session. Copy any screenshots, recordings and logs you want to keep before stopping it. If you need the disk again, first read [how to confirm that the session should be saved](../guides/virtual-phones.md).

```sh
curl -fsS -X DELETE -H "Authorization: Bearer $RDF_TOKEN" \
  "$RDF_URL/api/sessions/$SESSION_ID" | jq
```

A `202` response with `{ "ok": true, "accepted": true, "released": false }` means that shutdown and cleanup will continue in the background. The session remains in `stopping` and occupies a slot until cleanup is confirmed. A subsequent request for that session will then return `404`.

## CI helper

[scripts/rdf.sh](../../../scripts/rdf.sh) runs in Bash and requires `curl` and `jq`. To connect over ADB, also install `adb` and GNU `timeout`. On macOS, use `gtimeout` from coreutils. The helper submits a request to the queue so that the server can choose an available node with the right profile, architecture and resources.

```sh
export RDF_PROFILE='android-30'
export RDF_STATE_FILE="$PWD/.rdf-session-$CI_JOB_ID"
# Optionally restrict the request to a specific node.
# export RDF_HOST='agent-1'
# Use the public key ID from your account.
export RDF_ADB_KEY_ID='33333333-3333-4333-8333-333333333333'

bash scripts/rdf.sh create
bash scripts/rdf.sh wait 900
address="$(bash scripts/rdf.sh connect 60)"
adb -s "$address" shell getprop ro.build.version.release
bash scripts/rdf.sh logs 200
bash scripts/rdf.sh release 180
```

Instead of `RDF_PROFILE`, you can describe the [device requirements](#select-a-device-by-its-properties) with variables such as `RDF_ANDROID=14`, `RDF_API=34`, `RDF_DEVICE_TYPE=tv`, `RDF_FORM=tablet`, `RDF_FLAVOR=google_apis` and `RDF_ABI=x86_64`. Choose the combination that matches your test. Do not mix selectors with a profile ID.

`CI_JOB_ID` is the unique ID of the job. For a manual run, choose a unique state file name. The `create` command prints `queue:<id>`. When a session is assigned, `wait` updates the same file. Read it as JSON. The CLI can also open older files containing just the session UUID.

Set `RDF_ADB_KEY_ID` to select a key for this session. Otherwise the queue remembers the account's default key at the time of the request. Make sure the local ADB server already has the private key. The CLI leaves shared ADB servers running. See [setting up a key](../guides/sessions.md#add-a-key-once).

### Run a command with automatic release

```sh
bash scripts/rdf.sh run -- bash -c '
  adb -s "$ANDROID_SERIAL" install -r app-debug.apk
  ./gradlew connectedDebugAndroidTest --no-daemon
'
```

`run` submits a request, waits for a device, connects ADB and passes `ANDROID_SERIAL`, `RDF_SESSION` and `RDF_STATE_FILE` to the child command. When that command finishes, the CLI releases the session. If you did not specify a state file, the CLI creates a unique temporary file and prints its path before starting. Set an explicit path to share the file across CI steps.

By default, the lease lasts for 120 seconds and the CLI renews it every 30 seconds. If renewal fails, the CLI stops the test command and starts releasing the device. If the process disappears, renewals stop and the server begins cleanup after the lease expires. An offline node keeps the slot reserved until the agent confirms cleanup.

The CLI preserves the test exit code. If the tests pass but the farm cannot confirm release, the command fails. Collect logs and artifacts before the child command exits. For example, run `bash scripts/rdf.sh logs 2000 > logcat.txt` inside that command.

| Variable | Default | What it controls |
| --- | --- | --- |
| `RDF_PROFILE` | `android-30` | The profile ID |
| `RDF_HOST` | Unset | Restricts the request to one node |
| `RDF_ADB_KEY_ID` | Account default | Selects one of your ADB keys |
| `RDF_GPU_MODE` | Profile setting | Choose `software` or `nvidia`. The accelerated option uses NVIDIA or DRI as supported by the node. You can keep the same profile. |
| `RDF_DISK_GB` | Profile setting | Android storage from 2 GiB up to the profile limit, at most 128 GiB |
| `RDF_SD_CARD_MB` | Profile setting | Set `0` to disable the SD card or choose 128–32768 MiB within the profile limit |
| `RDF_EMULATOR_PARAMS` | Additional profile arguments | Replaces the extra Android Emulator arguments. An empty string clears them. |
| `RDF_PRIVILEGED` | Unset | Leave unset. The standard agent does not support privileged emulator containers. |
| `RDF_STATE_FILE` | `.rdf-session` or a unique temporary file for `run` | Stores the request and session for recovery |
| `RDF_START_TIMEOUT_SECONDS` | `900` | How long `run` waits for the queue and startup |
| `RDF_CONNECT_TIMEOUT_SECONDS` | `60` | Time to connect and authorize ADB in `run` |
| `RDF_RELEASE_TIMEOUT_SECONDS` | `180` | How long `run` waits for cleanup |
| `RDF_POLL_SECONDS` | `2` | Interval between queue, ADB and release checks, bounded by the operation deadline |
| `RDF_HTTP_TIMEOUT_SECONDS` | `60` | Maximum time for one HTTP request, capped at the time left |
| `RDF_LEASE_TTL_SECONDS` | `120` for `run`, unset for `create` | Lease duration without renewal, from 30 to 3600 seconds |
| `RDF_KEEPALIVE_SECONDS` | `30` | Renewal interval in `run`. It must be shorter than the lease. |

Enter timeouts and intervals as whole seconds from 1 to 86400 with no leading zeros. The lease has the narrower range shown in the table. The CLI checks these settings before `run` submits a request. Polling does not extend an operation's deadline.

### Storage, SD card and emulator arguments

These settings apply to a single launch and leave the profile unchanged. You can use them in the web interface or in integrations built on `rdf.sh`, including Maestro, Appium, Jenkins, TeamCity, GitHub Actions and GitLab CI.

```bash
export RDF_DISK_GB=16
export RDF_SD_CARD_MB=1024
export RDF_EMULATOR_PARAMS='-no-snapshot -no-boot-anim -change-language ru -change-country RU'
bash scripts/rdf.sh run -- bash ci/android-tests.sh
```

`RDF_DISK_GB` sets the Android partition size in **GiB** for apps and data. It supplies the emulator's `-partition-size` argument. It does not reserve space on the node or impose a Docker disk quota. Android reports less free space because the file system and system data occupy part of the partition. Specify the SD card separately in **MiB**, so `1024` means 1 GiB.

The profile limits internal storage to `diskMaxGb`, falling back to `diskGb`. For the SD card, it uses `sdcardMaxGb` or `sdcardGb`. If neither is set, the card is disabled. The example above needs a profile that allows 16 GiB of internal storage and a 1 GiB card. Exceeding either limit returns `409 storage_out_of_range`.

Unset the variables to restore the profile defaults.

```bash
unset RDF_DISK_GB RDF_SD_CARD_MB RDF_EMULATOR_PARAMS
```

To disable the card explicitly, set `RDF_SD_CARD_MB=0`. To clear extra profile arguments, set `RDF_EMULATOR_PARAMS=''`. An empty value has a different effect from leaving the variable unset. The CLI continues to use the profile's CPU and memory settings for the container and Android.

For `POST /api/sessions` and `POST /api/queue`, put the options in a nested object.

```json
{
  "profileId": "android-30",
  "gpuMode": "software",
  "launchOptions": {
    "diskGb": 16,
    "sdCardMb": 1024,
    "emulatorParams": "-no-snapshot -no-boot-anim -change-language ru -change-country RU"
  }
}
```

The API also accepts `diskGb` and `sdcardGb` at the top level, both in whole GiB. Setting `sdcardGb: 0` disables the card. A top-level `sdcardGb: 1` is equivalent to `launchOptions.sdCardMb: 1024`. Use one form. If you send both, the values must match or the server returns `400`. Profile limits apply in either case. The CLI uses the nested form.

Add `hostId` for `POST /api/sessions`. The queue can select a node automatically. An unknown field under `launchOptions`, an invalid size or a prohibited argument returns `400 invalid_launch_options`. These options apply only to emulators. They leave USB devices unchanged. The CLI checks sizes and string length before submitting. The server and agent validate the arguments.

The queue and the recovery file retain the original options. When a request is retried using that file, changes to environment variables have no effect. Release the session and submit a new request to change its settings.

#### Display resolution, DPI and stream size

In **New session**, select an Android image and expand **Screen** in the launch options. When testing your app's layout, set the width, height and pixel density. These values change the screen that the app sees. The image still determines the Android version and the preinstalled software.

For an API request, include `"display": {"width": 1080, "height": 2400, "dpi": 420}` under `launchOptions`. Use whole numbers from 320 to 4096 pixels per side and from 120 to 640 DPI. Check `displayDefaults` on the profile and `metrics.androidCustomDisplay` on the node. If the agent does not support custom displays, you will get `409 display_unavailable`.

To reduce the streaming load while keeping the Android display unchanged, set `launchOptions.streamMaxSize`. For example, `1280` caps the longer side of a scrcpy frame at 1280 pixels. Choose `720`, `960`, `1280`, `1600`, `1920` or `2400`, or request native size with `0`. Omit the field to let the agent choose automatically.

Older scripts can still use `launchOptions.model` for a preset combination of resolution and DPI. These presets do not install a manufacturer's firmware. Use either `model` or `display`.

| `launchOptions.model` | Form | Display | DPI |
| --- | --- | --- | --- |
| `phone-hd` | Phone | 720×1600 | 320 |
| `phone-fhd` | Phone | 1080×2400 | 420 |
| `phone-qhd` | Phone | 1440×3200 | 560 |

Look for `hardwareModels` in the selected profile from `GET /api/profiles?form=phone`. The field is available on phone profiles with `deviceType=mobile` and an image from the `rdf-emulator` repository. You need `sessions.configure`, or `sessions.launchOptions` plus permission to override this profile. Make sure the node reports `metrics.androidHardwareModels=true` in `GET /api/hosts`. The agent also checks the `emulator-v1` contract and system image type before creating the container.

This `POST /api/queue` example selects an Android release and image flavor.

```json
{
  "profile": { "android": "16", "form": "phone", "flavor": "google_apis", "abi": "x86_64" },
  "launchOptions": { "model": "phone-qhd" }
}
```

To select a specific image, send its `profileId` instead of a `profile` object. For `POST /api/sessions` also give a `hostId`. When using `POST /api/virtual-devices`, place `name` and `profileId` at the top level. You may include `display` or `model` there as well. The setting persists across launches. A persistent disk also requires `persistent: true` and `hostId`.

An unknown or incompatible model returns `400 invalid_launch_options`. If no profile matches, the server returns `404 no_matching_profile`. A node without preset support returns `409 hardware_unavailable`. Omit the preset for older agents and unsupported third-party images.

#### Allowed emulator arguments

A string of up to 500 characters **replaces all** additional profile arguments. Separate arguments with spaces. Omit quotes and shell expressions, and use each argument only once.

| Argument | Meaning or accepted values |
| --- | --- |
| `-no-snapshot`, `-no-snapshot-load`, `-no-snapshot-save` | Control snapshot loading and saving without a value |
| `-no-boot-anim`, `-wipe-data`, `-no-window` | Disable boot animation, wipe data or hide the emulator window |
| `-no-audio` / `-noaudio`, `-no-cache` / `-nocache` | Disable audio or cache |
| `-show-kernel`, `-verbose` | Add diagnostic output |
| `-no-metrics` | Disable emulator metrics |
| `-timezone` | A time zone such as `Europe/London` |
| `-change-language`, `-change-country` | A two- or three-letter language code and a two-letter country code, such as `en` and `GB` |
| `-netdelay` | `none`, `gsm`, `hscsd`, `gprs`, `edge`, `umts`, `hsdpa`, `lte`, `evdo` or 0–60000 milliseconds. For a range of 100 to 300 ms, use `100:300`. |
| `-netspeed` | `full`, a named network mode above or 1–1000000 kbit/s. Use `1024:2048` for separate upload and download speeds. |
| `-camera-front`, `-camera-back` | `emulated`, `none` or `environment` |
| `-screen` | `touch`, `multi-touch` or `no-touch` |

The farm accepts only the options listed here. See the [Android Emulator command reference](https://developer.android.com/studio/run/emulator-commandline) for details.

#### Container privileges

The standard agent launches emulator containers without `--privileged`. Omit `launchOptions.privileged` and leave `RDF_PRIVILEGED` unset. The server rejects the request if you lack permission or the node does not advertise support.

The farm does not accept host directory mounts, QEMU passthrough or arbitrary `docker run` commands. Use the storage fields for disks and `gpuMode` for graphics. An administrator can set `containerEnv` in the profile.

### Recover an interrupted request or release

The CLI writes the state file **before** sending a request. If the outcome is unknown, `wait` and `release` retry with the original idempotency key to avoid creating a second session.

After `202`, `release` waits for the session to disappear. If the network fails or a timeout expires, it keeps the file. Retry with the same `RDF_URL`, account and `RDF_STATE_FILE`.

```sh
bash scripts/rdf.sh release 180
```

Give parallel jobs separate state files and isolated ADB environments. The CLI locks the state file to prevent concurrent changes. A process killed with `SIGKILL` may leave a `<RDF_STATE_FILE>.lock` directory. Remove the lock only after confirming that its owner has exited.

See the recipes for [GitHub Actions](../ci/github-actions.md), [GitLab CI](../ci/gitlab-ci.md), [Maestro](../ci/maestro.md), [Appium](../ci/appium.md), [Jenkins](../ci/jenkins.md) and [TeamCity](../ci/teamcity.md).

## Proxy-only networking

New sessions and queue requests inherit the profile network when the client omits both proxy fields. Set `defaultNetwork` in `POST /api/admin/profiles` or `PATCH /api/admin/profiles/{id}` to `"direct"`, `"offline"` or `{"presetId":"<UUID>"}`. To request direct access for one launch, pass `launchOptions.proxyOnly: false` without `proxy`. Changing the default for a launch requires permission to override launch options.

Pass `launchOptions.proxyOnly: true` to start offline, or `launchOptions.proxy` to select an HTTP or SOCKS5 proxy. The [emulator proxy guide](../guides/emulator-proxy.md) covers authentication, presets and changing or clearing the route in a running session.

## Select a device by its properties

To let the server choose a profile, send a `profile` object instead of `profileId`. The server considers enabled profiles available to your account, preferring recommended profiles and then the newest API.

| Field | Accepted values |
|---|---|
| `android` | Android release, for example `"14"` or `"12L"` |
| `api` | API level such as `34` |
| `deviceType` | `mobile`, `tv`, `automotive`, `wear` or `desktop` |
| `form` | `phone` or `tablet` for `mobile` only |
| `flavor` | `aosp` for stock Android, `google_apis` for Google services or `google_play` for the Play Store |
| `abi` | `x86_64`, `x86` or `arm64-v8a` |

```sh
# Queue Android TV 14 with Google Play and let the server choose the node.
curl -fsS -H "Authorization: Bearer $RDF_TOKEN" -H 'Content-Type: application/json' \
  --data '{"profile": {"android": "14", "deviceType": "tv", "flavor": "google_play"}, "leaseTtlSeconds": 120}' \
  "$RDF_URL/api/queue" | jq '{id, profileId, state}'

# Use a tablet with stock AOSP on a specific node.
curl -fsS -H "Authorization: Bearer $RDF_TOKEN" -H 'Content-Type: application/json' \
  --data '{"hostId": "agent-1", "profile": {"form": "tablet", "flavor": "aosp"}}' \
  "$RDF_URL/api/sessions" | jq '.session | {id, profileId}'

# List the matching profiles.
curl -fsS -H "Authorization: Bearer $RDF_TOKEN" \
  "$RDF_URL/api/profiles?deviceType=automotive&flavor=google_play" | jq '.profiles[] | {id, name}'
```

Provide either `profileId` or `profile`. If no profile matches, the server returns `404 no_matching_profile`. An unknown field or invalid value returns `400 invalid_profile_selector`. The response includes the selected `profileId`. Use it in subsequent requests if you want to keep that choice.

## Node selection and queue

In CI, submit your request to the queue so that the server can find a compatible node. Include `hostId` only when a specific node is required.

```sh
REQUEST_KEY="ci-$(openssl rand -hex 16)"
QUEUE_ID=$(curl -fsS \
  -H "Authorization: Bearer $RDF_TOKEN" \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $REQUEST_KEY" \
  --data "$(jq -n --arg profile "$RDF_PROFILE" \
    '{profileId: $profile, label: "CI check", leaseTtlSeconds: 120}')" \
  "$RDF_URL/api/queue" | jq -er '.id')

curl -fsS -H "Authorization: Bearer $RDF_TOKEN" \
  "$RDF_URL/api/queue/$QUEUE_ID" | jq
```

Save `REQUEST_KEY` before sending the request. If the response is lost, resend **the same request with the same key**. The server returns the original entry without taking a second slot. Generate a fresh key for a new run. Keys are scoped to the account, even across different tokens owned by that account.

| `state` | Next step |
| --- | --- |
| `waiting` | Wait for a compatible node to free up. Check `position` for an approximate place in the queue. |
| `assigning` | Wait for assignment to finish. A `sessionId` exists, but the session itself may not be visible yet. |
| `assigned` | Poll `GET /api/sessions/:sessionId` until the state is `running`. |
| `cancelled` | Check `error.code` for the reason if one is present. |
| `expired` | Submit a new request if you still need a device. |

An individual queue entry remains available after assignment and cleanup. After release it reports `sessionState: "released"` with the original `sessionId`. The general `GET /api/queue` list contains only pending requests.

The queue remembers the selected `adbKeyId`. Supply a public key ID from your account or omit the field to use your current default key. Set it to `null` to use your farm-generated personal key if one exists. If you delete the selected public key while the request is waiting, the request is cancelled with `adb_key_not_found`.

Setting `leaseTtlSeconds: 120` starts a CI lease at assignment. Renew it through `POST /api/sessions/:id/keepalive`, for example every 30 seconds. Time in the queue does not count toward the lease. If the runner disappears, the server starts cleanup after expiry. In a custom client, renew well before the lease ends and check each response.

To cancel a request that is still waiting, run the following command.

```sh
curl -sS -X DELETE -H "Authorization: Bearer $RDF_TOKEN" \
  "$RDF_URL/api/queue/$QUEUE_ID" | jq
```

A `200` confirms cancellation or that the wait has already ended. If assignment has begun, the server returns `409` with `error.code: "queue_already_assigned"` and `entry.sessionId`. Keep polling the entry until assignment finishes, then release the session. **A session lookup that returns `404` during `assigning` is inconclusive.** The server may still be creating the session.

## If a CI runner disappears

For automated runs, include `leaseTtlSeconds` in a queue or session creation request. Choose a value from 30 to 3600 seconds, for example `120`. The session response includes `leaseTtlSeconds` and `leaseExpiresAt`.

For a 120-second lease, renew it every 30 seconds as the owner through `POST /api/sessions/:id/keepalive`, including while Android boots. The CLI handles this automatically in `run`. Each successful renewal resets the clock. Once a lease expires, the server returns `409 session_lease_expired` and the lease cannot be revived.

Keeping ADB open or sending commands does not renew a CI lease. The server normally starts shutdown within 15 seconds of expiry on its next check. The slot stays occupied until the agent confirms cleanup. If the node is offline, cleanup resumes when it reconnects.

Without `leaseTtlSeconds`, the usual idle and maximum duration settings apply. Both are unlimited by default. Use `run` with lease renewal for CI.

## Troubleshooting API errors

The server returns a structured error that includes a machine-readable code.

```json
{"error":{"code":"no_free_slots","message":"..."}}
```

| HTTP | What to check |
| --- | --- |
| `400` | Request fields and allowed command arguments |
| `401` | Whether the token is present, expired or revoked |
| `403` | Account permissions and restrictions on the operation |
| `404` | The ID, access to the object and whether the session has ended |
| `409` | Device state, slot availability or conflicting settings. Check `error.code`. |

The [OpenAPI document](../../api/openapi.yaml) describes HTTP routes used by the server and web interface, including parameters, request bodies, responses, cookies and bearer authentication. The `x-permission` field gives the main permission. The server also checks ownership, session state, profile and node limits, and the specific image operation. [WebSocket transports](../device-transports.md) are documented separately.

Automated checks compare routes, permissions and payloads against the specification. See [running API and interface checks](../development.md#api-and-interface-checks).
