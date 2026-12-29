# Images and profiles

[Documentation](../README.md) · [Set up a registry](../deployment/registry.md)

Open **Administration → Images** to see published builds, remove images with their associated profiles and clear node caches. For scheduled cleanup, see [retention policies](image-management.md).

## Third-party images

If a vendor's Docker image contains a standard Android SDK, start with [Image Kit](image-kit.md). To choose a system image from scratch, use the [Android catalog](build-android.md). Before offering a custom build to users, verify how it handles ADB access.

> **Check the emulator's own ADB authentication.** Prebuilt images, even ones provided by emulator developers, may disable authentication or ignore supplied keys. A successful boot, a pinned digest and the presence of `ADBKEY` or `ADBKEY_PUB` do not prove that the image checks keys.

In an isolated environment, verify that a trusted key connects and that an independent client with a different key is rejected. Repeat for every digest you intend to use, including GPU variants and adapters. A successful test covers only the exact build you tested.

The farm's ADB proxy checks the user's key separately. A rejection by that proxy tells you nothing about authentication inside the image. Keep the emulator's ADB, gRPC and console ports private and use the farm's authenticated connections. Leave profiles disabled if the image fails the ADB check. See [verification results](../verification.md).

For VP9 playback on NVIDIA, check [the contents of the image and the emulator version](../emulator-images.md#image-changes-for-nvdec), then [configure a separate profile](nvenc.md#custom-images-and-hardware-decoding).

## Create profiles

1. Open **Device profiles → Image catalog**.
2. Select a build node with Docker, KVM, free memory and access to `dl.google.com`.
3. Choose the built-in registry or your company's registry. Docker on each node must be able to reach it. For multiple nodes, configure HTTPS and a trusted certificate authority.
4. Choose an Android package. **ATD** is a lightweight option for automated tests. For interactive sessions, choose a standard AOSP, Google APIs or Google Play image.
5. Click **Build**. The server follows the job in the background, so you can close the catalog.
6. Once Android has booted successfully, ADB authentication has passed and the image has been published, the server enables the new profiles. Review resources under **Device profiles** before launching. Rebuilding keeps existing profile settings, including disabled status.

### When a build has no profile

- **The log shows a successful build but the image is missing.** The log survives deletion from the registry. Check which registry you selected. Let cleanup finish, then click **Build** again. Once verification and publication succeed, the server puts the image back in the catalog even if it has the same digest. You can keep the tag and cache.
- **Someone deleted the profile.** Request a new build after the deletion. After verification and publication, the server creates an enabled profile with a new ID, often ending in `-r2`. The old ID stays in the history. Reapply settings and team access to the new ID. Opening the old build log cannot recreate a profile. If the server treats a new build as older than the deletion, check clock synchronization between the server and node.
- **The profile exists but is disabled.** If it points to an old build, update it in the catalog first. Then click **Enable** in **Device profiles**. This also applies to profiles created in a disabled state before an upgrade.
- **The image is already published and you need a profile without rebuilding.** Choose **Device profiles → + Profile**. Enter a new ID, name and Android version. Select a build from the built-in registry in **Docker image**, or enter the full reference. You can also use **Copy image reference for profile** under **Images → Registry**. For API 36.1, enter `36` in the integer **API level** field. Check the settings and click **Create profile**.
- **The existing profile still uses the previous version.** Review its settings and use the catalog action to update linked profiles to the new build when ready.

### Monitor a build

**Active builds** appears above the table on **Images**. The selected node's running jobs come first, followed by queued builds in launch order. Table search and filters do not affect this list. It updates automatically without opening the catalog and disappears after the last job finishes. Check the catalog for results or errors. The table updates after the server records the result.

The `images.view` permission lets you follow progress. With `images.build` you can also **Cancel** a queued job or **Stop** a running one.

The job card shows the current stage, elapsed time, last output and most recent process check. Expand **Build log** to see up to 80 recent lines from BuildKit, Android verification and publication. The log refreshes while open and follows new output until you scroll up. Registry secrets are masked before the log is stored.

After two minutes without output, the farm displays a warning. A long step may still be making progress. A lost connection to the builder is flagged separately, and the previous details stay visible. Checking progress does not reload the SDK catalog. After a builder restart, interrupted jobs appear as failed and require a new launch.

A mobile package can produce phone and tablet profiles at different resolutions. TV, Automotive and Wear use their own SDK packages. The catalog lists published packages with their ABI and system variant.

The first build downloads several gigabytes. To prepare nodes ahead of time, select **Download to nodes** for enabled profiles. This leaves session slots free. See [the registry guide](../deployment/registry.md) for queue recovery and cleanup.

## Resources and startup

Publish an image with the emulator, platform-tools, Android system disks and dependencies already installed. Download, install, unpack and repack the SDK at build time. Starting a clean session then requires only a separate AVD configuration and fresh user data. Docker pulls and unpacks the layers on first use and reuses the local image on subsequent launches.

The standard build uses Python, Java, SDK Manager, ramdisk tools and package installation proxy scripts on the builder. A separate stage provides the runtime. Traffic recording requires an up-to-date agent that supplies the [traffic inspector proxy](device-debugging.md#traffic-inspector).

For older farm builds with a packed SDK, use `deploy/emulator/ready.Dockerfile`. It prepares the SDK once, keeps the original Android and emulator versions, and installs the launcher with its storage, snapshot and video modules. Hardware acceleration depends on the libraries already in the source image. Set the build context to `agent/emulator-image` and `SOURCE_IMAGE` to a trusted farm image pinned by digest. Verify and publish the resulting image under a new digest before updating profiles. The process uses neither live containers nor user data.

Pre-publication checks reject missing system disks and SDK archives that would require setup at startup. The `session.startup_timing` events report container preparation (`preparation`) and Android boot (`android_boot`) in milliseconds. Measure the first visible frame separately in the browser. Packets may arrive before the browser decodes and displays them.

Allow at least 1024 MB of container headroom beyond Android's memory. For example, assign 2048 MB to Android and 4096 MB to the container. CPU and memory must fit the node's slot limits.

Users choose a device from a list. The administrator sets a global launch policy and can override it per profile. Both the server and the agent validate requested resources.

Users choose acceleration **at launch** according to node capabilities. NVIDIA/CUDA and DRI depend on the host. For NVIDIA, install the driver and Container Toolkit on that host. See [agent GPU settings](../deployment/agent.md#configure-gpu-access).

## Import and export JSON

Open **Device profiles → Import JSON** to preview a file before applying it. Imported profiles start disabled. Updating existing IDs requires explicit permission in the dialog. Changes are applied in one transaction.

The [import example](../../examples/profiles-test-images.json) defines a phone and tablet using a sample registry and digest. Replace those values with a verified image reference. If you have just built and verified an image, you can export its profiles instead.

```json
{
  "version": 2,
  "profiles": [{
    "id": "android-qa",
    "name": "Android QA",
    "allowLaunchOverrides": null,
    "image": "registry.example.com/rdf-emulator@sha256:<64 hex characters>",
    "android": { "version": "16", "api": 36, "abi": "x86_64", "deviceType": "mobile" },
    "resources": { "cpu": 4, "memoryMb": 4096, "guestMemoryMb": 2048, "guestCores": 2, "diskGb": 8 },
    "emulator": { "params": ["-no-snapshot"] }
  }]
}
```

Replace the `image` value with a real digest. Set `allowLaunchOverrides` to `null` to inherit the global policy or use `true` or `false` to set a profile rule.

For existing third-party integrations, `container` accepts environment variables, a command or entrypoint and a limited set of Docker options. The `launch` section controls argument and ADB variable names and `farmFlags`. Catalog images already have the correct defaults. Never import an image that disables ADB authentication.

The farm encrypts `container.env` values and leaves them out of API responses and exports. During an update, `null` keeps an existing value. Store `SECRETS_KEY` separately from the database. The manifest forbids device, port and volume mappings, host network/PID/IPC namespaces and access to the Docker socket. Unknown fields are rejected. The importer ignores the old GPU format with a warning.

## Roll back a build

Under **Images → Registry**, click **Roll back build** beside the current image. Check both digests, the date and the affected profiles. Confirmation requires `images.build`. New sessions using those profiles will use the earlier build. Running sessions, saved disks, other pinned versions and the published tag stay unchanged. To move forward again, apply the newer build in the catalog.

The built-in registry offers rollback when the current build has linked profiles and a previous build of the same package and tag has all the required checks, including the GPU modes in use. Older job records may lack verification details after an upgrade. A success message alone is insufficient. Retention policies can still remove unused versions. If profiles or builds change while the confirmation is open, refresh the list and review it again.

To automate rollback, call `GET /api/admin/image-management/registry`. Take `digest` and `rollback.token` from the current item and send them as `digest` and `token` to `POST /api/admin/image-management/rollback`. The server selects the previous verified version and returns its `digest` and the list of `updated` profiles.

## Verification and cleanup

Before publishing a new catalog build, the farm checks Android boot, ADB authentication and every generated form factor. Administrators must run the equivalent checks for third-party builds. A digest identifies the build but cannot establish trust in its author. Restrict sources with `AGENT_ALLOWED_IMAGE_PREFIXES`.

Each session gets its own container and writable layer. When it ends, the farm removes that container and its anonymous volumes. The slot stays reserved if cleanup is unconfirmed. Physical devices return to the pool only after a complete, verified reset.
