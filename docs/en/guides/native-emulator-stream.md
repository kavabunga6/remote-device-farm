# Native Android Emulator streaming

This experimental source uses Android Emulator's built-in WebRTC and gRPC interfaces for video and basic controls. It works with managed Docker emulators on Linux. Physical devices continue to use scrcpy.

## Enable the native source

Upgrade the web interface, server and agent to the same release. Set the following option on the agent.

```dotenv
AGENT_EMULATOR_STREAM=native
AGENT_ALLOW_DIRECT_CONNECTIONS=0
```

Wait for the node's active sessions to finish, then recreate the agent container. To go back to the default, set `AGENT_EMULATOR_STREAM=scrcpy`. With an up-to-date web interface, server and agent, a session owner or administrator with control permission can also switch a running session from VP8 to scrcpy in the stream menu. The choice survives reconnects until the session ends.

The native VP8 source cannot downscale frames. If you request a positive `streamMaxSize` cap, the agent selects scrcpy. Automatic sizing can make the same choice on a node without a GPU or with `AGENT_EMULATOR_STREAM_TIER=low`. To test VP8, request native resolution with `streamMaxSize: 0` and check the actual source above the screen.

The image must provide `EmulatorController` and `android.emulation.control.v2.Rtc` on internal port 8554. The agent checks the source when you open the screen. If the image is incompatible or startup fails, the agent falls back to scrcpy. Keep the emulator's gRPC port private to the internal network.

## How data travels

The emulator sends VP8 to the agent over an internal WebRTC connection. The agent assembles complete frames without transcoding, and the browser decodes them with WebCodecs. Bounded queues prevent unbounded buffering. If a frame is incomplete, the agent drops it and dependent frames until the next keyframe. The internal ICE receiver uses no external STUN or TURN service.

The agent uses native Opus audio if packets arrive during startup. An audio track in SDP alone cannot establish that sound is flowing. Without packets, the agent starts a separate scrcpy process for Android playback with video and input disabled. This avoids starting a second video encoder. That audio path needs ADB and you may need to turn sound on again after an ADB restart. Video and touches continue over the native path. You can keep the existing image and do not need a host audio device.

A static screen may produce no new frames after WebRTC negotiation. The agent then requests one initial PNG over gRPC. Subsequent changes arrive over the video stream without repeated screenshots. The interface labels the initial image as a frame and the VP8 stream as emulator WebRTC.

The source leaves the browser connection policy unchanged. With `AGENT_ALLOW_DIRECT_CONNECTIONS=0`, data and input pass through the server. The browser receives neither node addresses nor the native SDP exchange. Configure a [direct transport](transport-comparison.md) separately if needed.

Touches in the device window, navigation keys and text use gRPC. ADB remains necessary for app installation, diagnostics, fallback audio, rotation and the existing `tap` and `swipe` API commands. Those commands keep their original coordinate system.

## Check compatibility

Before enabling this for a pool, test the first frame, reopening an idle screen, gestures, typing, sound, rotation and revoking shared access on your image. Test an ADB restart and loss of Android network connectivity separately. Continue resetting the device between users.

The emulator encodes VP8 itself, so latency and load can vary. Compare the same profile, scene, resolution and resource limits in both modes. See the [verification matrix](../verification.md) for scenarios that still need testing.
