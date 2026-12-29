# Remote Device Farm

[English wiki](https://kavabunga6.github.io/remote-device-farm/en/) · [Вики на русском](https://kavabunga6.github.io/remote-device-farm/) · [Android Image Kit](https://kavabunga6.github.io/remote-device-farm/en/guides/image-kit.html)

For instructions matching this checkout, read the [English](docs/en/README.md) or [Russian](docs/README.md) guides in the repository.

Run Android emulators on your own Linux/KVM servers and use them from a browser, CI or an AI assistant. The interface supports [12 languages](docs/en/guides/localization.md), including English and Russian.

**Alpha.** APIs and deployment settings may change. See the [verification matrix](docs/en/verification.md).

## What the service offers

| Feature | What it provides |
| --- | --- |
| **MCP for AI assistants** | Request a device, install and open an APK, inspect screenshots, UI trees and Logcat, find or tap elements, wait for UI changes and release it through a [local stdio MCP package](docs/en/ci/mcp.md). |
| **Browser device control** | Android screen, tap/swipe/text input, APK installation, screenshots, recording and device settings. [Sessions](docs/en/guides/sessions.md) |
| **Session workspace** | Side-by-side by default, with a full-page Desk for moving and resizing windows, detaching tools, panning, zooming and saving arrangements. [Workspace guide](docs/en/guides/sessions.md#workspace) |
| **ADB and session sharing** | Connect local development tools using personal ADB keys; share a session for viewing or control with expiration and revocation. [Access guide](docs/en/guides/sessions.md) |
| **CI integrations and Gradle** | Reusable packages for seven CI platforms, a Gradle plugin, and Maestro/Appium examples. [Setup and validation](docs/en/ci/README.md) |
| **Managed Appium (experimental)** | A session-scoped WebDriver API with a pinned Linux worker image; live automation remains under validation. [Status and limits](docs/en/ci/managed-appium.md) |
| **Virtual camera** | Upload an image to a compatible emulator's virtual scene for camera tests. [Requirements and verification](docs/en/guides/virtual-camera.md) |
| **Device pool and automation API** | Multiple worker nodes, resource limits, queues, explicit leases, team profile access and per-member quotas. [API](docs/en/api/README.md) |
| **GPU acceleration** | Software rendering or GPU modes using NVIDIA/CUDA and DRI, according to node capabilities. [Agent and GPU](docs/en/deployment/agent.md) · [NVDEC playback and NVENC streaming](docs/en/guides/nvenc.md) |
| **Own image registry** | Build emulator images from the SDK catalog; manage versions, node caches, retention policies and cleanup from the UI. [Images](docs/en/guides/image-management.md) |
| **Application library and diagnostics** | Store APKs and APK sets, select compatible .apks parts, inspect Logcat and WebViews, capture HTTP/HTTPS connection metadata, export HAR and retain startup/stop diagnostics. [Guides](docs/en/README.md) |
| **Access administration** | Custom roles and permissions, users, personal API tokens and configurable authentication providers. [Security](SECURITY.md) |
| **Per-session network policy** | Separate management and egress networks. The Linux node firewall permits agent-initiated control and blocks container-initiated access to the agent, host and other sessions. Requires the [node policy](deploy/firewall/README.md) and default container restrictions; [verification limits](docs/en/verification.md). |
| **Self-hosted deployment** | Docker Compose for a single host or separate server and Linux/KVM agents, with HTTPS and backup/restore tooling. [Deployment](docs/en/deployment/server.md) |

MCP ships from source as a local stdio adapter. CI packages also ship from source; external client/controller validation is incomplete. GPU and authentication-provider verification depends on the environment. [Tested and Not tested scenarios](docs/en/verification.md).

## CI and test automation

Use a shared device pool for Android tests across projects. Native reusable integrations are included for [TeamCity](docs/en/ci/teamcity.md), [GitHub Actions](docs/en/ci/github-actions.md), [GitLab CI](docs/en/ci/gitlab-component.md), [Jenkins](docs/en/ci/jenkins-library.md), [Azure Pipelines](docs/en/ci/azure-pipelines.md), [CircleCI](docs/en/ci/circleci.md) and [Bitbucket Pipelines](docs/en/ci/bitbucket-pipelines.md). A [Gradle plugin](docs/en/ci/gradle.md) and [Maestro](docs/en/ci/maestro.md)/[Appium](docs/en/ci/appium.md) examples support application test workflows.

The [Bash CLI](docs/en/api/README.md#ci-helper) queues device requests, connects ADB, renews the lease during tests and releases the device after completion or cancellation. The examples include artifact collection. All packages use the same CLI and are available from source. Check which configurations have been tested with a live CI controller and an Android project before rollout. [Setup and verification status](docs/en/ci/README.md).

![Desk with a large emulator, console and detached Logcat](docs/screenshots/desk-logcat-dark.png)

[Desk examples](docs/en/screenshots/README.md#desk) · [Screenshot gallery](docs/en/screenshots/README.md)

## Quick start

For a new farm on one Linux host, follow the [installation guide](docs/en/deployment/first-run.md). The example below uses Docker Engine 28 or later, Compose 2.30 or later with BuildKit, Node.js 24, Git, OpenSSL and access to `/dev/kvm`. To build an image from the catalog, allow at least 35 GiB of free space on the Docker storage partition and 12 GiB of available memory. For an existing installation, use the [upgrade procedure](docs/en/deployment/maintenance.md).

```bash
git clone https://github.com/kavabunga6/remote-device-farm.git &&
  cd remote-device-farm &&
  umask 077 &&
  node scripts/init-local.mjs &&
  sudo modprobe br_netfilter &&
  sudo sysctl -w net.bridge.bridge-nf-call-iptables=1 &&
  sudo sh deploy/firewall/rdf-egress-firewall.sh apply &&
  sudo sh deploy/firewall/rdf-egress-firewall.sh status &&
  docker compose -f compose.yaml -f compose.agent.yaml -f compose.override.yaml up -d --build --wait --wait-timeout 480
```

Open [http://localhost:8088](http://localhost:8088). Sign in as **admin** with `LOCAL_ADMIN_PASSWORD` from the generated `.env` file.

1. In **Nodes**, check that the agent is online. Allow **4 CPU cores and 6 GiB per slot** for recent phone and tablet profiles.
2. Review the [Android SDK/package terms](THIRD_PARTY.md#android-downloads-and-image-publication). In **Device profiles → Image catalog**, select an Android image and start a build. A single eligible node is selected as builder automatically.
3. After build validation and registry upload, enable the profile and create a session.

Initial image downloads and builds take several minutes. Later sessions use cached images.

Install the [persistent Linux node firewall](deploy/firewall/README.md) before allocating devices. New management networks disable Docker inter-container communication; the policy enables agent-initiated control. The agent archive includes the firewall scripts and matching policy resource. When upgrading, install the policy first, update both `agent` and `agent-control`, then recreate older sessions; legacy management networks are rejected.

> **Warning: prebuilt emulator images.** Third-party images, including vendor-published images, may disable ADB authentication or ignore supplied keys. A successful boot, a pinned digest or an ADB key environment variable does not establish that authentication is enforced. Before enabling a profile, verify that the emulator itself accepts a trusted key and rejects an independent untrusted client. Keep ADB, gRPC and emulator console endpoints isolated behind the service's access controls. [Image security requirements](docs/en/guides/images.md#third-party-images).

HTTP and registry ports bind to loopback. Remote access and additional nodes require a reachable HTTPS address and trusted certificates. ADB access uses the authenticated server proxy. Backups must include PostgreSQL, `app_store` and `registry_data`; store `SECRETS_KEY` separately.

Additional Linux nodes can [download the agent archive directly](docs/en/deployment/agent.md#option-2-install-from-an-archive) without signing in. Issue a separate token in **Nodes → Connect a node**, then set the server address and token on that node.

## Verification

| Scope | Status |
| --- | --- |
| Linux single-host installation, server/agent connection, backup and restore | Tested |
| Google APIs / API 36.1 phone and tablet boot, ADB authentication; NVIDIA on phone | Tested |
| Sign-in in all 12 languages and both themes; selected administration screens, language switching, API and lifecycle checks | Tested |
| Two-account access isolation, screen sharing, revocation and expiration | Tested |
| Team profile access, per-member quotas, queue assignment and explicit leases | Tested |
| Bounded image builder: small image, export/import and cleanup | Tested; full SDK builds incomplete |
| UI-tree MCP, WebView inspection, signed APK sets and virtual-camera QR | Tested on one Android 16 Google APIs phone image |
| HTTP/CONNECT metadata, HAR, proxy restoration and agent recovery | Tested on the same image |
| PCAP packet capture | **Not ready** — [known limits](docs/en/verification.md#limitations) |
| Additional deployment scenarios | **Not tested** — [verification matrix](docs/en/verification.md#not-tested) |

[Verification details and limitations](docs/en/verification.md). Physical-device rental requires a validated full reset/reprovisioning procedure for each model. Boot snapshots and privileged emulator containers are not available.

## Documentation

[Device Farm wiki](docs/en/README.md) · [First installation](docs/en/deployment/first-run.md) · [Build Android](docs/en/guides/build-android.md) · [Use a vendor SDK with Image Kit](docs/en/guides/image-kit.md) · [Run the first test](docs/en/guides/first-test.md) · [Upgrade and restore](docs/en/deployment/maintenance.md) · [Uninstall](docs/en/deployment/removal.md)

Download the standalone **device-farm-wiki** artifact from CI or [build it locally](docs/en/site.md). The **android-image-kit** artifact contains the source bundle and its checksum. It does not redistribute the Android SDK.

[Server, HTTPS and backups](docs/en/deployment/server.md) · [Agent and GPU](docs/en/deployment/agent.md) · [Registry](docs/en/deployment/registry.md) · [Profiles](docs/en/guides/images.md) · [Sessions](docs/en/guides/sessions.md) · [API](docs/en/api/README.md) · [OpenAPI](docs/api/openapi.yaml) · [CI integrations](docs/en/ci/README.md) · [Development](docs/en/development.md)

[Вики на русском](docs/README.md) · [Server configuration](.env.example) · [Agent configuration](.env.agent.example)

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Apache-2.0](LICENSE) · [Third-party terms](THIRD_PARTY.md)
