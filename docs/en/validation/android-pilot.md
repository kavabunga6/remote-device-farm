# Accept an Android farm on your infrastructure

Use a dedicated test installation. Before testing, treat the sustainable device count and compatibility with your application as unknown.

## Set up the pilot

The panel and external client use REST over HTTPS. The server authenticates the owner and records devices, queue entries and slots in PostgreSQL. The agent receives jobs over its secure server connection. The Linux node runs Docker, KVM and the container controller. A trusted registry provides verified images. For external ADB, a broker checks the selected key on the assigned port and forwards the connection to the active session.

1. Agree on an APK scenario, Android versions, test duration, target startup p95, acceptable failure rate, ADB checks and reserves for CPU, RAM, disk and subnets. Specify which Google components matter to the test.
2. Install the [server](../deployment/server.md) with PostgreSQL and HTTPS. Configure the built-in registry and certificate verification. Check `/health`. Allow broker ports only from the test network and leave the container's own ADB port private.
3. Prepare the [node](../deployment/agent.md) with a usable `/dev/kvm`, compatible architecture, Docker and network isolation. Verify registration, free slots, CPU, memory, storage and available Docker subnets. Record OS, Docker and agent versions and slot settings. Two concurrent phones require two free slots and sufficient account quota.
4. Create a test account with access to both profiles, external ADB and the required tools. Create a second test account without access to the first user's sessions to verify denial of access. Keep keys and tokens in private files. Build [images](../guides/images.md) for two Android releases, one with Google Play. Record the full digests, system variants and ramdisk configurations.
5. Launch two [Android sessions](../guides/virtual-phones.md) with different profiles and releases. Check the actual API level, `wm size`, `wm density` and device type. Stop the first through REST. Confirm that the second still works and that one slot was released. Repeat in reverse order. Separately test cancelling a startup before it becomes ready and cancelling a queue entry while all slots are occupied.
6. Verify that the other account cannot obtain an address for either lease. On the isolated test system, confirm rejection with a different key. Then connect with the selected key, run `adb shell getprop sys.boot_completed`, install the target APK and follow the agreed test scenario. After stopping, confirm that the original connection closes, the address disappears and the lease leaves no networks behind.
7. Run the [persistence cycles](android-persistence.md), then the [capacity tests](android-capacity.md). Record the initial cold launch with an image pull separately from launches with cached layers. Choose a stable load level with headroom. Configuration limits alone cannot establish capacity.

## Verify Google components

Test the actual build with the ADB and ramdisk configuration you plan to use. Record the Play services version, Play Store availability and operation, sign-in with an authorized test account, application installation and the Play Integrity result from the app's normal integration. Keep tokens and personal information out of the report.

The presence of the Play Store does not guarantee `MEETS_DEVICE_INTEGRITY`. Confirm your acceptance criterion against [Google's verdict definitions](https://developer.android.com/google/play/integrity/verdicts) and the [Android SDK terms](https://developer.android.com/studio/terms). Preserve the real environment and report the actual verdict.

## Record the outcome

| Check | Evidence | Initial status |
| --- | --- | --- |
| Infrastructure and isolation | Revision, hardware, software versions, access diagram and readiness log | Awaiting a test environment |
| Display settings and two simultaneous Android releases | Profile IDs, digests, screenshots and command output | Awaiting a test environment |
| REST, queue and ADB | Stage timings, states, access revocation and slot release | Awaiting a test environment |
| Application and Google components | APK version, test steps and separate Google check results | Awaiting an APK, account and acceptance criterion |
| Saved and temporary disks | Cycle results, storage usage and free space | Awaiting a test environment |
| Capacity | Concurrent devices, p50/p95, failures, metrics and headroom | Unmeasured |

For each row, add the date, person responsible, agreed threshold, measured value and outcome. Before handover, remove only the test leases you created and verify slot release. If cleanup is unconfirmed, record the affected IDs and restore node connectivity before starting another run.
