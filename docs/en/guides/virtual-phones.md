# Saved Android sessions

Start Android from **Sessions**. If the image supports saving, you can keep your apps, settings and files for the next run when you end the session.

## Decide what to keep at shutdown

- **Save session** releases the slot after shutdown. The card stays in **My sessions** with the status **Stopped**. Click **Launch** to resume on the same node.
- **End and delete data** erases the disk and SD card after confirmation. A new temporary session disappears. If an API-created ID remains, its card shows **No saved data**.
- **Cancel** leaves the session open.

If the session ends without an explicit decision, for example after a timeout, the farm removes temporary data and keeps previously saved disks. An incompatible image can only end a temporary session without saving. To check support before installing anything, open the end-session dialog, look for **Save session**, then click **Cancel**.

## Start again

[Enable Quick Boot and snapshots](boot-and-snapshots.md) when creating the session if you want faster restarts or the ability to return to a checkpoint. A cold boot of a saved session still uses its existing disk.

## Disk usage

In **My sessions**, the card of a stopped session shows the last measurement time and the space used on its node. The total already includes the SD card, snapshots and Quick Boot cache. Disk files grow as Android writes to them, so the space used can be smaller than the configured capacity.

When you first open the list after shutdown, the agent measures allocated disk blocks in the background. It uses its own local image, mounts the idle volume read-only and has no network access during the check. To enable measurements, update the server and both agent processes. You can keep the existing Android images. If no measurement is available, the size remains unknown. Starting or deleting a session takes priority over measuring it.

In `GET /api/virtual-devices`, the `storage` object includes total `usedBytes`, `snapshotBytes` including `quickBootBytes`, and the timestamp `measuredAt`. All sizes are in bytes. Owners with control and session creation permissions can also see the snapshot directories. Incomplete writes may occupy space without being recoverable. For a running emulator, `GET /api/sessions/{id}/snapshots` lists usable snapshots and maps names to measured sizes under `snapshotSizes` when available.

## Screen resolution and density

In **New session**, choose a profile with the required Android version and image. Open **Launch options → Screen**. Phone and tablet profiles using the farm's standard image allow display changes when the profile policy permits them.

| Field | Allowed values |
| --- | --- |
| Width and height | Whole numbers from 320 to 4096 pixels per side |
| Density | A whole number from 120 to 640 DPI |

For example, to test a landscape layout, enter a width of 2400, a height of 1080 and a density of 420 DPI. Changing the resolution of a phone keeps its device type set to phone.

**Reset display settings** restores the profile values. If an older agent lacks display support, reset these values or upgrade the agent. The profile remains unchanged. Queue requests and saved session restarts retain the selected settings.

## Requirements for saving

The node that runs the emulator also stores its disk. Choose a node yourself or let the farm select one. Check these settings before the first launch.

1. Update the Linux agent together with `agent-control`. Enable the built-in registry in `builtin` mode. Its address and port must match the agent controller's settings.
2. Build an image with the labels `remote-device-farm.contract=emulator-v1` and `remote-device-farm.persistence=avd-v1`. The agent checks them after downloading the image.
3. Set the profile to use the built-in registry's `rdf-emulator` repository and pin the image by digest. A local installation might use `localhost:5000/rdf-emulator@sha256:…`.
4. Leave `containerEnv` empty and remove `-wipe-data` from the launch arguments. Apply these settings before creating the session.

If the profile still references an older build and the device has never booted, update the image and create a new session. Keep any disks that contain data you need.

## Control a saved session over REST

For automation, the `virtual-devices` resource provides a stable ID. **My sessions** includes stopped devices with no disk, including those created through the API. Clicking **Launch** on such a card starts a clean device under the same ID. To free the associated profile, click **Delete** and confirm removal of the card. Its ID cannot be reused. Every launch has a new session ID and its own current ADB endpoint.

Authenticate each request. You can act only on devices you own. See [OpenAPI](../../api/openapi.yaml) for request and response fields.

| Method and path | Action |
| --- | --- |
| `POST /api/virtual-devices` | Create a stopped device. Requires `sessions.create`, `sessions.view` and access to the profile. |
| `GET /api/virtual-devices` | List your devices, including stopped ones. |
| `GET /api/virtual-devices/{id}` | Read the state, active session and ADB address if authorized. |
| `POST /api/virtual-devices/{id}/start` | Request a launch through the shared queue. |
| `POST /api/virtual-devices/{id}/stop` | Cancel a pending launch or stop a session. Requires `sessions.stop` and `sessions.view`. |
| `DELETE /api/virtual-devices/{id}` | Delete a stopped device. For a saved disk, send its device ID as `confirmId` and the last confirmed `requestId` as `expectedRequestId` in the JSON body. Use `null` before the first launch. |

If someone started the device after you confirmed deletion, the server returns HTTP 409. Read the card again and request fresh confirmation. If the response was lost, retry the original request with the original `expectedRequestId`. The `/stop` route accepts only an optional `expectedRequestId` for cancelling a launch. Sending `dataAction` there returns HTTP 400 and leaves the session open.

To avoid starting a device with outdated information, send the last known `requestId` as `expectedRequestId` in `POST /api/virtual-devices/{id}/start`. Use `null` before the first launch. A mismatch returns HTTP 409. Reuse the initial `Idempotency-Key` when retrying the same operation.

Send `saveOnStop: true` in `POST /api/sessions`, `POST /api/queue` or `POST /api/virtual-devices/{id}/start` to request the option to keep data at shutdown. Check `diskMode` on the running session. The value is `temporary` or `saved`. If this field is missing, saving is unavailable. To confirm that choice, send `DELETE /api/sessions/{sessionId}` with the JSON body `{"dataAction":"save","confirmId":"<sessionId>"}`. To erase the data, use `"discard"` with the same current session ID.

Also send the header `X-RDF-Session-Action` with the matching value `save` or `discard`. If a proxy drops the body or the values disagree, the server returns HTTP 400 and keeps the session active. A legacy request without the header and without a body still ends the session and removes temporary data. Once the server accepts one decision it rejects the opposite one. Wait for shutdown to finish before starting again.

### Set the display through the API

For a direct launch through `POST /api/sessions` or a queued launch through `POST /api/queue`, supply all three numbers under `launchOptions.display`. Include the following fragment in your request.

```json
{
  "launchOptions": {
    "display": { "width": 1080, "height": 2400, "dpi": 420 }
  }
}
```

To create a stopped device with `POST /api/virtual-devices`, put `display` at the top level. This example includes a local persistent disk.

```json
{
  "name": "QA checkout",
  "profileId": "android-36-google",
  "hostId": "android-lab-01",
  "display": { "width": 1440, "height": 3200, "dpi": 560 },
  "persistent": true
}
```

Older requests using `model` still work. The values `phone-hd`, `phone-fhd` and `phone-qhd` select preset phone displays. The server rejects a request containing both `model` and `display`. Omitting both uses the profile defaults.

### Start a device and check its state

Use a unique `Idempotency-Key` at creation. Reuse it only for the same operation with the same parameters. Generate a new key for each launch. The server keeps creation keys until device deletion and launch keys with their queue entries, usually for seven days after resolution. Avoid replaying an old signal beyond that retention period. On a key conflict, read the device state again.

After HTTP 202, poll the device with a deadline. The state `queued` means the request is waiting for a slot and `starting` means the node is preparing the device. Match `requestId` to your request and wait for `running` with the corresponding `sessionId`. If the device returns to `off`, check `errorCode`, `queueState` and the logs. Wait for `off` after stopping. If the agent is unavailable, the server keeps the slot reserved until it can confirm the state. Starting during shutdown returns HTTP 409.

The `adbAddress` field appears only when the owner has active ADB access and `sessions.adb`, the node is connected and the session is running. Choose a key in [ADB settings](sessions.md#add-a-key-once) before launch. The address can change. After shutdown the farm revokes access and may immediately allocate that port to someone else. Never test revocation by connecting to another user's session.

The following example requires Python 3, a personal token file and Android Platform Tools on the client. It creates a temporary device, waits for `running`, verifies the broker host against the expected name, runs `adb connect` and checks boot completion. On exit it disconnects the client and deletes its own test device. To control an existing device from an external system, use `start`, `GET` and `stop`.

```sh
python3 scripts/check-android-adb.py \
  --url https://farm.test:8443 --ca-file /run/secrets/pilot-ca.pem \
  --token-file /run/secrets/pilot-token --host android-lab-01 \
  --profile android-36-google --adb-host farm.test
```

## Protect data during upgrades

- Each `rdf-avd-<UUID>` disk belongs to one owner on one node. During shutdown the agent sends SIGTERM and waits for completion. If shutdown fails, check free space, labels and Docker state on that node. Leave the lock in place.
- The farm prevents deletion of a linked profile, node or owner account. This protection also covers temporary sessions that can still be saved. Use a separate profile to change disk geometry, Android version or AVD resources. Updating the catalog keeps existing disks on their pinned image digest. Registry cleanup also considers stopped devices.
- If the state is `deleting`, retry the confirmed deletion after reconnecting. A lost response does not permit a new launch. Disk deletion is irreversible. The farm does not automatically migrate, replicate or back up local disks.
- Before an upgrade, pause new requests, wait for slots to be released and [back up the server](../deployment/server.md). Separately take consistent copies of stopped volumes with their labels. Record the revision, settings, digests and node IDs. Test recovery on an isolated installation.
- Upgrade the server and apply all migrations from the same release. Migrations 067 and 069 cover saved sessions and 070 covers disk usage. Then upgrade both Android agent processes before enabling the new images and interface. Check registration, startup, ADB, saving and release with two test profiles.
- For rollback, pause new launches, wait for cleanup and preserve the current data. Restore a consistent set of server, database, registry, agent and volume versions. Older servers may ignore pinned images. Keep automatic cleanup off until you verify the dependencies. Never delete migration records manually.

Continue with the [pilot procedure](../validation/android-pilot.md), [persistence checks](../validation/android-persistence.md) or [scaling guide](node-scaling.md).
