# Compare WebSocket and WebRTC

Click the stream label above the screen and choose a transport. The browser reconnects to the same Android session without restarting the emulator.

By default, the farm delivers scrcpy over WebSocket. If the scrcpy encoder fails, the agent temporarily sends screenshots while retrying scrcpy. Check the menu for the current source. When VP8 or [NVENC](nvenc.md) is active, the owner or an administrator with control permission can select scrcpy over WebSocket without restarting Android. Changing the source affects everyone watching the session until it ends. Playback decoding inside Android stays the same.

Each viewer can choose direct WebRTC separately. The menu enables it after the node confirms support and the browser passes its codec check. If the connection fails, the interface returns to WebSocket and explains why. Reconnect through the stream menu to try again.

## How data travels

- **Video.** Both transports normally carry H.264 from scrcpy. On a compatible node, NVENC can also encode H.264. WebRTC wraps it in RTP without transcoding and sends it from the node to the browser over DTLS/SRTP. ICE may use TURN if configured. Managed emulators also support an [experimental native VP8 source](native-emulator-stream.md).
- **Audio.** Opus uses a separate WebRTC track. The RTP clock counts samples from the Opus table of contents, so uneven emulator MediaCodec timestamps do not create artificial gaps. Pauses, restarts and dropped packets still leave real gaps without replaying old audio. If the device uses AAC or gRPC PCM, sound travels over WebSocket and the indicator shows `Audio: WS`.
- **Input.** Keys, text and touches travel over an ordered, reliable WebRTC data channel that preserves the order of gesture events.
- **Access.** Authentication, guest permission checks and signaling stay on the server. Media and input use a short renewable lease tied to the authenticated WebSocket. Losing that connection closes WebRTC. Android continues to run subject to the session policy.
- **Recording.** WebRTC renders to the same canvas, so browser screenshots and recordings keep working.
- **Multiple viewers.** With only a WebRTC viewer, the agent avoids sending a duplicate H.264 and Opus stream through the server. Mixed groups can use both paths simultaneously.

## Recover control after a disconnect

The farm associates commands with a connection generation and an event sequence. The server and agent reject stale or repeated events, limit the queue and release active touches when the controlling client disconnects, even if other viewers stay. Queue acceptance tells you only that a command was received. Android may still be processing it.

The browser checks connectivity every two seconds and starts recovery after eight seconds without a response. After the last viewer leaves, the agent keeps the local scrcpy process for 15 seconds to allow a quick return. The grace period after an agent loses contact with the server is 20 seconds. Neither interval extends the Android lease.

## Enable WebRTC on a node

Direct connections are off by default (`AGENT_ALLOW_DIRECT_CONNECTIONS=0`). In this mode, WebSocket goes through the server and the agent withholds ICE addresses and STUN/TURN details. Setting only `AGENT_WEBRTC_ENABLED=1` is insufficient, including when upgrading an existing node.

1. Set `AGENT_ALLOW_DIRECT_CONNECTIONS=1` and `AGENT_WEBRTC_ENABLED=1`.
2. Set `AGENT_WEBRTC_HOST_IP` to an address reachable from the browser.
3. Publish UDP ports 50000–50100, or configure a different range with `AGENT_WEBRTC_PORT_MIN` and `AGENT_WEBRTC_PORT_MAX`. WebRTC may reveal node addresses to authorized viewers even when TURN is configured. Keep WebSocket if those addresses must stay private.

The `compose.webrtc.yaml` override supplies the WebRTC settings for the `agent` service.

```sh
AGENT_ALLOW_DIRECT_CONNECTIONS=1 AGENT_WEBRTC_HOST_IP=192.0.2.20 docker compose --env-file .env.agent -f compose.agent.yaml -f compose.webrtc.yaml up -d agent
```

For NAT and restricted networks, set `AGENT_WEBRTC_ICE_SERVERS` to a JSON array of standard RTCIceServer entries, such as your own TURN service. Authorized viewers receive these details, so use scoped TURN credentials. If there is no working ICE route, switch to WebSocket. Verify direct UDP and TURN from the actual deployment network.

## Compare the two paths

The menu shows the actual transport, control RTT and frames rendered per second. For WebRTC it also shows the selected ICE route RTT and RTP loss. **Control RTT measures a round trip on the command channel.** To assess responsiveness, measure the time between input and the first visible change separately. On a static screen, scrcpy may emit no new frames. Zero FPS alone cannot establish that the stream disconnected.

Keep the same profile, resolution, scene and node. Try WebSocket first and WebRTC second. Test typing, dragging, audio, 90° and 180° rotation, recording, loss of Internet inside Android and a brief browser disconnect. After reconnecting, confirm that earlier presses are never replayed.

Run `node scripts/verify-webrtc.mjs` for a local transport check. It connects a real Chromium browser to the agent's WebRTC implementation, encodes and decodes H.264, and checks data channel input, rejection of duplicate and stale commands and touch release on close. Its timings describe only the local test connection.

WebRTC supports NACK and requests for a new keyframe. Short bursts can queue up to four video frames, 120 ms or 4 MiB and eight audio packets, 150 ms or 128 KiB. The agent checks both time in the queue and source timestamp differences. Losing a dependent video frame discards the chain until another keyframe arrives. Stale audio is dropped. Both transports use the same encoding settings and lack full bitrate adaptation to available bandwidth. Test TURN over TCP and simulated packet loss separately before choosing a default.

See the [verification matrix](../verification.md#not-tested) for WAN, TURN and load coverage.
