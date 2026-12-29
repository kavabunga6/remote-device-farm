# Verification coverage and limitations

Remote Device Farm is in **alpha**. This page brings together results from several releases. Find a setup close to yours, then use the [installation checklist](release-checklist.md) to plan your own tests. A different image, driver or network configuration can change the outcome even if the Android version is the same.

## Image Kit and integrations

We tested [Image Kit](guides/image-kit.md) with Docker BuildKit on Linux, using a fixture with the same directory structure as an Android SDK. A two-line Dockerfile produced a derived image. The checks covered ramdisk preparation, image labels, isolation from supplier settings and `--check-image`. Asking for a missing package stopped the build. Before publishing a real image, [boot Android on a KVM node and test ADB access](release-checklist.md#live-verification-commands). Measure GPU performance separately.

The [compatibility table](ci/compatibility.md) lists the versions involved. We checked YAML syntax with Maestro 2.14.0, built the Appium driver and received a response from `/status` with Appium 3.9.1, and ran protocol tests against MCP SDK 1.32.3. Earlier device tests apply to the versions identified in the individual guides.

## Verified scenarios

### Installation and recovery

We started a server with an empty database and connected an agent on one Linux host. The restore test used separate volumes on the same physical host. After restoring PostgreSQL, `app_store` and `registry_data`, we checked that the farm could decrypt its settings and read a test APK and registry image.

The [Android recovery test](validation/android-persistence.md#verify-session-recovery) used Google APIs 37.0 for x86_64, KVM and software graphics. It covered two different outcomes.

1. **Android stays up.** With Docker API 1.52, three restarts of the I/O agent and a separate restart of `agent-control` preserved the container, Android `boot_id` and slot. Other runs covered a server restart, recreating the I/O agent and losing the connection long enough for the node to go `offline`. During the outage the farm blocked ADB access and kept the slot reserved.
2. **The user stops a session and saves its data.** After a restart, the server completed a stop request that it had already accepted. The next boot retained the installed package, test file, setting, display resolution and DPI.

In the [disk recovery rehearsal](deployment/android-disk.md#rehearse-a-restore), we extracted the stopped AVD and SD card into a new isolated volume, read the files back and verified their checksums. Booting this restored volume on a standby node still needs a test. These runs did not include a restart of the shared Docker daemon or host, a power failure or a lost disk.

### Images, graphics and streaming

On Google APIs 36.1 for x86_64, we checked phone and tablet startup, the resources Android could see and SELinux. A trusted ADB key granted access. A separate client was denied. A phone also booted with NVIDIA graphics. Other GPUs require independent testing.

The [VP9 and NVENC test](guides/nvenc.md) used Linux with KVM, an RTX 3060, Google APIs 36.1 for x86_64 and Android Emulator 37.2.12. Chrome on the emulator played a local 1080p60 VP9 clip with the screen rotated to 2400×1080. We measured playback at both ends.

- The player dropped 8 of 1,539 frames.
- Chrome on the desktop received the stream over WebSocket and displayed 1,488 distinct frames in 25.05 seconds. That averages 59.4 fps. Individual full seconds ranged from 55 to 60 frames. The longest pause was 66.5 ms.

This was a single session. YouTube did not load video segments on the same build, so its frame rate remains unknown. Concurrent sessions still need measurements.

The experimental VP8 stream ran on Android Emulator 37.2.12 with API 36.1. The server relayed frames and the browser decoded them with WebCodecs. We checked the initial frame on a static screen, reconnects, taps, navigation keys and video continuity after restarting `adbd`. A separate scrcpy audio channel carried a test tone without a second video encoder. We could turn audio back on after an ADB restart. Disconnecting the client removed the process and port forwarding.

The resource-limited builder test used a small image. It executed `RUN`, exported the result, streamed it into the image store and ran the resulting image. Cleanup removed the test resources. The full Android SDK build still needs a run under the same limits.

### Access and networking

- **Interface and permissions.** Desktop checks covered Russian and English, light and dark themes and enlarged text. Two accounts could only access each other's sessions by invitation. We tested shared viewing and control, revocation and expiry. Team tests covered allowed profiles, member limits, queue assignment, renewal and lease expiry.
- **Server and registry.** We checked nginx configuration and authorization for the image management API. Automated tests cover the server's ADB address, hiding node IP addresses without `nodes.view`, denying direct connections by default and revoking access through the TCP relay. If a link expires or is revoked, the server instructs the agent to close WebRTC before the client acknowledges the WebSocket close.
- **Agent installation.** On Linux with Docker already installed, we downloaded the public archive without authentication, verified SHA-256 and built the supplied Dockerfile. The agent got a dedicated Compose project, its own volumes and an automatically assigned ID. Checks covered a reconnect after recreation, WS and WSS with a test certificate authority. Both an untrusted certificate and a revoked token prevented connection. This test stopped before Android boot.
- **Diagnostics.** A second account could not use another owner's UI tree, WebView, traffic inspector, camera or Appium endpoints. We removed the test account afterwards.

#### Connections between the agent and the container

The bridge filtering test ran in a Linux VM with Docker 29.9.3 and synthetic TCP and UDP services. With bridge netfilter enabled and no user policy, new connections were blocked. After the firewall rules took effect, the agent could initiate a connection and receive a reply. The container could not initiate a connection to the agent, even as UID 65534.

The tests also covered data in both directions, previously open TCP connections, reapplying the rules, recovering from a failed update and disabling outbound traffic. With the default container permissions we checked restrictions on raw packets and MAC address spoofing.

On Docker 29.1.3, we checked correction of the actual interface MAC address, Android boot, ADB, PNG capture, VP8 frames and input, including through the server's WebSocket. The container's TCP connections to a test service on the agent were blocked for root and UID 65534. See [the remaining isolation questions](#not-tested) before relying on these results.

### Tools for developers and testers

The following checks ran on Android 16.

| Tool | What the test covered |
| --- | --- |
| MCP | Through the SDK and stdio, we repeated an allocation request, renewed the lease, captured a PNG, read device information and Logcat, sent input and opened Settings. After release we verified cleanup of the container, networks and slot, then revoked the token. |
| Element lookup through MCP | We read the UIAutomator tree, located an exact match, tapped it and waited for the text to change. We captured a PNG and checked that a revoked token no longer worked. |
| Traffic inspector | On a Linux image with Python 3, we tested HTTP 200 and 503, HTTPS CONNECT and a truncated body after HTTP 200. Checks covered previews, query redaction, HAR, PCAP capture, downloading every chunk and the 30 MiB limit. We removed the proxy after the run. The export survived an agent upgrade. |
| WebView | We discovered a debug page, read HTML and ran JavaScript over CDP. |
| Performance | We opened and scrolled through Settings first without collection, then with Docker polling, and finally with a process snapshot and a Perfetto trace. After the container ran out of memory and the slot was released, the API returned the exit code, final sample and log. |
| Managed Appium | We started a W3C session, found and tapped an element, read the tree and took a PNG. Switching to WebView downloaded ChromeDriver automatically and allowed us to run JavaScript. |
| Automation cleanup | We stopped a device with Appium, ChromeDriver and PCAP capture running. We checked that processes, temporary directories, containers, networks and ADB forwards disappeared and the slot became available. |
| APK sets | We selected a device configuration from a signed test `.apks` archive and installed two APKs. Other packages need their own checks. |
| Virtual camera | We uploaded a PNG, adjusted the camera position, received preview frames, decoded a QR code from an app frame and reset the image. |

### CI packages

CLI and adapter tests used simulated API and ADB responses. We checked compilation with the TeamCity 2024.12 SDK, Azure VSIX and CircleCI packaging, Bitbucket Pipe build context, Groovy tests and Maven package installation. Gradle TestKit ran with 8.14.5, 8.14.9 and 9.3.1. A live Jenkins instance ran a smoke test and a cancellation test.

## Not tested

Use this list to plan the remaining checks for your installation.

| Area | What to verify |
| --- | --- |
| New node | Install the agent on a fresh Linux host with an empty Docker cache. Connect to an external HTTPS server with a trusted certificate chain and verify registration and reconnection after restart. |
| Independent image store | Pull and start the image by digest on a second Linux/KVM host or VM with its own Docker daemon and an empty cache. |
| Resource-limited SDK build | Check a full build, Android boot, registry publication, cancellation and cleanup on a dedicated builder. |
| TV, Automotive and Wear | For each required image, test boot, display, input, ADB and cleanup. |
| DRI and legacy adapters | On Intel and AMD, check the selected renderer and the full session lifecycle. Test each legacy base image with the current agent before enabling a profile. |
| Physical devices | Verify a full reset on each model and look for any data from the previous account. Give two independent accounts ADB access in successive leases and confirm revocation on release. |
| Identity and notifications | With live Keycloak/OIDC and LDAP/LDAPS providers, test sign-in, sign-out, account mapping, permissions and provider failures. Check webhook delivery, signatures, retries and error handling at the receiver. |
| Connectivity and idle release | Interrupt a gesture, rotate the screen and check audio playback and synchronization. Check that the idle policy releases the slot and removes the container even with ADB connected. |
| Load and external networks | Measure CPU, memory and disk usage during sustained multi-user activity with the queue, Logcat and sessions. Test WAN and TURN outside the LAN with delay, loss and limited bandwidth. |
| Native streaming | Try other emulator versions, TV and tablet images, rotation, text input, long runs, audio synchronization and live revocation of shared links. Compare latency with scrcpy. |
| Appium and UIAutomator | Repeat the checks with other WebDriver clients and Android and WebView versions. Cover concurrent sessions, UIAutomator cold starts, long workflows with element lookup, complex APK sets and multiple cameras. The previous run used one debuggable APK, 2 GiB of guest RAM and a 6 GiB container limit. |
| Infrastructure failures | After Docker failure or a host reboot, check ownership, cleanup state and detection of leftover resources. |
| External MCP clients | Check HTTPS connections, permissions in each client, APK upload and installation, model interpretation of the screen and long unattended workflows. |
| [CI systems](ci/README.md) | Verify installation, job execution, reports and cancellation in TeamCity, GitHub Actions, GitLab, Azure, CircleCI and Bitbucket. For Jenkins, test agent loss, restart and parallel jobs. Run instrumentation tests with the Android Gradle Plugin and SDK separately. |

**Keep physical device rentals disabled** until every model passes reset and reprovisioning checks. Validate network policy and load limits on your own installation before granting access to untrusted users.

The network tests used synthetic services and credentials. Tests with the standard `DockerClient` covered removing processes, anonymous volumes and networks and recreating a container without old files. These results establish only part of the isolation boundary. Outstanding risks include malicious APKs or guests, KVM or GPU isolation failures, residual ADB data, agent compromise and configuration errors at the network perimeter. The tests excluded privileged containers and additional network capabilities.

## Limitations

- UIAutomator may need time to read the tree after an app opens. If the API returns `503 device_ui_unavailable`, wait for the screen to load and retry the read. The farm never replays input automatically.
- WebView and software rendering need memory in addition to the Android allocation. Start with the [resource settings](guides/administration.md#container-and-android-resources) and measure the application under load.
- The farm supports one server instance. [Quick Boot and Android snapshots](guides/boot-and-snapshots.md) need a compatible image and node. The standard agent does not support privileged emulator containers.
- The video bitrate does not adapt to network bandwidth automatically. Application roles do not synchronize with external directory groups.
- Physical device rentals have no queue or model and OS filters in the launch dialog. The CLI uses the profile's CPU and memory limits without per-session overrides. Starter profiles remain disabled until compatibility is confirmed.

## Automated checks

The [project tests](development.md) cover APIs, permissions, migrations, agent behavior, resource limits, ADB transport and the interface. The API and UI suite uses real HTTP routes, authentication, a temporary PGlite database and simulated agent RPC. The agent package tests check archive and metadata delivery, SHA-256, server and token registration, rejection of a mismatched ID and token revocation. MCP tests exercise the SDK, stdio and HTTP against a temporary database.

Streaming tests cover RTP assembly, queue limits, start cancellation, revoking control and switching codecs. Performance tests check that polling pauses on a hidden tab and that a user can open a snapshot from lease history. To verify Android boot, hardware graphics and physical device cleanup, follow the [installation checklist](release-checklist.md) and [security requirements](../../SECURITY.md).

### Outbound proxy

API tests cover permissions, encrypted credentials that never appear in responses, partial updates, validation and forwarding settings to the selected builder. Relay checks exercise HTTP reads, authenticated CONNECT, HTTPS proxy certificate and hostname verification, child process arguments and direct mode. If authentication fails, the relay refuses to fall back to a direct connection.

Builder tests check secret mounts, credential-free arguments and cleanup. Catalog tests check separate cache keys per proxy and redaction in saved checkpoints. For `NO_PROXY`, tests cover normalization, saving and deleting rules, matching a domain, subdomain or IP address, rejecting similar hostnames and omitting proxy credentials from direct requests.

Browser checks included editing settings, keeping existing credentials, explicitly removing them and resetting the form. They covered both themes, narrow screens, large text and right-to-left layouts.

On Windows and Linux, native command-line tools retrieved the Google SDK catalog through an authenticated HTTP proxy and directly under a `NO_PROXY` rule. The manifest test held 48 connections open together. The build process normalizes Windows line endings before packaging shell scripts.

On Linux, curl retrieved identical files through the proxy and directly. APT refreshed its repositories with `NO_PROXY` even when the configured proxy was unreachable. The farm matches bypass hosts explicitly to avoid differences in how APT releases handle suffixes and wildcards.

Corporate TLS interception, corporate CA installation and a full emulator image build through that proxy still need verification.

### Upgrading the scrcpy server to 5.1

The agent image pins [scrcpy 5.1](https://github.com/Genymobile/scrcpy/releases/tag/v5.1) and the SHA-256 of the server binary. We compared the media header and control message formats with the 5.1 source. This version places a timeout on sending video and audio. Repeat the device checks when changing versions.

Start with one idle test agent. On a regular AVD, check the first frame, rotation, tapping, text input, Opus and AAC audio, reconnecting and releasing the lease. If a check fails, restore the previous agent image.
