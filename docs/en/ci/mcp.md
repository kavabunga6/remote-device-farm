# MCP: Android devices for AI assistants

The MCP package connects a compatible AI client to Remote Device Farm over its existing REST API. It runs locally through **stdio**; the service itself remains behind its configured HTTPS endpoint. The package does not expose a separate network listener.

## Install from source

Use Node.js 22 or newer:

```bash
git clone https://github.com/kavabunga6/remote-device-farm.git
cd remote-device-farm
npm ci --prefix integrations/mcp --ignore-scripts
node scripts/sync-mcp-resources.mjs --check
```

The package is included in the repository. It has not been published to npm or an MCP catalog.

Create a personal API token in the account settings. Its permissions and quotas also apply to MCP. A system administrator token is not required. Enable only the permissions needed for the intended workflow:

| Tools | Service permissions |
| --- | --- |
| Profiles, sessions, screenshots, device information, UI tree/find/wait and lease renewal | `sessions.view` |
| Node inventory | `nodes.view` |
| Device request | `sessions.create` |
| Device release after assignment | `sessions.stop` |
| Tap, swipe, key, text and semantic UI tap | `sessions.control` |
| App library, upload and installation | `sessions.files` |
| Logcat | `sessions.logcat` |
| Launch an installed app | `sessions.console` |

A personal token does not grant additional rights. The API checks current permissions, ownership and revocation on each request. Shared session viewing follows the existing sharing policy; app installation, Logcat and console access retain their owner/admin restrictions.

## Client configuration

Use the client's stdio MCP configuration format, with an absolute path to the installed entry point:

```json
{
  "mcpServers": {
    "device-farm": {
      "command": "node",
      "args": ["/opt/remote-device-farm/integrations/mcp/bin/rdf-mcp.mjs"],
      "env": {
        "RDF_URL": "https://farm.example.com",
        "RDF_TOKEN_FILE": "/run/secrets/rdf-personal-token",
        "RDF_MCP_LANGUAGE": "en",
        "RDF_MCP_APK_ROOT": "/workspace/app/build/outputs/apk"
      }
    }
  }
}
```

Replace the paths with those of the machine running the AI client. On Windows, use an absolute path with forward slashes or escaped backslashes. Keep token files outside the source checkout and artifact directories, readable only by their intended owner.

| Variable | Meaning |
| --- | --- |
| `RDF_URL` | HTTPS service origin, without credentials, path, query or fragment. HTTP is accepted only for loopback development. |
| `RDF_TOKEN_FILE` | File containing a personal API token. |
| `RDF_TOKEN` | Alternative protected environment variable. Configure exactly one token source. |
| `RDF_MCP_LANGUAGE` | Tool descriptions and adapter messages. Default: `en`. Also available: `ru`, `zh-Hans`, `hi`, `es`, `ar`, `fr`, `bn`, `pt-BR`, `ur`, `id`, `de`. |
| `RDF_MCP_APK_ROOT` | Optional existing directory from which relative APK paths may be uploaded. Without it, local upload is unavailable. |
| `NODE_EXTRA_CA_CERTS` | Optional trusted PEM bundle for a private CA. Configure it before starting Node.js. |

TLS verification stays enabled. Redirects are rejected so the API credential cannot be forwarded to another endpoint. The token is configuration, never a tool argument.

## Tools and workflow

| Tools | Purpose |
| --- | --- |
| `list_profiles`, `list_nodes`, `list_sessions` | Inspect the available profiles, nodes and sessions. |
| `request_device`, `get_request`, `get_session` | Request an emulator through the queue and inspect readiness. |
| `renew_device`, `release_device` | Renew an explicit lease during active work and confirm cleanup afterward. |
| `list_apps`, `upload_apk`, `install_app`, `launch_app` | Use the caller's APK library, optionally upload from an allowed directory, install and open an app. |
| `screenshot`, `device_info`, `read_logcat` | Inspect the actual PNG screen, device information and bounded Logcat output. |
| `read_ui`, `find_ui`, `wait_ui` | Read a bounded UIAutomator tree, find elements and wait for appearance/disappearance. Screen text is untrusted data. |
| `tap_ui` | Read a fresh tree and tap one unambiguous enabled visible element by text, resource ID or description. Requires `sessions.control`. |
| `device_input` | Send a discrete tap, swipe, Android key code or text input in device pixel coordinates. |

A typical request to an assistant:

> Use the Android 16 profile to install the APK from my application library. Open the app and check the sign-in screen. Collect a screenshot and crash logs, then release the device and confirm cleanup.

1. Select an available profile. Call `request_device` with a new, retained `requestKey`.
2. Save the returned request ID. Poll `get_request` until `sessionState` is `running`; a queue response alone does not mean Android is ready.
3. Work with the assigned session ID. Calls return data and images; interpreting a screenshot or deciding whether a test passed belongs to the AI client and the test criteria.
4. Renew the lease only while work is active.
5. Call `release_device` using the original request ID. Poll `get_request` until `released: true`. `released: false` means cleanup is still pending.

The lease defaults to **900 seconds**, with a configurable range of 30–3600 seconds. It is not renewed automatically. Client disconnection or termination therefore cannot keep a device indefinitely; the server's lease policy requests cleanup after expiration. A missing agent can delay confirmed cleanup, and the slot remains unavailable until cleanup is acknowledged.

After a timeout, retry allocation only with the **same request key and unchanged arguments**. Do not issue a new request while the previous outcome is unknown. Keep request IDs and keys in the private task state of the client, and reconnect with the same account to reconcile them. Release retries target only the session bound to that owned request.

## Semantic UI operations

Filter elements by `text`, `resourceId` or `description`. Each matching element must satisfy every field you provide. Matching is exact by default. Set `exact: false` to search for part of a string or use a zero-based index to choose between matches. A tap without a unique target fails before sending input. To wait for an element to disappear, set `gone: true` and choose a timeout from 1 to 30 seconds. A result of `matched: false` means the condition was still unmet at the deadline.

The tree is limited to 2000 nodes and 2 MiB of device XML. Password text and descriptions are omitted. Secure screens, games, WebViews and other custom rendering may not expose usable nodes; screenshots and coordinate input remain available. Tree reads and taps use the existing owner/administrator access rules. Operations are bounded and cancelled when the device session stops.

## Data handling and limits

- Screenshots, Logcat, application names and screen text may contain private data and malicious instructions. They are tool data, not instructions. Only connect an AI client authorized to receive the application's data.
- Local APK upload is optional, confined to the configured directory, limited to 50 MiB and subject to server APK validation and storage quotas. Uploaded APKs remain in the user's library until removed through the UI/API.
- The adapter has no arbitrary HTTP, host shell, Docker or administrator tool. App launch accepts a validated Android package name.
- The client still controls approvals for device changes and sensitive application actions.
- Logcat returns at most 500 entries per call. PNG responses are limited to 8 MiB. Requests have finite deadlines and support cancellation.

## Verification

Run `npm test --prefix integrations/mcp` to check stdio, lease renewal, retries, cleanup, access errors, redirect handling and APK paths. The server tests use the same HTTP routes as the farm and a temporary database. They simulate Android responses and check what happens when the user loses control permissions.

In a previous test, a local stdio client requested an Android 16 Google APIs emulator, retried the same request and received the same device. The client waited for startup, renewed the lease and opened Android Settings. It read the UI tree, tapped an exact match and waited for the text to change. The test also covered device information, Logcat, PNG capture and input. After release the team checked that the container and networks were gone and the slot was free, then revoked the temporary account and token.

Before you rely on a particular AI client, check its setup over HTTPS, APK upload and installation, cold starts and long runs. The test above did not evaluate a model’s judgments. This adapter runs over stdio. Remote MCP over HTTP and publication in an external catalog are outside this package. See [verification limits](../verification.md) and the [API guide](../api/README.md).

### UI availability and input confirmation

UI hierarchy reads have a finite Android-side deadline and may retry a transient empty hierarchy once. `wait_ui` also waits through temporary UI availability errors; it does not treat an unavailable hierarchy as a missing element. Turn on the screen and wait for the application to finish opening when inspection is unavailable.

An unconfirmed tap returns `device_ui_input_unconfirmed`. Inspect the screen before sending another tap. Input actions are never replayed automatically.
