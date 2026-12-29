# Build an Android image and run it

You build an image once for each SDK package. A profile selects a build and specifies how to configure a device such as a phone or tablet. Each session gets its own emulator instance.

## 1. Choose a source

| Starting point | Next step |
| --- | --- |
| A standard SDK version of Android | Continue below |
| A vendor Docker image with an Android SDK | [Image Kit and a two-line Dockerfile](image-kit.md) |
| An existing build in a registry | [Create a profile for an existing image](images.md#third-party-images) |
| A custom launcher or filesystem layout | [Image contract and ADB verification](../emulator-images.md) |

Check that you have permission to download, use and publish the components to your registry. Read the [distribution terms](../../../THIRD_PARTY.md#android-downloads-and-image-publication).

## 2. Prepare the build node

1. Under **Nodes**, check that the Linux agent is enabled, has access to KVM and reports resource metrics. Leave space for the SDK, Docker layers and a verification container.
2. Verify [registry access](../deployment/registry.md) from the build node and the nodes that will run the image. For an external registry, configure push and pull permissions and a trusted certificate.
3. Open **Images → Image catalog** or open the catalog from **Device profiles**. Choose a build node if needed. A single eligible local node may be selected automatically.

## 3. Choose an SDK package

For a first manual test on x86-64, try a standard phone with `system-images;android-36.1;google_apis;x86_64` if your catalog offers it. The Android API level, Android Emulator program version and ABI describe different parts of the runtime.

| Variant | When to use it |
| --- | --- |
| AOSP | Check behavior without Google services |
| Google APIs | Test applications that rely on Google Play services |
| Google Play | Test features that need the Play Store. Check sign-in and the app's Play Integrity requirements separately |
| ATD | Run automated tests with fewer components. Choose a standard image for manual interaction |
| TV, Automotive, Wear | Exercise a particular form factor and its interface when the matching SDK package is available |

Match the ABI to the node and to the native libraries in your APK. Having the Play Store installed does not guarantee a particular Play Integrity verdict. The builder must reach the SDK download services, including `dl.google.com`.

## 4. Follow the build through publication

1. Click **Build** on one package. You can now close the catalog.
2. On **Images**, look for **Active builds** above the table. The log shows the current step, time of the last output and latest process check. Packaging layers can take time without producing new log lines.
3. Wait for **Android boot and ADB verification**. The builder boots a temporary device, checks Android readiness and the profile, verifies trusted key access and tests rejection of an unknown ADB client. When a compatible GPU is available it also checks hardware graphics. User sessions take priority.
4. Check the new registry entry and the job result in the catalog. Record the `sha256:…` digest. Completed jobs leave the active list. A failed verification blocks publication.

## 5. Check the profile

- After the first standard build, look under **Device profiles**. One package can yield several profiles. Review CPU, memory, storage, resolution and DPI.
- For an external build, click **Create profile**. In **Docker image**, select a registry entry or type a full reference. Pin the verified digest. Keep the profile disabled until you have tested both startup and rejection of an untrusted ADB client.
- After rebuilding, check which digest the current profiles use. Record the previous value before choosing **Update profiles to the new build**.

## 6. Run a test and prepare for rollback

[Run your first test](first-test.md). Record the initial layer download separately. On later launches, measure how long the cached build takes to boot. If the build has a problem, use **Roll back build** to select the previous verified digest. Check linked profiles and start a fresh test session. See [rollback requirements](images.md#roll-back-a-build).

Saved sessions depend on their original image version. Before [cleaning up the registry and caches](image-management.md), review those dependencies and keep a way to roll back.

## If something goes wrong

| Symptom | Check first |
| --- | --- |
| No build node is available | Agent connection, KVM, ABI, free memory and disk space, Docker access |
| A package is missing | Catalog filters, architecture and whether Google publishes this combination |
| ADB verification failed | Boot log, `ro.adb.secure` and ramdisk source. Leave the build disabled |
| The build succeeded but no profile appeared | [Profile troubleshooting](images.md#when-a-build-has-no-profile), registry address and digest availability |
| A node cannot pull a published build | Registry certificate, read permission and the agent's allowed image prefixes |
