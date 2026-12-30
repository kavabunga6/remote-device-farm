# Restrict emulator traffic to a proxy

Use this mode when an app must have no direct internet access, even if someone resets the Android network settings. You can start offline, connect to an HTTP or SOCKS5 proxy and change it without restarting the emulator. Clearing the proxy takes the device offline again. The farm uses a separate management network for the screen and controls.

## Choose the default network

Open the profile under **Device profiles**. Set **Default network** to **Direct access**, **Offline** or a saved proxy and save the profile. Existing profiles keep direct access until an administrator changes the default.

The setting applies to new sessions. Users who can override launch options may select another network. For direct access, clear **Proxy only** before launch. Once an isolated session starts, you cannot enable direct access for that session.

Deleting a shared proxy changes the default of linked profiles to **Offline**. Queued launches retain the original selection. If the selected proxy is missing when a device is assigned, the launch is cancelled. Deleting a saved proxy does not revoke access in a running session. To do that, clear the proxy in the session.

## Start a session

1. Open **New session**, select an emulator profile and expand the launch settings.
2. Open **Emulator proxy** and select **Proxy only**. Leave **Offline** selected if you plan to configure access after startup.
3. For immediate access, choose a proxy by name or select **Enter manually**. Choose the protocol and enter the public IPv4 address and port (1–65535).
4. If the proxy requires credentials, select **Proxy requires authentication** and fill in both fields. Leave it unchecked for anonymous access.
5. Start the session. For a queued request, the farm encrypts the selection until the request is assigned, cancelled or expires.

::: warning The connection to the proxy
HTTP CONNECT with Basic authentication and SOCKS5 password authentication send credentials without encryption. Both protocols send the hostname in plain text, even for HTTPS sites. Use a protected link between the node and the proxy. Use HTTPS for the farm UI and API. Keep passwords out of URLs, CI logs and command-line arguments.
:::

Use compatible versions of the server and both agent components with an image that implements the `emulator-v1` contract. Privileged mode is incompatible with network isolation. If no suitable node is available, the farm will never substitute a direct connection.

Proxy-only sessions use a cold boot. Quick Boot and named snapshots depend on the address of the temporary gateway, which can change on each run. These options are disabled. You can still save the disk when you stop the emulator to keep application data and Android settings.

## Change or clear the proxy

Open **Environment → Network** to see the route for your session. If you kept the profile default at launch, the panel shows that preset. If you selected a different proxy, it shows your choice. Editing the profile or the preset later does not change the active route.

Click **Edit proxy** or the network icon beside the screen. The form selects the active preset or fills in the protocol, address, port and authentication checkbox for a manual proxy. To apply changes with authentication, enter the username and password again. Select a different preset or enter new details and click **Apply**. The gateway closes existing connections before changing the route. An app may need to retry a request.

**Clear proxy** closes existing connections and blocks new ones. Reopen the dialog to check the status. If the server cannot confirm the state with the node, treat it as unknown. Wait for confirmation before handling sensitive data. If the gateway has stopped, end the session and start it again.

A configured proxy means the gateway accepted the settings. It checks reachability and credentials when apps send traffic. A proxy failure closes affected connections without retrying directly.

When you restart a saved device in the UI, isolation stays on. Select a proxy again. In an ordinary session, **Device HTTP proxy** changes an Android system setting that apps can ignore. Start a new session with **Proxy only** selected to enforce isolation from startup.

## Manage presets

In **Server settings**, open **Emulator proxies**. Enter a name, protocol, address and port. Add credentials if needed. Click **Add proxy**. This requires `server.settings` permission.

This page shows the IP address and port next to each name. Click the pencil to edit a preset. When renaming it, leave both credential fields blank to keep the current username and password. If you change the IP address, port or protocol, enter both credentials again or disable authentication. Even administrators cannot read the stored username or password.

Profiles and queued requests refer to the preset by ID. The server uses its current settings when assigning a device. To change the route of a running session, select the proxy in that session.

Any farm user allowed to start this type of session can use the saved route. The launch form exposes only the name, protocol and ID. Keep secrets out of preset names. Deleting a preset prevents pending requests from using it and never grants direct access. Existing connections remain configured until the proxy changes, the owner clears it or the session ends. To revoke a shared password immediately, revoke it on the proxy itself.

## API

When creating or editing a profile, set `defaultNetwork` to `"direct"`, `"offline"` or `{"presetId":"<UUID>"}`. The profile stores only the reference to the proxy. Omit the field from a partial update to preserve its current value.

Omit both `launchOptions.proxyOnly` and `launchOptions.proxy` to use the profile default. Setting `proxyOnly: false` requests direct access for this launch and cannot be combined with `proxy`. Setting `proxyOnly: true` without `proxy` always starts offline, even if the profile specifies an upstream proxy.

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
| Read form values | `GET /api/sessions/{id}/proxy?details=1` | When available, `selection` contains `presetId` and `name` for a preset or `host`, `port` and `hasCredentials` for a manual proxy. The username and password are never returned |
| Clear | `DELETE /api/sessions/{id}/proxy` | `{"configured":false}` once confirmed |
| List presets | `GET /api/android-proxies` | A `proxies` array with `id`, `name` and `protocol` |
| Save a preset | `POST /api/admin/android-proxies` | Send `name` and a manual `proxy` object. The response exposes only the public fields |
| List addresses for editing | `GET /api/admin/android-proxies` | Each entry also includes `host`, `port`, `hasCredentials` and `revision` |
| Edit a preset | `PUT /api/admin/android-proxies/{id}` | Send `name`, `proxy`, `revision` and `credentials`. The response contains the updated record without credentials |
| Delete a preset | `DELETE /api/admin/android-proxies/{id}` | `{"ok":true}` |

Set `credentials` to `keep` to reuse credentials for the same endpoint and protocol, or `clear` to turn off authentication. Omit `username` and `password` from `proxy` in both cases. To replace credentials, choose `replace` and include both fields in `proxy`. If another administrator has changed the preset, the server returns `409 android_proxy_stale`. Reload the list and review the changes before resubmitting.

For a saved device with isolation enabled, `POST /api/virtual-devices/{id}/start` accepts a top-level `proxy` field. Omitting it starts the device offline. Set `"proxyOnly": true` at the top level when creating a persistent record with `POST /api/virtual-devices`.

## How the agent checks isolation

The container waits for the agent before starting Android. The agent checks that the container is attached only to the internal management and gateway networks. A short-lived worker from the agent image joins the session’s network namespace and compares the interfaces and routes with the Linux kernel’s view. Android will not start if there is a default route or if the worker cannot confirm the network settings.

The worker installs an `nftables` table in this namespace. Input, output and forwarding default to drop. The rules allow connections to `127.0.0.1`, management connections initiated by the agent and requests to the session gateway on TCP ports 3128 and 53 and UDP port 53. The loopback exception excludes Docker’s embedded DNS resolver at `127.0.0.11`.

The agent reads the table back from the kernel and checks every rule. It starts Android only after the check succeeds and the worker exits. The agent verifies the rules again when recovering a session and before changing the proxy. If a Docker upgrade prevents the agent from verifying isolation, the operation fails. Repeat the checks below in a separate session after upgrading the node.

The agent image includes all the tools it needs, including `nft`. Only the short-lived worker receives `NET_ADMIN` in the session network namespace. The emulator and the gateway run without this capability. This feature requires no host packages or changes to the host firewall. The table disappears with the namespace. See [Docker container networking](https://docs.docker.com/engine/network/#container-networks) and the [nftables reference](https://netfilter.org/projects/nftables/manpage.html).

## Where hostnames are resolved

Start a new session after updating the agent. Running sessions keep their original gateway. If that gateway does not support proxy-side name resolution, changing the proxy closes existing connections and leaves the device offline until you restart the session.

System DNS works the same way for HTTP and SOCKS5. When Android requests an `A` record, the gateway returns a temporary IPv4 address from `198.18.0.0/15`. When the app opens a TCP connection to that address, the gateway sends the original hostname and port to the selected proxy using [HTTP CONNECT](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.3.6) or [SOCKS5 CONNECT](https://www.rfc-editor.org/rfc/rfc1928.html) (`ATYP=3`). The proxy chooses the resolver. The gateway never queries external DNS servers, even if the proxy fails.

A temporary address does not establish that the domain exists. The proxy checks the name when the app connects. Queries for other record types, including `AAAA`, `HTTPS` and `TXT`, return no records. Apps that need those records or real IP addresses may fail. Changing or clearing the proxy closes connections and invalidates temporary addresses. An app that cached an old address must look up the name again.

Configure access control lists (ACLs) on the proxy. Allow only the ports you need and make sure the proxy blocks local addresses and internal services even when a hostname resolves to one of those addresses.

A browser or app may use its own DNS over HTTPS service through the proxy. The proxy itself may also use Google. DNSLeakTest lists the resolvers that queried the test names. The list alone cannot tell you whether the emulator bypassed the proxy.

## What isolation covers

- The gateway runs separately from the emulator and receives settings over the farm’s private control channel. It does not decrypt HTTPS or install certificates in Android. The design trusts the node kernel, Docker, the agent image and the emulator image. It cannot protect against a Docker administrator, tampered components or deliberate data transfer over ADB, including reverse port forwarding.
- Android Emulator forwards TCP connections to the local gateway. Port availability depends on the upstream proxy. HTTP proxies must support CONNECT. Other UDP traffic, including QUIC, and direct IPv6 connections are blocked. Apps without a TCP fallback may fail. [Android Emulator networking options](https://developer.android.com/studio/run/emulator-commandline)
- The upstream proxy address must be a public IPv4 address. This avoids a preliminary hostname lookup and excludes local node services. The farm’s traffic inspector is disabled in this mode. Isolation covers outbound emulator traffic. It does not restrict host administrators, file exports, farm management operations or an operator using ADB.

## Verify on your node

Use a test session and a server you control that logs the source address. Start offline and try reaching that server by name and by IP. No requests should arrive. Configure a proxy and check that your server sees the proxy’s exit address. Reset the Android system proxy and repeat the check. The exit address must stay the same.

Check HTTP and SOCKS5 separately. In an app that uses Android’s system resolver, request the `A` record for a fresh subdomain on your server, then open the site by name. Check the temporary address on Android and the original hostname in the proxy’s `CONNECT` log. Verify that the gateway opens external connections only to the selected proxy during the test. Use a fresh name on each run to avoid cached answers.

Open a long-lived connection and clear the proxy in the farm UI. Confirm that the connection closes and that new TCP requests, direct DNS and UDP traffic cannot reach the server. Repeat with an incorrect password, after changing the proxy, after restarting the agent and after restarting a saved session. Check both your server logs and network observations on the node. A page load error alone cannot establish that the device is isolated.
