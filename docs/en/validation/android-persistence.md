# Verify Android session persistence and recovery

`scripts/check-android-persistence.py` checks whether an installed app, a system setting and a file survive shutdown and restart. On the same node, it verifies that a temporary session loses those changes when released. Each mode gets a separate test device with a random name. The script leaves existing devices and library APKs alone.

## Prepare the environment

1. Reserve a Linux test node with KVM, Docker and at least one free slot. Upgrade the server, agent and `agent-control` together. Give the test user equal access to two phone profiles running different Android releases.
2. Rebuild the images from the current `agent/emulator-image` directory. Confirm the labels `remote-device-farm.contract=emulator-v1` and `remote-device-farm.persistence=avd-v1`. A saved disk requires an image pinned by digest in the built-in registry. Leave `containerEnv` empty and omit `-wipe-data`.
3. On the file system that holds Docker volumes, allow at least the data partition size plus the SD card size plus 1 GiB for the first boot. Restarts require at least 1 GiB free. The check reserves no space, so also allow for growth and other writes on the node.
4. Upload a test APK to the test user's personal library. It must install on both releases and its package must be absent from both original images. Find its UUID through `GET /api/apps`.
5. Create a personal test token with `sessions.view`, `sessions.create`, `sessions.stop`, `sessions.files` and `sessions.console`. Keep it in an owner-only file. The script uses the session ADB command API and requires no published port. Test external `adb connect` separately.

## Run the test

Use Python 3 with its standard library. Supply the actual farm URL and test profile, node and app IDs. For a certificate issued by a publicly trusted authority, omit `--ca-file`.

```sh
python3 scripts/check-android-persistence.py \
  --url https://farm.example.org:8443 \
  --ca-file /secure/farm-ca.pem \
  --token-file /secure/rdf-test-token \
  --host agent-1 --profiles android-34-phone android-35-phone \
  --app-id "$RDF_TEST_APP_ID" --package org.example.acceptance \
  --cycles 2 --timeout 900
```

To check the decision at shutdown, add `--save-on-stop`. With `--cycles 2` this produces six launches, three per profile. Use a server and images that support choosing at shutdown. The check fails if the server does not report the expected `diskMode`. Run both variants for a complete acceptance test.

Without that flag, the default test performs ten sequential launches. For each Android release, it creates one persistent device with two restarts and one temporary device with one restart. The `--cycles` range is 2–20 restarts. In `--save-on-stop` mode the final restart always checks cleanup. Use `--timeout` to wait 30–3600 seconds for `running` or `off`. Server requests have separate deadlines.

## What counts as a pass

1. Each test device keeps its stable ID and receives a new session ID on every launch. The reported Android version and API level match in both modes of each profile, and the two profiles actually run different releases.
2. On the first boot, the script verifies that the package and test markers are absent. It writes a unique file to `/data/local/tmp`, changes `screen_off_timeout` and installs the APK, then immediately checks all three results.
3. In the default test, every restart of the persistent device preserves all three markers. Restarting the temporary device removes all three.
4. After stopping, the API reports `off` without an active session or ADB address. The server confirms deletion of each test device. The final JSON contains `"passed": true` and results for both profiles. Keep the report, server and agent revisions, image digests and sanitized node settings. Exclude passwords and tokens.

### Additional checks with `--save-on-stop`

1. Each profile starts with a temporary device. Every `POST /api/virtual-devices/{id}/start` includes `{"saveOnStop":true}`. The first launch reports `diskMode: temporary`. After checking the APK, setting and file, the script calls `DELETE /api/sessions/{sessionId}` with `{"dataAction":"save","confirmId":"<sessionId>"}` and waits for `off` with `persistent: true`.
2. An attempt to delete the saved device using the previous `expectedRequestId` returns HTTP 409. Before the first launch that previous value was `null`. On the following launch with `diskMode: saved`, the script expects HTTP 400 for both `POST /api/virtual-devices/{id}/stop` with `dataAction` and `DELETE /api/sessions/{sessionId}` with a stale `confirmId`. The same session must remain `running` after each rejection.
3. Verify that the restart preserved all three markers. For more than two cycles the script repeats the save. On the penultimate run, it sends `DELETE /api/sessions/{sessionId}` with `{"dataAction":"discard","confirmId":"<sessionId>"}` and waits for `off` with `persistent: false`. The final launch reports `diskMode: temporary` with the package, setting marker and file all absent. The script discards that disk too.
4. For each release, the JSON includes `savedRestarts`, the number of restarts with saved data, plus `cleanRestarts: 1` and `staleConfirmationsRejected: true`.

### If the test stops unexpectedly

The script exits with a nonzero status and tries to clean up only its own test device. It checks the ID, name, node, profile and latest request it submitted. It stops touching the device if the request changed. Find the name and ID in stderr.

If connectivity failed or identifiers disagree, locate the `rdf-check-…` name from stderr in the device list. Confirm that it is your test device and wait for `off`. If necessary, retry API deletion with `{"confirmId":"<device ID>","expectedRequestId":"<last verified requestId>"}`. Before any launch, use `expectedRequestId: null`. Never confirm an unfamiliar launch. If the device is `deleting`, repeat the same request after the node reconnects. Leave the volume intact.

## Verify session recovery

Use a dedicated node with no other leases, builds or queued requests. Before restarting a shared server, check the entire farm for other users' jobs and devices. Pause new requests for each fault simulation and recheck occupancy. Verify the database and configuration backup. Android disks are separate and reside on the nodes. Use a disposable test disk.

### Distinguish a reconnect from a fresh Android boot

1. Create a session that can be saved. Install the test APK, write a random string to a file in Android and change `screen_off_timeout`. Record the file contents, package, setting, display dimensions and DPI. Run `sync`, save the session and wait for `off`.
2. Launch the same saved session. Check the saved ID, volume and image digest. Every new launch has a different active lease ID. Record this ID, container ID, occupied slot index and the output of `adb shell cat /proc/sys/kernel/random/boot_id`.
3. Introduce one fault at a time. Measure how long it takes for `adb shell getprop sys.boot_completed` to return `1` through the farm API. After recovery, recheck all markers and capture a screenshot. For continuity, also require the same lease, container, `boot_id` and slot. Check that this is the only container attached to the disk.
4. Save and stop the test session. Verify its latest request before deleting your own stopped test device. Confirm that the slot has been released and the test volume removed. Restore the original node admission policy even if a test failed.

| Scenario | Pass criterion |
| --- | --- |
| Server restart while Android is running | The agent registers again. An ADB command succeeds without rebooting Android. |
| Connection loss | On the test system, pause only the I/O agent with an independent resume timer on the node. Wait for `offline`. The slot stays occupied and commands are rejected. After resuming, verify the original lease. |
| I/O agent restart | Test restarting the existing container and recreating it from the same image separately. Compare the interface MAC seen by the kernel with the agent's policy. A successful boot from disk does not count as uninterrupted operation. |
| Service restarts while the device is `off` | After each operation there is no lease, ADB address or occupied slot. The original volume remains unattached. On the next boot the installed app starts and all markers match. |

**Previous test on Docker Engine 29.1.3, API 1.52.** Before the fix, restarting the I/O agent assigned a new MAC to the management interface in the kernel. A `management endpoint` check then stopped Android twice. After the fix, testers restarted the agent before the first save, twice after resuming from the saved disk and separately restarted `agent-control`. Each time the lease, container, `boot_id`, disk and slot remained intact. Only the I/O agent's management network attachment changed. Checks covered the kernel MAC, bridge isolation, rejection of an incorrect MAC, ADB, screenshots, the app, file, setting, resolution and DPI. Remote control was interrupted while the agent restarted.

Before planned maintenance, allow sessions to save and stop. After a failure, check the recovery log, original node, owner, volume and pinned image. With the device `off`, confirm that the volume is idle before restarting through the panel. Stop recovery if the node state is unknown, the disk is missing or ownership conflicts. Never create an empty replacement volume under the old name. Keep [management network verification](../deployment/agent.md#management-network-compatibility) enabled.

### What happens after a failure

A disconnect keeps the slot reserved. While waiting for the agent to confirm readiness, the server returns `recovering: true` and the panel shows recovery in progress. The session remains `starting` or `running`. Automation clients must wait for `running` without the recovery flag and request a fresh ADB address. If an install, start or stop response was lost, inspect the original lease before retrying.

- For a live emulator the agent checks the container ID and Android boot status. For a saved device it also verifies the node, owner, disk ID and image digest. It checks the volume mount, exclusive writer and ADB availability.
- If startup was interrupted, its original deadline still applies. The server reconciles the agent report with the original lease. A missing in-memory command after restart does not by itself mean that boot failed.
- If shutdown was accepted, the server retries cleanup of the same lease after reconnection. The original disk decision remains in effect. Another launch must wait for confirmed release.
- When a Docker restart leaves the container running, check for the same `boot_id`. If the container stopped too, the saved session becomes stopped once cleanup is confirmed. Launch it from **My sessions** to boot Android again from its disk. Temporary leases offer no data retention guarantee.
- If identifiers disagree, pause new leases on that node and check labels, mounts and logs. Never attach the same disk to a second container for diagnosis.
- Upgrade the server, controller and I/O agent together. An older agent that cannot confirm disk identity cannot restore access to a saved session. Follow the rollback precautions below.

### Test on a dedicated installation

1. Restart the farm server while Android boots. Check that the lease and container are unique and control opens once ADB is ready.
2. Test connection loss during startup, normal operation and an accepted shutdown. Interrupt only the test agent's connection. If you pause a container temporarily, arrange an independent resume and wait for the recovery timer to finish before the next test. During shutdown, restart the server after it accepts the save request while the agent is still offline. Verify command rejection during recovery, the disk decision, occupied slots and the absence of ADB access after shutdown.
3. Only on a dedicated machine without other workloads, test Docker restart with and without container preservation and then node restart. Confirm the original writer has stopped before activating a disk copy. After power loss, distinguish committed disk data from pending changes.
4. Follow [disk backup and test restoration](../deployment/android-disk.md). For disk loss, restore a consistent database, pinned image and disk in an isolated environment. Verify owner permissions, boot Android and compare the markers. Record the backup age and recovery time.

## Disk ownership and rollback

Each `rdf-avd-<UUID>` disk belongs to a node, owner and image digest. The agent checks the volume labels and actual mount. An attached volume blocks a new launch or deletion. On shutdown the agent sends SIGTERM and waits. After a timeout, it retains the container for a cleanup retry. An existing device's missing volume cannot be silently replaced with a blank one. Recovery requires the original node, volume and image.

Before rolling back to a version without persistence, stop the affected devices and preserve the database, images and volumes. Do not start saved devices or clean the registry or volumes until compatible server, agent and image versions are in place. The test itself does not migrate devices or back up their disks.

## Check the scripts without a farm

```sh
python3 scripts/test/test_android_persistence.py
python3 agent/emulator-image/test_persistent_avd.py
node --test agent/src/virtual-disk.test.mjs
```

These tests exercise API response handling, Docker operation generation and AVD file initialization in a temporary directory. The file tests require Bash. Only a separate KVM run can verify that the actual applications and data persist.
