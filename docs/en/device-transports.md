# Device control and reconnection

The emulator has a separate management path for the screen, input and service operations. You can turn off internet access inside Android without losing that connection.

## Connections

| Path | Purpose |
| --- | --- |
| WebSocket through the server | Default delivery of video, sound and input |
| WebRTC between browser and agent | Optional H.264 and Opus streaming with input over a data channel. Authentication and signaling remain on the server. |
| scrcpy and gRPC on the node | Capture the screen and forward device commands |
| NVENC on an NVIDIA node | Encode compatible emulator screens in H.264 using hardware. See [setup instructions](guides/nvenc.md). |
| ADB | Install apps, run shell commands, collect diagnostics and prepare scrcpy |

See [transport selection and WebRTC configuration](guides/transport-comparison.md). The emulator's ADB, gRPC and console interfaces remain on the isolated session network.

## When a connection drops

| Event | What happens |
| --- | --- |
| Android internet access is disabled | The management network keeps the emulator accessible. Physical phones need an independent path such as USB. |
| The browser loses network access | Input pauses. Old commands are discarded when connectivity returns. Android keeps running subject to lease policy. |
| The agent loses the server | Remote commands become unavailable. The agent and server reconcile session state when they reconnect. |

Reconnecting requires valid access. Revoking a shared link or ending the lease terminates access over either transport. Restoring media does not extend the session lifetime.

## Latency

Round-trip time measures the response of the connection. Measure the interval between a press and a visible change separately. Android performance also depends on CPU, memory, graphics and the application. When a screen is still, scrcpy may send no new frames. Zero FPS alone cannot establish that the connection has dropped.

For a fair comparison, keep the same profile, resolution, scene and node. Test gestures, keyboard input, sound, rotation and a brief browser disconnect. WebRTC requires a working UDP or TURN route. Automatic bitrate adaptation is unavailable.

Check the [verification matrix](verification.md#not-tested) for coverage of input recovery, audio, WAN, TURN and load.
