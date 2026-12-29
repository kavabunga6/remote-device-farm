# How the server communicates with the agent

[← Contents](../README.md) · [API examples](../api/README.md)

Use this reference to find an endpoint and see which component handles a request. To install the service, follow the [server guide](../deployment/server.md).

## Responsibilities

The server authenticates the user, checks permissions and reserves an available slot. It records the state in PostgreSQL and sends the command to the agent. The agent starts the device and reports the result. The server has no access to the node's Docker socket.

On startup, the server applies migrations from `server/migrations` and creates the first administrator if needed. Migrations supply starter profiles. Administrators can add others or choose system images from the Google catalog. A build node runs separate jobs and publishes the verified images to a registry. A background server task creates the profiles. See [images and the registry](../deployment/registry.md).

## Authentication

The browser uses a session cookie. Scripts send a token in the request header.

```http
Authorization: Bearer <API_TOKEN>
```

A personal token inherits the user's permissions. A system token has administrator access. The farm shows the token at creation and stores its hash.

An object owned by another user and a deleted object can both return `404`. That response alone cannot tell you whether the object ever existed.

## Route directory

| Task | Main routes | Implementation |
| --- | --- | --- |
| Sign-in and current user | `/api/login`, `/api/logout`, `/api/me`, `/api/oidc/*` | [auth-routes.ts](../../../server/src/routes/auth-routes.ts) |
| Account settings and history | `/api/me/*` | [user-settings-routes.ts](../../../server/src/routes/user-settings-routes.ts) |
| Import and export JSON profile manifests | `/api/admin/profiles/import`, `/api/admin/profiles/export` | [admin-routes.ts](../../../server/src/routes/admin-routes.ts), [profile-manifest.ts](../../../server/src/profile-manifest.ts) |
| Nodes, profiles, users and tokens | `/api/hosts`, `/api/profiles`, `/api/admin/*`, `/api/tokens` | [admin-routes.ts](../../../server/src/routes/admin-routes.ts) |
| Sessions, commands and logs | `/api/sessions`, `/api/sessions/:id/*` | [session-routes.ts](../../../server/src/routes/session-routes.ts) |
| Saved sessions and relaunch | `/api/virtual-devices`, `/api/virtual-devices/:id/*` | [virtual-device-routes.ts](../../../server/src/routes/virtual-device-routes.ts) |
| Public ADB keys and ports | `/api/me/adb-public-keys`, `/api/me/adb-key`, `/api/sessions/:id/adb-port-access` | [adb-port-routes.ts](../../../server/src/routes/adb-port-routes.ts) |
| Share a session | `/api/sessions/:id/shares`, `/api/shares/redeem` | [share-routes.ts](../../../server/src/routes/share-routes.ts) |
| APK library and installation | `/api/apps`, `/api/sessions/:id/apps/*` | [app-routes.ts](../../../server/src/routes/app-routes.ts) |
| Android environment settings | `/api/sessions/:id/env` | [env-routes.ts](../../../server/src/routes/env-routes.ts) |
| Queue, notifications and webhooks | `/api/queue`, `/api/me/notifications`, `/api/me/webhooks` | [queue-routes.ts](../../../server/src/routes/queue-routes.ts) |
| Load and metrics | `/api/admin/ops/summary`, `/metrics` | [ops-routes.ts](../../../server/src/routes/ops-routes.ts) |

[OpenAPI](../../api/openapi.yaml) describes HTTP routes, administrative operations, cookie and bearer authentication and the main permissions. Automated tests compare the contract with server routes and interface requests.

## Session lifecycle

```text
POST /api/sessions → 202, starting
                         ↓
                       running
                         ↓
DELETE /api/sessions/:id → stopping → cleanup → 404
```

The server returns `202` when it accepts the request. Poll the session until it reports `running` before you use the device. Even if startup fails, the agent must clean up. A slot can stay occupied until the server receives confirmation.

Release removes the active record and ADB access. Rental history and the audit log retain metadata separately. Use [saved sessions](../guides/virtual-phones.md) to keep Android data.

## Agent connection

The agent opens a WebSocket at `/agent/connect` and sends its token in the `Authorization` header. Each token is bound to a node ID.

The agent sends node details and periodic status reports. The server sends commands with request and session IDs. The agent returns the result with matching IDs. Commands cover startup, shutdown, screen control, file transfer and Android information.

Review both [server handling](../../../server/src/agent.ts) and the [agent loop](../../../agent/src/main.mjs) when changing the protocol. Deploying a new web interface alone leaves the agent at its previous version.

## Screen and sound

The browser connects to `/api/sessions/:id/stream`. The server checks session access. By default, video, audio, touches and keystrokes travel over this connection. Where the node allows [direct WebRTC](../guides/transport-comparison.md), the browser can exchange media and commands directly with the agent. The server continues to check access.

Depending on the source, the browser receives H.264, VP8 or individual images. Supported devices can also provide a separate audio stream. See [useSessionStream.ts](../../../frontend/src/useSessionStream.ts) for the client implementation.

## ADB

- **HTTP commands and web console.** The server and agent forward requests to the selected device. You can use these features without publishing ADB ports.
- **Standard `adb connect`.** The server assigns a port on its ADB broker and verifies the user's public key. Publish the corresponding TCP range separately.

Keep the agent's key separate from user keys. See [how to configure user ADB access](../guides/sessions.md#connect-adb-from-your-computer).

## Metrics

Set `METRICS_TOKEN` to a value of at least 16 characters to enable `GET /metrics`. Clients must send `Authorization: Bearer <METRICS_TOKEN>`. Without that setting the endpoint returns `404`.

The default nginx configuration leaves this endpoint internal. Give Prometheus access to the API within the deployment network or configure a separate reverse proxy rule that preserves token checks. The API also serves `/health` internally. See [the health check command](../troubleshooting.md).

## Device selection and launch settings

Users choose one of their available profiles at launch. For automatic selection, [send device properties](../api/README.md#select-a-device-by-its-properties) in the request.

Administrators can allow users to change resources, storage and emulator arguments under **Device profiles**. The global default is off. Read or change it with `GET` or `PATCH /api/admin/launch-settings`. To enable it, send `{ "allowLaunchOverrides": true }`.

The profile field `allowLaunchOverrides` can inherit the global default (`null`), allow changes (`true`) or deny them (`false`). Manifests include this setting on import and export. The `/api/profiles` endpoint also returns the effective `launchOverridesAllowed`.

The server checks permission before reserving a slot or accepting a queue entry, then again at assignment. If override permission is revoked, the farm cancels the affected request with `launch_overrides_forbidden`. Default values do not require this permission. Launch overrides leave the profile unchanged. CPU, memory, storage and node limits still apply. The standard agent cannot launch privileged emulator containers.

GPU selection is independent of permission to change launch options. Availability depends on the node. Administrators may change launch settings within the supported ranges and node limits.
