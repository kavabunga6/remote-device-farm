# Android emulator images

To add an Android version, open **Device profiles → Image catalog**. Select a builder and registry, choose the variants and start the build. The farm verifies boot and ADB authentication, publishes by digest and creates profiles in the background. You can cancel a queued request or stop a running build.

- [Set up the builder and registry and download images to nodes](deployment/registry.md)
- [Create profiles and import JSON](guides/images.md)
- [Configure node resources](guides/administration.md)

> **Some third-party images disable ADB key checks.** Before enabling a profile, verify that the emulator's own ADB rejects an untrusted key. Keep ADB, gRPC and console ports private. Follow the [image verification procedure](guides/images.md#third-party-images).

## Choose a build method

- For a new Android system without an existing SDK, use the [Android catalog](guides/build-android.md).
- To reuse an SDK from a trusted image, [add Image Kit](guides/image-kit.md). The `image-kit` stage and normal catalog build share the same `runtime` stage. Image Kit includes Python 3 and LZ4 to import the SDK when building the derived image. The catalog builds the final `emulator` stage by default, which omits the importer and `ONBUILD` triggers.
- If the vendor requires its own startup process, compare that process with the contract below and test a full session lifecycle on an isolated node.

## Launch contract

The farm applies explicit resource changes and extra arguments. It does not silently tune settings based on an image name or Android version. Users select GPU acceleration when launching a session according to node capabilities. ATD variants are labeled for automated tests.

Starter profiles remain disabled until their images pass verification. The [example manifest](../examples/profiles-test-images.json) uses a sample address and digest. Replace them with the reference of your verified image. You can import compatible images by tag or digest. Pin the digest for reproducible launches. The node administrator restricts permitted registries. The farm supplies ADB keys at launch. Never embed session keys in published images.

The first pull can download several gigabytes. Use the catalog's download action to fetch images for enabled profiles ahead of time. Include registry storage in your backups.

### Modem support with software rendering

The virtual modem works independently of NVDEC. In all three rendering modes (`RDF_GPU=off` for SwiftShader, `dri` and `nvidia`), the launcher loads `modem-loopback.so` when the only IPv6 address is `::1` on `lo`, the library is present and `LD_PRELOAD` is empty. This helps QEMU reach the virtual modem, preventing `radio-service.ranchu` from consuming a core on repeated connection attempts.

If image validation reports `SIM=unconfirmed`, check the emulator log. If it says `unable to connect character device modem` for `::1`, look for `/usr/local/lib/rdf-vp9/modem-loopback.so` in the image. If the file is missing, rebuild the image with the current Image Kit. The status `SIM=unconfirmed` alone does not identify the cause. Some Android versions hide the phone number.

The Android image contains the launcher. To pick up the fix, update the build agent, rebuild the image through the catalog and start a device with the new digest.

## Image changes for NVDEC

The VP9 playback changes live in the Linux container that runs Android Emulator. You can keep the existing Android installation, Chrome and apps. Android continues to submit decode jobs to the emulator. The node supplies the NVIDIA driver and hardware decoder.

The [Dockerfile](../../agent/emulator-image/Dockerfile) has a dedicated `nvdec` stage. [build-vp9.sh](../../agent/emulator-image/build-vp9.sh) compiles three libraries and checks their handling of driver calls without a GPU. Only those three libraries enter the runtime image. The compiler and mock driver stay in the build stage. Actual hardware decoding requires a test on an NVIDIA node.

| File in the container | Purpose |
| --- | --- |
| [`/usr/local/bin/rdf-emulator`](../../agent/emulator-image/rdf-emulator.sh) | Calls `configure_video` before launching the emulator and passes the chosen options to the child process. Enables `TCP_NODELAY` in both directions for short commands through the internal ADB and gRPC proxies. |
| [`/usr/local/lib/rdf-video.sh`](../../agent/emulator-image/rdf-video.sh) | Checks GPU mode, emulator version, disk state and available libraries. For `nvdec-gles`, enables VP9 decoding and passes `-feature -Vulkan` to retain hardware OpenGL ES. |
| [`rdf-vp9/libnvcuvid.so`](../../agent/emulator-image/vp9-parser.c) | Matches a VP9 frame to the correct Android request and calls the node's real `libnvcuvid.so.1` driver. |
| [`rdf-vp9/x11-threads.so`](../../agent/emulator-image/x11-threads.c) | Calls `XInitThreads` in QEMU before multithreaded X11 work starts. |
| [`rdf-vp9/modem-loopback.so`](../../agent/emulator-image/modem-loopback.c) | When IPv6 is available only on loopback, retries a narrowly defined failed QEMU modem lookup for `::1`. This avoids repeated CPU-intensive connection attempts while preserving DNS and container networking. |

The three libraries reside in `/usr/local/lib/rdf-vp9/`. The launcher sets library paths for the emulator process. The helpers check the [QEMU executable name](../../agent/emulator-image/qemu-process.h) to avoid affecting other programs. ADB key verification remains mandatory.

### Why VP9 could freeze

A single VP9 packet can carry several frames. Some are reference frames for later use and never appear on screen. Android Emulator 37.2.12 puts the Android Codec2 job ID in the timestamp field. If the driver returns a visible frame with the previous packet's timestamp, Android keeps waiting for its own job, even when the playback buffer is full.

The adapter remembers the job ID when decoding a visible frame and retrieves it by the NVIDIA buffer index when presenting that frame. It allows one frame to wait for display so the GPU can decode the next one while the emulator receives the previous one. It tracks completed jobs across seeks, errors and the end of the stream. A late reply for an old buffer must never complete a new job. Other codecs keep their standard parser settings.

### Keep a verified emulator version

A catalog rebuild can update the Android Emulator package. To keep a particular release, use a verified compatible farm image pinned by digest as the base of a separate build. A VP9 parser update alone requires no change to the SDK or Android system image.

1. Take the `nvdec` stage and launcher scripts from one farm revision. From `/build/`, copy only `libnvcuvid.so`, `x11-threads.so` and `modem-loopback.so` into the derived image. Copying that entire directory would include the test driver.
2. Install the files at the paths in the table. Update `rdf-emulator` and `rdf-video.sh` together and check compatibility with the rest of the image scripts. Retain the standard entrypoint, ADB authentication and network isolation.
3. Verify the resulting image by its own digest. In addition to the file check below, boot Android with and without a GPU, [test trusted and untrusted ADB keys](guides/images.md#third-party-images) and [play a VP9 clip](guides/nvenc.md#verify-vp9-on-nvidia). Keep the previous build for rollback.

For a third-party image with a different launcher, consider [deriving from a compatible image](guides/nvenc.md#custom-images-and-hardware-decoding). Version tags, contract labels and environment variables alone cannot implement the required emulator calls.

### Compatibility checks

**The Android API level and emulator version describe different components.** API 36.1 identifies the guest system. A new build of the same API can fetch a different emulator version. Record the verified image digest before upgrading.

In new images, the launcher allows `nvdec-gles` only with Android Emulator **37.2.12** or **37.3.10**. It reads the version from `/opt/android/emulator/source.properties`. If your 37.3.10 image still uses the older launcher, rebuild it with the updated Image Kit. Changing the profile cannot update the launcher inside the image.

Pull the image from a trusted source onto a Linux builder. Set `IMAGE` to its complete reference including `@sha256:…`. This command runs only a shell, with no network, GPU or session disks.

```sh
docker run --rm --pull=never --network none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges -e NVIDIA_VISIBLE_DEVICES=void \
  --entrypoint /bin/sh "${IMAGE:?Set IMAGE to a trusted image reference pinned by digest}" -ec '
  grep "^Pkg[.]Revision" /opt/android/emulator/source.properties
  grep -Eq "^Pkg[.]Revision[[:space:]]*=[[:space:]]*37\.(2[.]12|3[.]10)[[:space:]]*$" /opt/android/emulator/source.properties
  test -x /usr/local/bin/rdf-emulator
  test -r /usr/local/lib/rdf-video.sh
  for lib in libnvcuvid.so x11-threads.so modem-loopback.so; do
    test -s "/usr/local/lib/rdf-vp9/$lib"
  done
  echo "Eligible Android Emulator version and VP9 adapter files found"
'
```

If the emulator version differs, the check stops after printing it. File presence alone cannot confirm hardware decoding. Verify the following conditions as well.

- **Node.** Use Linux with KVM and an NVIDIA GPU that supports VP9. When a session uses NVIDIA with an `emulator-v1` image, the agent adds the `video` driver capability. The container expects `/usr/lib/x86_64-linux-gnu/libnvcuvid.so.1`. Never copy the test library of that name from the build stage.
- **Profile.** For a temporary session, add `VP9_PLAYBACK=nvdec-gles` to the container environment. A profile that saves a disk must leave the container environment empty. A trusted derived image can set `ENV VP9_PLAYBACK=nvdec-gles` at build time instead.
- **State.** Start a clean session without Quick Boot or snapshots. A persistent disk is eligible only during its first cold initialization. Reopening an existing disk does not activate this mode.
- **Process settings.** A pre-existing `LD_PRELOAD` or an explicit `ANDROID_EMU_MEDIA_DECODER_CUDA_VPX=0` disables automatic activation. Avoid manually forcing `ANDROID_EMU_MEDIA_DECODER_CUDA_VPX=1`. This flag alone cannot check compatibility or select OpenGL ES.

For NVENC you need [the agent encoder and shared frame buffer](guides/nvenc.md#installation). The image libraries above handle playback inside the emulator. Screen encoding runs separately on the node. See [building a derived image and checking both modes](guides/nvenc.md#custom-images-and-hardware-decoding).
