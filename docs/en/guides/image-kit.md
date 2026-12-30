# Add Device Farm support to a vendor Android image

Image Kit imports an installed SDK from a trusted Docker image and builds a new image that the farm can run. Once you have built the kit, your project needs just [two Dockerfile lines](../../../deploy/emulator/image-kit/Dockerfile.android).

```dockerfile
FROM vendor-android:local AS rdf-sdk
FROM rdf-image-kit:v1
```

Keep the stage name `rdf-sdk`. Replace the first image with your source and the second with your build of the kit. Pin both by digest in a shared environment. This approach lets you keep the vendor's versions of Android Emulator, platform-tools and the selected Android system image.

## 1. Check compatibility

The source must contain **unpacked Linux binaries** in a standard SDK tree. Here is an example.

```text
/opt/android/
├── emulator/emulator
├── platform-tools/adb
└── system-images/android-36.1/google_apis/x86_64/
    ├── system.img
    └── ramdisk.img
```

The system disk can also be `system.img.qcow2`. A source may contain several Android systems. The kit imports only the selected package and the contents of `emulator` and `platform-tools`. If the root differs, set `RDF_SDK_ROOT` in step 3. Check architecture, system libraries and KVM support on the target node.

- Use a clean SDK free of credentials, existing AVDs and user data. Check the image's origin, licenses and `ONBUILD` instructions. For an image you have already pulled, run `docker image inspect vendor-android:local --format '{{json .Config.OnBuild}}'`. A vendor's build triggers can run as early as the first `FROM`.
- The result uses the farm's launcher and environment. It leaves out the vendor's entry point, home directory and services. If your application relies on those, review the [custom launcher contract](../emulator-images.md) or [extend a farm image](nvenc.md#custom-images-and-hardware-decoding).
- Some Android 12 builds (API 31) also need the original platform SELinux policy in CIL format for the ramdisk. The general importer does not extract it. For supported builds, use the [HQarroum adapter](../../../deploy/hqarroum-emulator/README.md). Keep a profile disabled if ADB verification fails.
- This recipe requires the SDK layout above. Physical devices, partition dumps, ISO files and existing user AVDs need a different workflow.
- For VP9 on NVIDIA, check `Pkg.Revision` in the original `emulator/source.properties` file. The updated Image Kit accepts `37.2.12` and `37.3.10`. Missing metadata or a different version prevents activation of `nvdec-gles`.

## 2. Build the kit once

You need Linux, Docker with BuildKit, [Dockerfile syntax 1.11 or later for mounts from a named stage](https://docs.docker.com/reference/dockerfile/#copy-or-mount-from-stage-image-or-context) and access to the Ubuntu base image and package repositories. The kit contains no Google SDK.

**From the wiki.** [Download the archive and checksum](../../../deploy/emulator/image-kit/) from a trusted build. Place the two files in an empty directory and run these commands in order. Stop if the checksum fails.

```bash
sha256sum --strict -c rdf-image-kit-v1.tar.gz.sha256 &&
  (umask 077 && mkdir -m 700 rdf-image-kit) &&
  tar -xzf rdf-image-kit-v1.tar.gz -C rdf-image-kit &&
  cd rdf-image-kit &&
  docker build --target image-kit -t rdf-image-kit:v1 .
```

**From source.** From the repository root, run `docker build --target image-kit -t rdf-image-kit:v1 agent/emulator-image`. For a portable source bundle, run `node scripts/package-image-kit.mjs` with Node.js 24. Look in `build/image-kit/` for the archive and checksum. CI also provides these files in the `android-image-kit` artifact.

To use another build machine, publish the kit to your private registry following your organization's procedure. Put its full reference on the second line and give the builder access to both images. The kit itself does not yet contain a device.

## 3. Build your device image

Save the two lines at the top of this page as `Dockerfile.android`. The archive already includes this file. From the directory containing it, build with the exact ID of a package installed in the vendor SDK.

```bash
docker build -f Dockerfile.android \
  --build-arg 'SYSTEM_IMAGE=system-images;android-36.1;google_apis;x86_64' \
  --build-arg RDF_SDK_ROOT=/opt/android \
  -t android-rdf:local .
```

Quote `SYSTEM_IMAGE` because Bash treats semicolons as command separators. For API 37.0, substitute `android-37.0` for `android-36.1` only if that directory exists. Omit `RDF_SDK_ROOT` for the default location.

### What the build does

1. BuildKit mounts the `rdf-sdk` stage read-only. Network access is disabled during import. The importer runs neither the emulator nor the vendor's scripts.
2. The importer checks paths, required files and links. It prepares the ramdisk to enforce ADB key authentication. An unrecognized format or a failed copy stops the build.
3. The kit shares its runtime with catalog images. It includes the AVD launcher, ADB checks before forwarding traffic, disk and snapshot support, graphics selection and NVIDIA compatibility libraries. Once the layout passes verification, the build adds the `emulator-v1`, `avd-v1` and `avd-snapshots-v1` labels.

## 4. Verify before granting access

```bash
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges android-rdf:local --check-image
docker image inspect android-rdf:local --format '{{json .Config.Labels}}'
```

The first command should print `rdf-emulator: image layout is valid`. That confirms the file layout. Verify boot, authorization and graphics separately on a node.

### Publish to an external registry

Sign in to a private registry where you have write access. Set `DESTINATION` to the full repository name with a new tag. Record the digest returned by the push.

```bash
docker tag android-rdf:local "${DESTINATION:?Set a new tag in your private registry}" &&
  docker push "$DESTINATION"
```

External registry images support temporary sessions. [Disk persistence](virtual-phones.md#requirements-for-saving) requires the active built-in registry, an exact reference such as `<registry-address>/rdf-emulator@sha256:…`, an empty container environment in the profile and a compatible profile. The built-in registry grants temporary push credentials to the farm builder. Use the [catalog](build-android.md) for that workflow. A user's API token cannot authorize `docker push`.

### Verify boot and ADB on a node

On a dedicated Linux node with KVM, Docker and ADB, run the [runtime verifier](../../../deploy/emulator/verify-runtime.py) from the repository root. It pulls the published digest and **starts a temporary emulator**. Set `IMAGE` to the full reference including `@sha256:…`. Change `phone` to `tablet` for a tablet profile.

```bash
python3 -B deploy/emulator/verify-runtime.py \
  --image "${IMAGE:?Set the full image reference with its digest}" \
  --device phone --gpu off --report ./verification/phone.json
```

1. Check for exit code 0 and `"passed": true` in the report. Verify boot, device settings, access with a trusted key and rejection of an independent ADB client using another key. See [why the image's ADB check matters](images.md#third-party-images). Keep ADB, gRPC and the emulator console on the management network.
2. Under **Device profiles**, enter the reference with `@sha256:…` when creating the profile. Check the agent's allowed prefixes and the node's registry access. Enable the profile only after verification. See [CPU and GPU commands](../release-checklist.md#live-verification-commands).
3. [Install a test app and release the device](first-test.md). For each mode you need, confirm that you see the screen, input works and the slot returns to the pool. Retain the previous verified image for rollback.

## 5. Choose the video features you need

| Goal | How to enable it | How to check it |
| --- | --- | --- |
| Software rendering | Leave GPU acceleration off | Confirm the device starts with SwiftShader |
| Hardware rendering | Turn on **GPU acceleration** on a compatible NVIDIA or DRI node | Check the selected mode and startup log |
| Decode VP9 inside Android | Use NVIDIA with Android Emulator 37.2.12 or 37.3.10 and set `VP9_PLAYBACK=nvdec-gles` in a dedicated test profile | Start fresh with Quick Boot and snapshots off. Check the player's codec and the `dec` counter. This mode disables Vulkan |
| Stream with scrcpy | Leave the agent defaults in place | Check the label above the screen and observe motion |
| Encode the screen stream with NVENC | Configure both agent components on the node per the [NVENC setup guide](nvenc.md#installation) | Check the mode above the screen and the `enc` counter during motion |

To enable NVDEC when initializing a persistent disk for the first time, you can append `ENV VP9_PLAYBACK=nvdec-gles` after the second stage in your Dockerfile and leave the profile environment empty. See [decoder restrictions](nvenc.md#verify-vp9-on-nvidia) when reopening an AVD or using Quick Boot or snapshots.

Install the GPU driver on the host separately. NVENC streaming requires `AGENT_EMULATOR_STREAM=nvenc` in `agent` and `AGENT_NVENC_MMAP=1` in `agent-control`, along with the matching build and mount. Verify NVDEC and NVENC independently. See [capture and FPS diagnostics](nvenc.md).

## 6. Troubleshoot and roll back

| Symptom | Action |
| --- | --- |
| The builder tries to pull `rdf-sdk` | Check the first stage name and Dockerfile frontend version |
| `missing or linked SDK directory` | Check the absolute SDK root and the exact installed package name. Use real directories without links along the path |
| Missing `adb`, `emulator` or system disk | Supply an unpacked SDK with executable Linux binaries |
| Ramdisk or ADB validation fails | Save the log. Select a compatible source package and rebuild with key verification enabled |
| The stream uses scrcpy instead of NVENC | Check the agent build, graphics mode, driver, shared buffer and [video diagnostics](nvenc.md#diagnose-latency) |

To roll back, restore the previous verified digest in the profile and start a fresh test session. Keep all versions referenced by saved disks. To upgrade the kit, build a new tag, repeat steps 3–5 and switch the profile once the new image passes.
