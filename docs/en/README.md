---
aside: false
pageClass: wiki-index
prev: false
next: false
---

# Device Farm wiki

Already have a farm account? [Start Android and test your app](guides/first-test.md). If you’re setting up a farm for your team, [start with the Linux installation guide](deployment/first-run.md).

## What would you like to do?

- [**Install the farm** Prepare Linux, secure the network and start the server and agent.](deployment/first-run.md)
- [**Build an Android image** Choose an SDK package, publish a build and check its profiles.](guides/build-android.md)
- [**Use a vendor image** Import an existing Android SDK with a two-line Dockerfile.](guides/image-kit.md)
- [**Test an APK** Start a device, install your app and collect evidence for a bug report.](guides/first-test.md)
- [**Save a session** Resume work after a shutdown or return to a named snapshot.](guides/boot-and-snapshots.md)
- [**Tune video** Check the GPU, VP9 playback and screen streaming.](guides/nvenc.md)
- [**Automate tests** Connect Maestro, Gradle, Appium or your CI platform.](ci/README.md)
- [**Upgrade and recover** Back up the farm, upgrade components and test a restore.](deployment/maintenance.md)
- [**Reclaim space** Remove a session, snapshot, profile, image or the entire installation.](deployment/removal.md)

## Common questions

| Question | Where to look |
| --- | --- |
| Why is my request waiting? | [Queues and slots](guides/sessions.md#start-a-session) · [Capacity](guides/node-scaling.md) |
| Where do I find the address for `adb connect`? | [Connect ADB](guides/sessions.md#connect-adb-from-your-computer) |
| How do I block direct internet access? | [Emulator proxy](guides/emulator-proxy.md) |
| How do I keep my apps and settings? | [Saved sessions](guides/virtual-phones.md) · [Quick Boot and snapshots](guides/boot-and-snapshots.md) |
| Can I return to a previous image? | [Roll back a build](guides/images.md#roll-back-a-build) |
| How can my code start and stop a device? | [API and CLI](api/README.md) · [OpenAPI](../api/openapi.yaml) · [MCP](ci/mcp.md) |
| Where can I investigate a failure? | [Troubleshooting](troubleshooting.md) · [Session diagnostics](guides/session-diagnostics.md) |

## How the farm works

When you request a device, the **server** checks your permissions and looks for a **node** running a compatible agent. Each running **session** occupies one **slot** on that node. If all suitable slots are busy, your request waits in a queue.

Your **profile** determines which build of the Android emulator **image** the agent uses and how much CPU, memory and storage the device gets. When you finish, save the session if you want to keep your installed apps and settings.

- **Administrators** can configure [HTTPS and sign-in](deployment/server.md), [nodes](deployment/agent.md), the [registry](deployment/registry.md) and [permissions](guides/roles.md), then [measure capacity](validation/android-capacity.md).
- **Testers** can [control and record a device](guides/sessions.md), [install APK sets](guides/apk-sets.md), [inspect traffic and WebViews](guides/device-debugging.md) or browse [interface screenshots](screenshots/README.md).
- **Developers** can [run the project locally](development.md), [check integration versions](ci/compatibility.md), explore the [server protocol](reference/server.md), [translate the interface](guides/localization.md) and [publish the wiki](site.md).

## Before you share the farm

Review [network isolation](../../deploy/firewall/README.md), [USB device requirements](device-providers.md), [security boundaries](../../SECURITY.md) and [verification results](verification.md) before granting device access.

[Russian edition](../README.md) · [Release checklist](release-checklist.md) · [Contributing](../../CONTRIBUTING.md) · [License](../../LICENSE) · [Third-party components](../../THIRD_PARTY.md) · [Dependencies](../security/dependency-licenses.json)
