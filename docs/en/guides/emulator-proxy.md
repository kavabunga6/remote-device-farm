# Restrict emulator traffic to a proxy

Use this mode when an app must have no direct internet access, even if someone resets the Android network settings. You can start offline, connect to an HTTP or SOCKS5 proxy and change it without restarting the emulator. Clearing the proxy takes the device offline again. The farm uses a separate management network for the screen and controls.

## Start a session

1. Open **New session**, select an emulator profile and expand the launch settings.
2. Open **Emulator proxy** and select **Proxy only**. Leave **Offline** selected if you plan to configure access after startup.
3. For immediate access, choose a proxy by name or select **Enter manually**. Choose the protocol and enter the public IPv4 address and port (1–65535).
4. If the proxy requires credentials, select **Proxy requires authentication** and fill in both fields. Leave it unchecked for anonymous access.
5. Start the session. For a queued request, the farm encrypts the selection until the request is assigned, cancelled or expires.

::: warning The connection to the proxy
HTTP CONNECT with Basic authentication and SOCKS5 password authentication send credentials without encryption. Use a trusted, protected link between the node and the proxy. Use HTTPS for the farm UI and API. Keep passwords out of URLs, CI logs and command-line arguments.
:::

You need permission to change the profile’s launch settings, compatible server and agent versions and an image that implements the `emulator-v1` contract. Privileged mode is incompatible with network isolation. If no suitable node is available, the farm will never substitute a direct connection. Check both agent components and the image if a protected launch fails.

Proxy-only sessions use a cold boot. Quick Boot and named snapshots depend on the address of the temporary gateway, which can change on each run. These options are disabled. You can still save the disk when you stop the emulator to keep application data and Android settings.

## Change or clear the proxy

The session owner with control permission can click the network icon beside the screen or open **Environment → Network → Emulator proxy**. Select a different preset or enter new details and click **Apply**. The gateway closes existing connections before changing the route. An app may need to retry a request.

**Clear proxy** closes existing connections and blocks new ones. Reopen the dialog to check the status. If the server cannot confirm the state with the node, treat it as unknown. Wait for confirmation before handling sensitive data. If the gateway has stopped, end the session and start it again.

A configured proxy means the gateway accepted the settings. It checks reachability and credentials when apps send traffic. A proxy failure closes affected connections without retrying directly.

When you restart a saved device in the UI, isolation stays on. Select a proxy again. In an ordinary session, **Device HTTP proxy** changes an Android system setting that apps can ignore. Start a new session with **Proxy only** selected to enforce isolation from startup.

## Manage presets

In **Server settings**, open **Emulator proxies**. Enter a name, protocol, address and port. Add credentials if needed. Click **Add proxy**. This requires `server.settings` permission.

Any farm user allowed to start this type of session can use the saved route. The list exposes only the name, protocol and ID. Keep secrets out of preset names. Deleting a preset prevents pending requests from using it and never grants direct access. Existing connections remain configured until the proxy changes, the owner clears it or the session ends. To revoke a shared password immediately, revoke it on the proxy itself.

## API

Replace the placeholders in angle brackets. Use the usual [API authentication](../api/README.md). The launch options are the same for `POST /api/sessions` and `POST /api/queue`. Send this request to start offline.

```json
{
  "profileId": "<profile-id>",
  "hostId": "<node-id>",
  "launchOptions": { "proxyOnly": true }
}
```

To start with a proxy, add `proxy` inside `launchOptions`. Providing a proxy enables isolation automatically. The server rejects `proxyOnly: false` combined with `proxy`. To select a preset, use `"proxy": { "presetId": "<id>" }`. For a manual endpoint use the same fields as in the example below.

Once the session is `running`, send `PUT /api/sessions/{id}/proxy` with the following body.

```json
{
  "proxy": {
    "protocol": "socks5",
    "host": "<public-ipv4>",
    "port": 1080,
    "username": "<username>",
    "password": "<password>"
  }
}
```

For HTTP, use `"protocol": "http"`. Both protocols support anonymous access. In that case omit both `username` and `password`. Each field is limited to 255 UTF-8 bytes. HTTP usernames cannot contain a colon.

| Operation | Request | Result |
| --- | --- | --- |
| Check | `GET /api/sessions/{id}/proxy` | `{"configured":false}` or, for example, `{"configured":true,"protocol":"socks5"}` |
| Clear | `DELETE /api/sessions/{id}/proxy` | `{"configured":false}` once confirmed |
| List presets | `GET /api/android-proxies` | A `proxies` array with `id`, `name` and `protocol` |
| Save a preset | `POST /api/admin/android-proxies` | Send `name` and a manual `proxy` object. The response exposes only the public fields |
| Delete a preset | `DELETE /api/admin/android-proxies/{id}` | `{"ok":true}` |

For a saved device with isolation enabled, `POST /api/virtual-devices/{id}/start` accepts a top-level `proxy` field. Omitting it starts the device offline. Set `"proxyOnly": true` at the top level when creating a persistent record with `POST /api/virtual-devices`.

## What isolation covers

- On the Linux node the emulator joins only the internal management and gateway networks. The gateway has a separate outbound connection. Only the farm’s private control channel can change the route. Android does not receive the upstream proxy credentials. Keep the [node isolation rules](../deployment/agent.md) in place and restrict access to Docker.
- Android Emulator forwards TCP connections to the local gateway. Port availability depends on the upstream proxy. HTTP proxies must support CONNECT. Other UDP traffic, including QUIC, and direct IPv6 connections are blocked. Apps without a TCP fallback may fail. [Android Emulator networking options](https://developer.android.com/studio/run/emulator-commandline)
- The gateway forwards system DNS queries to Google Public DNS over HTTPS through the selected proxy. Confirm that your organization permits this service and that the proxy allows `dns.google:443`. There is no direct DNS fallback. [DNS over HTTPS](https://developers.google.com/speed/public-dns/docs/doh)
- The upstream proxy address must be a public IPv4 address. This avoids a preliminary hostname lookup and excludes local node services. The farm’s traffic inspector is disabled in this mode. Isolation covers outbound emulator traffic. It does not restrict host administrators, file exports, farm management operations or an operator using ADB.

## Verify on your node

Use a test session and a server you control that logs the source address. Start offline and try reaching that server by name and by IP. No requests should arrive. Configure a proxy and check that your server sees the proxy’s exit address. Reset the Android system proxy and repeat the check. The exit address must stay the same.

Open a long-lived connection and clear the proxy in the farm UI. Confirm that the connection closes and that new TCP requests, direct DNS and UDP traffic cannot reach the server. Repeat with an incorrect password, after changing the proxy, after restarting the agent and after restarting a saved session. Check both your server logs and network observations on the node. A page load error alone cannot establish that the device is isolated.
