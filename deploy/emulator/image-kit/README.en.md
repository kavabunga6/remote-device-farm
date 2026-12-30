# Remote Device Farm · Android Image Kit v1

[Russian instructions](README.md)

Use the kit to build a farm image from a trusted vendor Android SDK and one of its installed system images. The resulting image uses the farm's launcher, ADB checks, disk and snapshot support and graphics helpers. The vendor's entry point, services and home directory stay in the source stage.

## 1. Prepare the kit

Use Linux, Docker with BuildKit and Dockerfile frontend 1.11 or later. To package the kit from a checkout, run `node scripts/package-image-kit.mjs` with Node.js 24 from the repository root and look in `build/image-kit/`. If you have the archive and checksum from the wiki, you can build without a checkout.

Put both files in an empty directory, verify the checksum and continue only if it matches. The build downloads an Ubuntu base and operating system packages. You supply the Android SDK in the next step.

```bash
sha256sum --strict -c rdf-image-kit-v1.tar.gz.sha256 &&
  (umask 077 && mkdir -m 700 rdf-image-kit) &&
  tar -xzf rdf-image-kit-v1.tar.gz -C rdf-image-kit &&
  cd rdf-image-kit &&
  docker build --target image-kit -t rdf-image-kit:v1 .
```

## 2. Supply your SDK

In `Dockerfile.android`, replace `vendor-android:local` with a trusted image reference pinned by digest. Keep the `rdf-sdk` stage name. When using a shared registry, pin the kit by digest as well. Check the source image's provenance and `ONBUILD` instructions before building. The builder needs access to both images.

```dockerfile
FROM vendor-android:local AS rdf-sdk
FROM rdf-image-kit:v1
```

The example expects `/opt/android/emulator/emulator`, `/opt/android/platform-tools/adb` and the system disk and `ramdisk.img` in `/opt/android/system-images/android-36.1/google_apis/x86_64/`. For a different SDK root, pass an argument such as `--build-arg RDF_SDK_ROOT=/android/sdk`. Use the exact ID of the installed package. A build that relies on vendor-specific launcher behavior needs a custom adapter. Some Android 12 images (API 31) require the original platform SELinux policy when preparing the ramdisk. For those builds, check the [specialized adapter](https://github.com/kavabunga6/remote-device-farm/tree/main/deploy/hqarroum-emulator) for compatibility.

```bash
docker build -f Dockerfile.android \
  --build-arg 'SYSTEM_IMAGE=system-images;android-36.1;google_apis;x86_64' \
  -t android-rdf:local . &&
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges android-rdf:local --check-image
```

The last command checks the layout without booting Android. Look for `image layout is valid`. Publish the resulting `android-rdf:local` image. The reusable kit itself does not contain a device.

## 3. Verify and enable the profile

Verify every new digest on an isolated Linux/KVM node. The emulator's ADB service must accept a trusted farm key and reject an independent one. Ending the session must release the slot. Keep ADB and gRPC on the farm's private network and the profile disabled until verification succeeds.

An external registry image can run temporary sessions. Saving a disk requires the active built-in registry with an image pinned as `<registry>/rdf-emulator@sha256:…`, a compatible agent and no container environment overrides in the profile. The built-in registry grants publishing rights to the farm builder. A user's API token cannot authorize `docker push`.

Configure graphics acceleration on the node. For VP9, use an NVIDIA node with Android Emulator 37.2.12 or 37.3.10. Check the installed revision in `emulator/source.properties`. A temporary profile with `VP9_PLAYBACK=nvdec-gles` selects NVDEC and OpenGL ES on a fresh cold boot with snapshots off. This disables Vulkan. Configure NVENC screen encoding separately on the agent. The default stream uses scrcpy.

[Image Kit guide](https://github.com/kavabunga6/remote-device-farm/blob/main/docs/en/guides/image-kit.md) · [NVIDIA setup](https://github.com/kavabunga6/remote-device-farm/blob/main/docs/en/guides/nvenc.md)
