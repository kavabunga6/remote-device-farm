# NVDEC and NVENC for Android

When Chrome plays a video on an emulator, the GPU can do two independent jobs. **NVDEC** decodes a compressed VP9 video into frames for Android. **NVENC** encodes the entire Android screen in H.264 for the viewer. Between those stages, Android draws the page, player controls, subtitles and the rest of the interface.

| Task | Where to enable it | How to check it |
| --- | --- | --- |
| Render Android graphics | Enable GPU acceleration on an NVIDIA node | The session uses the NVIDIA GPU |
| Decode a VP9 video | [Set up NVDEC in a profile](#verify-vp9-on-nvidia) | The player reports `vp09` and the GPU's `dec` counter shows activity |
| Encode the entire screen | [Set up NVENC on the node](#installation) | **NVENC** appears above the screen and the GPU's `enc` counter shows activity |

For example, consider a 1920×1080 video playing on a 1080×2400 Android display. When you rotate the device, the agent can send a 2400×1080 frame containing the video, controls and system bars. Reducing the [stream resolution](#stream-resolution) can save capture and network resources. The player still chooses the quality of the original video.

You can watch the screen through scrcpy with NVDEC enabled. NVENC can also encode the home screen while the decoder is idle. The default screen source is scrcpy. [WebSocket and WebRTC](transport-comparison.md) determine how frames reach the viewer. Switching between them leaves the video decoder inside Android unchanged.

## Play video inside Android

Use this mode when testing VP9 playback in Chrome. For ordinary app testing you can leave it off.

### Verify VP9 on NVIDIA

If Chrome stops despite a full buffer, check the video codec. For VP9, the image includes [an adapter that matches frames to Android requests](../emulator-images.md#why-vp9-could-freeze). The updated launcher lets you enable it with Android Emulator 37.2.12 or 37.3.10. The node supplies the NVIDIA driver.

1. Choose a [verified build with the adapter](../emulator-images.md#compatibility-checks). The Android API level and the version of the emulator program are separate.
2. Create a test profile. In **Device profiles**, add `VP9_PLAYBACK` with the value `nvdec-gles` to the container environment variables. Keep the existing variables. A profile that sets this value supports temporary sessions only.
3. Enable **GPU acceleration** on an NVIDIA node. Launch a new session with Quick Boot and snapshots off. Open a VP9 video and [check the player and both NVIDIA counters](#diagnose-latency).
4. Repeat with the same settings but omit `VP9_PLAYBACK`. Run the two sessions one after the other so their GPU workloads do not overlap.

**Use an ordinary profile for Vulkan testing.** The `nvdec-gles` mode pairs hardware decoding with OpenGL ES and disables Vulkan. With Vulkan on 37.2.12, exiting full screen and seeking beyond the buffer have caused the Chrome graphics process to hang and the emulator to crash.

**Saved disks.** If a trusted build sets `ENV VP9_PLAYBACK=nvdec-gles`, the mode can run when initializing a new disk with an empty profile environment. It does not activate automatically when reopening a saved AVD, using Quick Boot or restoring snapshots. The disk stays pinned to its verified build. See the [full compatibility checks](../emulator-images.md#compatibility-checks).

**Rollback.** Remove `VP9_PLAYBACK` from the test profile. If the image sets it, restore the digest of a verified build without the option. Remove any manual `ANDROID_EMU_MEDIA_DECODER_CUDA_VPX` override as well. Start a new session. Running devices keep their settings.

### Custom images and hardware decoding

The server passes `VP9_PLAYBACK` to the Android container. The launcher inside the image must understand this variable. Images without a compatible launcher ignore it.

**Start from a farm image.** For a temporary session, use a compatible image and [set the variable in the profile](#verify-vp9-on-nvidia). To make a separate build, start with a verified image containing the adapter. This minimal Dockerfile preserves its entrypoint, labels, SDK and ADB checks.

```dockerfile
ARG FARM_IMAGE
FROM ${FARM_IMAGE}
ENV VP9_PLAYBACK=nvdec-gles
```

Set `--build-arg FARM_IMAGE=…` to the full parent reference with `@sha256:…`. Add your own files in later layers. After [checking the new digest](images.md#third-party-images), select it in a separate profile. You can leave `VP9_PLAYBACK` out of the profile. To restore normal graphics, switch back to the original parent build.

**Import a vendor SDK.** If the container has a standard Linux SDK, use [Image Kit and a two-line Dockerfile](image-kit.md). The resulting image includes the farm launcher and compatibility libraries. Configure NVENC on the node as described below.

**Keep an independent vendor runtime.** The agent checks the `emulator-v1` contract before supplying NVIDIA `video` libraries and shared-memory capture. Adding the label alone cannot provide these features. You also need [a compatible launcher, scripts and libraries](../emulator-images.md#image-changes-for-nvdec), authenticated ADB and support for the required gRPC calls. If the image uses a different emulator or its own decoder, follow the vendor's instructions and verify every digest separately.

## How capture works

The experimental setting `AGENT_EMULATOR_STREAM=nvenc` applies to new managed emulator sessions on the `cuda` graphics backend. A standard installation uses scrcpy. The agent also uses scrcpy for USB devices, software graphics, DRI, recovered leases and reopened disks.

The rotation button synchronizes the emulator sensor with the Android display. The agent compares the captured frame orientation with Android's reported orientation. It keeps NVENC if they agree. If it cannot verify the angle, it switches to scrcpy to keep touches aligned with the screen.

### Input and typing

If Android identifies its touchscreen as a stylus too, the agent opens a separate scrcpy control channel without audio or video capture. Keys and text use that channel. For Cyrillic, scrcpy updates the Android clipboard and requests a paste. At the original display geometry, this allows finger touches in text fields without triggering Gboard handwriting. Reducing the stream size still works. If Android's display geometry changes, the agent sends touches through the SDK. The SDK also carries keys and text when the control channel is unavailable.

### From the framebuffer to H.264

The emulator writes RGBA8888 pixels to local tmpfs on the node. Its private `streamScreenshot` connection sends MMAP notifications containing dimensions and orientation. The agent accepts up to 4 KiB of frame metadata and rejects inline pixel data. When one read contains multiple notifications, it acts on the last one. If the buffer changes during the consistency check, that sample is discarded. A newer frame replaces a pending frame before encoding. The server receives H.264.

The agent compares adjacent frames and skips identical pixels at an unchanged size and orientation. It can still supply a keyframe on a static screen. A silent source can remain idle without reconnecting.

If the emulator keeps sending frequent identical images for at least half a second after movement, the agent reopens capture once. This preserves the session, control channel and encoder. Before the first movement, the check requires at least 60 identical notifications over three seconds or more. Another identical sequence after resubscribing triggers fallback to scrcpy. A new attempt requires a changed picture and a delay of at least five seconds. The agent also switches to the fallback after 60 consecutive failures to acquire a consistent frame.

### Memory and isolation

At container creation, `agent-control` allocates and fills a 23,040,000-byte file, about 22 MiB. The emulator needs room for a 2400×2400 square before it knows the actual display size. Each device container mounts only the file for its own lease. The I/O agent mounts the volume read-only.

The file survives viewer reconnects and lasts until the container is removed. It resides outside the AVD and is excluded from disk backups. The default 128 MiB pool fits up to five such buffers. When it runs out of space, new sessions use scrcpy. Account for RAM use and the `agent-control` memory limit before increasing the pool.

## Installation

The NVENC Compose override configures both agent processes. The `agent` container gets `AGENT_EMULATOR_STREAM=nvenc` and the `rdf-nvenc` binary. The `agent-control` container gets `AGENT_NVENC_MMAP=1` and reserves a separate file for each eligible session.

**When upgrading to Android Emulator 37.3.10**, rebuild and update `agent-control` and the NVENC version of `agent` together. The emulator rejects the old `/rdf-frame` path with `Rejected shared memory handle`, causing the agent to fall back to scrcpy. The updated `agent-control` mounts the session file at `/tmp/rdf-frame` inside the device container, and `rdf-nvenc` requests that same path. This change requires no files or configuration changes on the host. Check capture in a new session after upgrading.

Build both components from the same trusted revision. You need Linux with NVIDIA Container Toolkit, available H.264 NVENC and CUDA, Docker Engine with [VolumeOptions.Subpath in API 1.45](https://docs.docker.com/reference/api/engine/version-history/), Compose with `!reset` support and an emulator with [ImageTransport.MMAP](https://github.com/google/android-emulator-webrtc/blob/master/proto/emulator_controller.proto). Check single-file mounts on your Docker version. If Docker cannot confirm isolation, the agent aborts that mount before any process starts in the container.

Save the previous settings and tags for both images. For the standard Debian Bookworm Linux agent, run the following from the repository root. Preserve the existing Compose project name, environment files and any installation-specific overrides.

```sh
docker build -t rdf-agent:local agent
docker build -f agent/nvenc/Dockerfile --build-arg AGENT_BASE=rdf-agent:local -t rdf-agent:nvenc agent
compose_nvenc() {
  docker compose -f compose.agent.yaml -f compose.agent.nvidia.yaml -f compose.agent.nvenc.yaml "$@"
}
compose_nvenc build agent-control
compose_nvenc config --quiet
```

1. Wait until all slots are free. Run `compose_nvenc up -d --no-build --no-deps --pull never agent-control agent`.
2. Check that the node registers and run a test session. To use your own image tag, set `RDF_NVENC_IMAGE` in the Compose environment.
3. If the node exposes a subset of GPUs, keep its existing visibility mask and add `compute,video,utility` to the required driver capabilities. With custom Compose files, reproduce the volume mounts, labels and flags from the [NVENC override](../../../compose.agent.nvenc.yaml).

On a compatible MMAP image, NVENC alone needs only an agent update. Leave additional ports unpublished and host IPC disconnected. For NVDEC playback inside Android, [check the image itself](../emulator-images.md#compatibility-checks).

**Rollback.** Wait for free slots, restore the previous images, remove the NVENC override and recreate `agent-control` and `agent` in the original Compose project with `AGENT_EMULATOR_STREAM=scrcpy`. Avoid `down -v`. For a temporary switch, also disable `AGENT_NVENC_MMAP` on `agent-control` so new sessions stop reserving frame memory.

## Stream resolution

Expand **Screen** in the launch form. Changing the video size leaves Android resolution, DPI, device data and touch coordinates intact.

### Automatic sizing

With **Auto**, the request omits `launchOptions.streamMaxSize`. NVENC starts from the display size, subject to safety limits and recent measurements. After 36 new frames, the agent drops one step if the rate is below 57 FPS and at least 60% of frames took more than 16.67 ms to read and verify locally or to encode. The long-side limits in pixels are 2400, 1920, 1600, 1280, 960 and 720.

A pause longer than 250 ms resets the sample. Repeated keyframes without new pixels do not count. The estimate excludes time spent waiting for the screen to change or for the viewer to receive frames.

With software graphics or `AGENT_EMULATOR_STREAM_TIER=low`, Auto initially fits the display into an SD box of up to 848×480, preserving its aspect ratio and orientation. A 1080×2400 screen gets a maximum long side of 848 pixels, while a 1600×1200 tablet gets 640. Smaller screens are never enlarged. If scrcpy cannot determine the dimensions, only the long-side cap applies.

Use `low` for nodes where measurements show inadequate performance. The agent does not infer a tier from a GPU model or an instantaneous load reading. When recovering a session, `RDF_GPU=off` indicates software graphics. If the graphics mode is unknown, the default `auto` tier skips the SD cap.

After downscaling, three consecutive samples at 57 FPS or higher allow the agent to remember the size for ten minutes for matching screens and initial sizing modes. It keeps up to 32 hints in process memory. The resolution does not increase automatically during the same connection. Changing size starts capture again with a keyframe while preserving control and the lease.

### Native size and explicit limits

Choose native size (`0`) or a specific long-side limit of `720`, `960`, `1280`, `1600`, `1920` or `2400` to disable automatic adjustment. The selection is stored with the launch options. A smaller frame usually improves responsiveness at the cost of detail.

NVENC always limits capture to 2400 pixels per side and 2,592,000 pixels in total. For larger screens it picks the highest compatible step and preserves the aspect ratio. Odd dimensions round down to even numbers for H.264. At 1080×2400 and 60 FPS, a single pass over pixels in node memory takes about 622 MB/s per session. Frames larger in area than 1280×1280 use a target H.264 bitrate of 12 Mbit/s instead of 6 Mbit/s.

With scrcpy, Android performs the encoding. Auto mode begins at native size or the SD cap and may downscale on encoder failure. The agent does not receive uncompressed frames, so NVENC's measurements do not apply. Explicit values go to `max_size`. When the older `native` backend needs an SD cap or a positive size limit, scrcpy takes over.

## Diagnose latency

First play a local VP9 clip of known frame rate, for example 1080p60, in Chrome inside Android. Then test a network video so you can identify buffering delays separately. Keep GPU, CPU, memory, Android resolution and stream size unchanged. Test starting, playback, seeking, full screen and rotation in each run.

On a Linux node with one test session, run `nvidia-smi dmon -s u -c 10`. Play the clip during part of the measurement, then pause and scroll the page. Screen encoding can remain active during scrolling. The `dec` and `enc` columns report utilization for the entire GPU in percent. A single zero reading or activity from another session can be misleading.

| Observation | What to check |
| --- | --- |
| The player stays at zero with no buffered segments | Check connectivity and the video source. Retry a local file before evaluating NVDEC. |
| The video is buffered but the player drops frames | Check the codec, quality, `dec` and [NVDEC prerequisites](../emulator-images.md#compatibility-checks). The VP9 adapter does not apply to AV1 or H.264. |
| Playback is smooth in Android but choppy on your computer | Check the stream source, `enc` and browser display intervals. Compare a smaller stream size. |
| The screen label changes to scrcpy | Check for a frame buffer, encoder availability and rotation. A different screen source can still use VP9 decoding. |
| FPS falls on a static screen | Repeat with continuous motion. The stream may skip identical frames. |

The farm counts screen updates, including player controls. To judge playback, record the player's own statistics, the browser presentation rate and the longest pause separately. See [verified scenarios and limits](../verification.md#verified-scenarios).

## Verification and limitations

- With a WebSocket stream open, check the NVENC label and run `timeout 10 nvidia-smi encodersessions -l 1` on the host. An unavailable encoder, driver failure or loss of the capture channel leads to scrcpy fallback. A manual switch to scrcpy lasts until the lease ends.
- Check dimensions and CPU, memory, GPU and network load at the required number of sessions. The emulator can write to shared memory during a read. To catch tearing, display the same frame number in several parts of the screen and compare them. Test reconnects. After shutdown the lease's file should disappear from `/run/rdf-frames`. Never remove the file while the device is running.
- The node's GPU handles encoding. For NVENC over WebSocket the viewer requests software decoding through WebCodecs to reduce keyframe stalls. This can raise client CPU use. If decoding fails, the client retries setup once with automatic decoder selection. The presentation queue holds up to three frames. A touch prioritizes the latest available frame.
- For FPS tests, use continuous motion with a measured Android rendering rate. Compare H.264 timestamps, message arrivals and displayed frames in a visible tab on a monitor running at 60 Hz or higher. Check long pauses as well. A static screen may send no frames, and the frame rate in a video file cannot establish how often Android drew it.
- After the session, confirm slot release and check that its `rdf-nvenc` process has exited. Keep user screenshots, tokens and visited URLs out of logs and test results.

## Separate Android slowdown from stream delay

1. Use the same profile, Android resolution, clip and viewer. Measure cold and warm starts separately. Exclude loops back to the beginning of the clip. Close the previous player so its decoder does not stay active.
2. Over the same 30–60 seconds, count player surface updates in the app, `RDFV` messages received and frames rendered to the canvas. Use a visible tab. Count display refreshes with a changed frame and record p95, p99 and the longest pause. Multiple `drawImage` calls in one refresh produce only one visible frame.
3. If the slowdown begins inside Android, check guest and decoder load and the emulator container's `cpu.stat`, `io.pressure` and `memory.pressure`. If the gap opens between Android and WebSocket, check NVENC timing and the same metrics in the agent container. If arrivals are regular, compare them to WebCodecs output and actual display refreshes.
4. Measure the video dimensions, Android display resolution and delivered frame size separately. A 1080×2400 display with a long-side cap of 1280 produces a 576×1280 stream.
