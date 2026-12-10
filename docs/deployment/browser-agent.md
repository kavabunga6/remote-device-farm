# Browser-Only Agent (Trusted Lab)

This experimental agent runs natively on a dedicated Linux host with Node.js 22+
and the host Docker CLI. It is not a production deployment or a hostile-tenant
security boundary. Docker access is root-equivalent. Do not share the node with
untrusted workloads. Browser workers never receive a Docker socket, broker token,
ADB keys, host mounts, or session-supplied entrypoint options.

## Worker Image

From the repository root, build the Chromium or Firefox-ESR worker source:

```sh
docker build --pull -t rdf-browser-worker:bookworm-2026-12-01 agent/browser-worker
docker build --pull -f agent/browser-worker/Dockerfile.firefox -t rdf-browser-firefox:bookworm-2026-12-01 agent/browser-worker
```

Both use Debian bookworm-slim, UID 1200/GID 1201, Xvfb, Openbox, FFmpeg,
xdotool and Python; worker files live under `/opt/browser-worker`. Chromium uses
distribution-matched chromium/chromium-driver. Firefox uses firefox-esr and
geckodriver **v0.37.1**, downloaded with architecture-specific SHA-256 verification.
BuildKit supplies `TARGETARCH` automatically for amd64/arm64; no manual build arg
is needed. These are not Selenium images.

Workers run a headed browser on a real Xvfb desktop, defaulting to 1920x1080.
FFmpeg captures the full desktop as H.264 using `libx264` at a **60 FPS target**, not a guaranteed actual
rate. Read-only server-relayed WebSocket video is independent of manual/automation
WebDriver ownership and creates no driver or WebDriver `POST`. WebCodecs viewing
requires a secure context and runtime H.264 decoder support; validate actual Linux
deployment/client playback. Browser audio and direct WebRTC are not implemented yet.
Screenshots are standard WebDriver artifacts only; the UI does not poll them.

Separate [Chrome for Testing and Edge recipes](browser-images.md) require
operator-selected exact browser/driver versions and approved archive hashes.
No prebuilt images or live-validated vendor builds are supplied. Build, audit and
preload pinned compatible workers. Resource requests and standard WebDriver entry
select configured inventory through the shared queue; there is no automatic version
download/resolver. See [browser sessions](../guides/browser-sessions.md).
Native Windows/macOS workers, Safari/`safaridriver`, generic CDP/BiDi automation
endpoints and native Playwright remote protocol are not implemented; Playwright
WebKit is not Safari. The separate [manual Chromium DevTools channel](../guides/browser-sessions.md#devtools)
requires a rebuilt worker/agent and an isolated frontend origin.

## Desktop video quality

The worker captures a native desktop, without a video enlargement filter. New
workers default to 1920x1080, a 60 FPS capture target and H.264 CRF 18. The encoder
uses two encoding threads, a 12 Mbps VBV maximum rate and a 6 Mbit VBV buffer.
The IDR interval is half the target FPS rounded down, approximately half a second;
configuration repeats with keyframes and B-frames are disabled.
These are encoding targets, not a promise of 60 delivered frames on two CPUs or
under load. The displayed FPS counts decoded frames. Container CPU, memory, swap,
PID and security limits are unchanged; overloaded nodes need a lower capture
target or fewer concurrent slots, not relaxed isolation.

Operators can set these environment values in the pinned **worker image**:

| Setting | Default | Accepted values |
| --- | --- | --- |
| `RDF_BROWSER_DESKTOP_SIZE` | `1920x1080` | `1280x720`, `1600x900`, `1920x1080` |
| `RDF_BROWSER_VIDEO_FPS` | `60` | Integer 15–60 |
| `RDF_BROWSER_VIDEO_CRF` | `18` | Integer 18–26; lower retains more detail |
| `RDF_BROWSER_VIDEO_MAX_BITRATE` | `12000000` | Integer 2000000–16000000 bits/s |

These are worker-image settings, not agent environment keys or session capabilities.
Bake overrides into an approved worker image and pin its new digest. Invalid values
fail startup. Session requests cannot supply encoder parameters.
The same validated size configures Xvfb, capture and input bounds. An explicit
`1280x720`/`30` setting is a lower-cost option. Updated agents read the worker's
format headers; older workers without them remain 1280x720/20 rather than being
advertised as HD. Upgrade the worker, agent, server and frontend together before
using the larger desktop and recording frame rate.

Canvas backing dimensions follow the decoded, cropped display frame, including
1088-coded/1080-visible H.264. Screen/Desk may still fit that image to the available
CSS area. A high-DPI or larger display can exceed the 1920x1080 pixel ceiling;
enlargement cannot recover detail beyond the native capture. Local synthetic
FFmpeg/WebCodecs checks cover the HD path. The short live animation check below
does not establish sustained performance; measure the intended workload on each
node. See [verification](../verification.md).

Build or pull an audited version before starting. Configure a non-`latest` explicit
tag, preferably an immutable `@sha256:` digest. The runtime uses `--pull never`.
Tags, Debian bases and APT browser packages are mutable. Chromium and Firefox
package versions are not pinned by these Dockerfiles; geckodriver's checksum does
not pin Firefox. Production use requires immutable digest pinning and operator
audit of the resulting browser/driver versions and dependencies, plus regular
security rebuilds; this does not establish production readiness. Source tests do
not establish image-build reproducibility or Docker/network isolation. The
bounded live Chromium check is described under [Verification](#verification).

## Sandbox and Network Prerequisites

The host must support each browser's sandbox, including Chromium's unprivileged
user namespaces, under the nonroot user, dropped capabilities and
`no-new-privileges`. Verify headed sessions and sandbox status with the exact
image, kernel, Docker, seccomp and LSM policy. `/status` proves driver readiness,
not browser sandbox operation.

An operator can supply `AGENT_BROWSER_SECCOMP_PROFILE` as a normalized absolute
path to an audited seccomp JSON profile, readable by the host Docker CLI. The
agent passes this only as the runtime's trusted `seccompProfile` option; no
session request can select it. The profile must allow the user-namespace
operations required by this Chromium build without disabling its sandbox.
Without a profile, Docker's effective default policy must support those
operations. A path passing configuration validation does not establish that
the file exists, is readable, or is an effective sandbox policy; check these on
the actual host before use. Do not use `unconfined`, add capabilities, run
privileged, or add `--no-sandbox` as a workaround. After independently verifying
sandbox operation with the exact image/runtime/host policy, explicitly set
`AGENT_BROWSER_SANDBOX_VERIFIED=1`; the default blocks startup. This attestation is
an operator prerequisite, not an automatic sandbox test.

Before enabling slots, install and verify host firewall rules on **IPv4 and IPv6**
that block worker access to the host (including published ports and metadata),
other Docker bridges, private/LAN networks, and unintended destinations while
allowing intended public egress and established agent replies. Docker ICC=false
alone is insufficient. Agent and daemon must share the host loopback namespace;
do not point the CLI at a remote Docker daemon. Even with these controls, only
trusted lab users and trusted test destinations are supported.

Each new browser session uses a dedicated bridge named `rdfb<11 hex>` with
inter-container communication disabled. The runtime verifies the exact bridge
name, network identity and isolation options before creating or starting a
worker. The Android `rdfe`/`rdfm` firewall does not cover these browser bridges.
Use the separate browser policy from the repository root:

```sh
sudo sh deploy/firewall/rdf-browser-firewall.sh apply
sudo sh deploy/firewall/rdf-browser-firewall.sh status
```

Apply it after Docker starts and before offering browser slots. Both protocol
families must already have working bridge filtering and a first-rule
`FORWARD` jump to Docker's `DOCKER-USER` chain. The script checks these before
changing rules; it does not enable sysctls or modify Android policy. It requires
matching IPv4/IPv6 firewall backends and one physical Ethernet default uplink;
multiple defaults, tunnels and bridge uplinks fail closed. Reapply after Docker
restarts or the uplink/connected routes change. A reviewed maintenance container
can apply the policy in the host network namespace with only `NET_ADMIN` and a
read-only script mount; it does not need privileged mode, host PID access, a
Docker socket or a host-root filesystem mount.

The browser policy blocks worker connections to the host, other bridges,
directly connected LAN ranges and special-use IPv4 destinations. Public IPv4
egress may continue through the verified uplink. IPv6 application traffic is
blocked; only local Neighbor Solicitation/Advertisement with code 0 and hop
limit 255 are allowed for address resolution. Host-initiated control replies
are accepted in the conntrack reply direction. Neither existing
worker-originated connections nor generic `RELATED` traffic bypass a deny.

Before enabling capacity, verify all of the following with the actual image,
host and policy:

- host-network agent connections to both loopback-published worker ports,
  WebDriver commands and desktop video/input;
- intended public IPv4 HTTPS and DNS resolution;
- denied new worker connections to live host-gateway and peer-container targets
  on IPv4 and IPv6, plus management endpoints, with independent successful controls
  before and after the probes.

Use the worker's nonroot identity for probes. A failed positive control makes
the isolation result inconclusive. Docker's embedded DNS can forward through
the daemon; packet filtering alone does not attest that indirect path or a
complete tenant boundary. A failed apply retains DROP guards. Investigate and
reapply; do not remove guards to make a connection test pass. The explicit
`remove` operation refuses to run while `rdfb` interfaces exist. Older workers
without the verified bridge policy must be cleaned up and recreated.

The desktop HTTP service accepts privileged video/input requests only with one
canonical `localhost`, `127.0.0.1` or `[::1]` Host authority and an optional port
from 1 to 65535. It rejects any Origin or Sec-Fetch-* header. Readiness remains
available at `/health`. These checks supplement network isolation and do not
authenticate native processes in the worker. Rebuild worker images to include
changes to the service or driver startup options; updating the agent alone does
not replace worker code.

The Chromium/Chrome entrypoint supplies ChromeDriver with the explicit
`--allowed-origins=http://localhost:4444` allowlist. Its upstream HTTP and
WebSocket checks reject non-loopback and `null` origins with this non-empty list;
other loopback origins remain allowed by the upstream policy.
The trusted agent omits Origin and sends the fixed `Host: localhost:4444`.
Host handling remains defined by the driver: requests without Origin can still
accept an absent Host or a worker interface authority. Recheck these semantics
when auditing a pinned driver version; network isolation remains required.

Before discovery, recovery or worker creation, the runtime inspects the Docker
CLI's effective context and accepts only a normalized absolute Unix socket URL.
This includes rootless sockets such as `unix:///run/user/1001/docker.sock`.
TCP, SSH and named-pipe endpoints are rejected. The selected socket is pinned
for that runtime; changing the CLI context afterwards does not redirect commands
or cleanup. Resolution failure prevents daemon operations, and a different
daemon selection requires an agent restart. The runtime does not change the
operator's Docker context or configuration. Docker's usual
[context and environment precedence](https://docs.docker.com/reference/cli/docker/#environment-variables)
is used for the initial selection.

A local Unix socket alone does not establish a shared loopback namespace: a
socket can be forwarded or served by a VM. The operator must still verify the
intended daemon, sandbox, cgroup resource enforcement and network isolation.

## Configuration and Start

Use `.env.browser.example` as the schema for a separate, access-restricted
`.env.browser` in the repository root. Issue a **separate node token**, not an
Android agent's token or a user API token. Keep `AGENT_ID`, the Docker daemon, and
the absolute persistent `AGENT_STATE_DIR` stable. Only one agent may own this
identity/state directory on the daemon. For a newly issued token, leave `AGENT_ID`
unset so the existing helper derives the ID expected by the server. Record the
returned host ID. When rotating credentials for that existing node, set `AGENT_ID`
to that exact ID; do not invent a different ID or change the Docker owner.

Run the agent as a dedicated **non-root service account** already approved to use
the intended local Docker daemon. That account needs read access to this checkout
and write access to its dependency directory during installation. From the
repository root, install the locked agent dependencies before first start:

```sh
npm ci --prefix agent
```

The sample `AGENT_STATE_DIR=/var/lib/remote-device-farm/browser-lab-01` is not
writable by an ordinary account until an administrator provisions the directory
and its parent access for that account. For a **new node**, an alternative is a
private persistent directory under the service account's existing home. Run this
bootstrap as that service account, not with `sudo`:

```sh
(
  set -eu
  test "$(id -u)" -ne 0
  test -d "$HOME"
  test "$(stat -c %u -- "$HOME")" = "$(id -u)"
  rdf_state_dir="$(cd "$HOME" && pwd -P)/.rdf-browser-lab-01"
  umask 077
  mkdir -m 0700 -- "$rdf_state_dir"
  test ! -L "$rdf_state_dir"
  test "$(stat -c %u -- "$rdf_state_dir")" = "$(id -u)"
  test "$(stat -c %a -- "$rdf_state_dir")" = 700
  test -r "$rdf_state_dir" && test -w "$rdf_state_dir" && test -x "$rdf_state_dir"
  rdf_access_probe="$(mktemp "$rdf_state_dir/.access-check.XXXXXXXX")"
  rm -- "$rdf_access_probe"
  printf 'AGENT_STATE_DIR=%s\n' "$rdf_state_dir"
)
```

The final-directory `mkdir` is exclusive: an existing directory stops the block
without changing its permissions, ownership or contents. The write check creates
and removes only its own temporary file. Copy the printed **literal absolute**
path into `.env.browser`; Node's `--env-file` does not expand `$HOME`, `~` or shell
substitutions. Keep this directory on persistent local storage, not a temporary
home or disposable container layer.

For an existing node, reuse its original directory and service account. Do not
run first-install bootstrap, delete mutation state, change the configured path or
recursively change ownership to bypass an access failure. Resolve the ownership
and any outstanding cleanup with the operator using the recovery procedure below.

After configuring the separate node token, approved images and verified sandbox
settings in `.env.browser`, start from the repository root as the same non-root
account:

```sh
node --env-file=.env.browser agent/src/browser-agent.mjs
```

Alternatively, `npm --prefix agent run start:browser` inherits the environment;
it does not load `.env.browser`. Slots must be 1..16; agent names at most 120 characters.

Configure `AGENT_BROWSER_PROFILES` as a JSON array of operator-only objects:

```text
[{"id":"chromium","browserName":"chromium","image":"rdf-browser-worker:bookworm-2026-12-01","slots":1},{"id":"firefox","browserName":"firefox","image":"rdf-browser-firefox:bookworm-2026-12-01","slots":1}]
```

The shape is `{id, browserName, browserVersion?, image, slots}`. IDs are unique
lowercase components separated by hyphens; names are `chromium`, `chrome`,
`firefox` or `edge`. Each profile has 1..16 slots, with at most **16 total per
agent**. Inventory IDs are `<id>-<slot>`. The optional `browserVersion` must be
the exact version string returned by that image's real driver. Wildcards are not
supported. Do not add an `esr` suffix unless the driver actually returns it.
Omitting the version leaves it unpinned, without automatic version selection.
An image tag or configured version is not proof of the installed binary version:
when pinned, the gateway rejects a mismatching driver-returned `browserVersion`.
Users can request only that exact configured version on the selected slot.

Do not mix profiles with legacy `AGENT_BROWSER_IMAGE`/`AGENT_BROWSER_SLOTS` (Chromium
only). Images need an explicit non-`latest` tag or digest; production requires audited digests.
The agent factory passes the same profiles to both provider and Docker runtime.
The runtime publishes **both 4444 (driver) and 9000 (desktop/media/input) to host
loopback only**, never public interfaces. Readiness checks require `/status` and
desktop `/health`. Worker HTTP uses `node:http` with a fixed internal
`Host: localhost:4444` for Gecko compatibility (desktop input uses port 9000).
Do not expose worker ports directly or accept client-supplied runtime options.

Broker URLs use `AGENT_SERVER_URL` or `AGENT_BROKER_URL` and `/agent/connect`.
Outbound WebSocket connections authenticate with `Authorization: Bearer`.
Use WSS with certificate verification. `NODE_EXTRA_CA_CERTS` is inherited for
private CAs. Disabling TLS verification is rejected. For local tests only,
`AGENT_BROWSER_ALLOW_INSECURE_LOCALHOST=1` permits WS to exact loopback hosts.
`AGENT_BROWSER_ALLOW_INSECURE_LAB_WS=1` explicitly permits plaintext WS on a
trusted isolated lab network, exposing credentials to that network; prefer WSS.
Neither option disables certificate verification for WSS.

For an explicitly trusted private broker certificate, optionally set
`AGENT_BROWSER_TLS_PIN_FILE` to a normalized absolute path containing exactly
one PEM **server certificate**, verified independently before installation.
This option requires WSS and Node.js 22.9+ (or a newer supported major). It
replaces the CA trust list for this broker connection with that certificate and
enables partial-chain trust; TLS verification remains enabled. The normal
hostname check, certificate validity period and exact peer-certificate DER
match must all succeed before the WebSocket HTTP upgrade sends credentials.
It does not trust another certificate with the same key or disable verification
for other connections. When unset, normal system/extra-CA verification applies.

The file must be a readable regular file with one hard link, at most 64 KiB,
with no symlink at the file itself. On Linux it must be owned by root or the
agent account and must not be writable by group or others. The agent loads
the pin at startup, uses separate TLS connections on reconnect, and checks its
validity again during each handshake. Certificate rotation requires verifying
the new server certificate, updating the file and restarting the agent. This
option does not fetch certificates or establish trust from a failed handshake.

The gateway is `createBrowserWebDriverGateway` in `agent/src/browser-webdriver.mjs`.
The provider forwards broker deadlines to this gateway. Browser container/runtime,
HTTP transport and provider are separate modules, each under 250 lines; the runtime
applies the optional operator-selected seccomp profile. Deploy the agent, provider,
gateway and worker from the same revision; mixing revisions is not supported.

## Lifecycle and Recovery

Hello/heartbeat messages advertise zero Android slots, architecture, `kvm:false`,
the browser provider inventory, and full active session descriptions. They never
advertise Android node-policy version 1. Commands include start, stop, kill,
webdriver, browser-input, stream-start/stop and video-keyframe, with UUID
request/session IDs. WebDriver/input work is bounded and serialized per session;
media runs independently. Stop cancels startup and active work before waiting
for the queue. Maintenance reconciles vanished workers and retries cleanup
without delaying heartbeats.

WebDriver and browser-input require broker-issued `deadlineAt` Unix milliseconds.
Missing, invalid or expired deadlines are rejected before admission and at dequeue.
The deadline is passed in provider context, not client WebDriver parameters. The gateway uses
the earlier of its own bounded request timeout and the broker deadline for
individual request cancellation; this deadline does not abort the session lease.
Start, stop and kill remain compatible with commands that omit a deadline.

Explicit manual OS input enters through
`POST /api/sessions/SESSION_ID/browser/input` and requires a matching manual
WebDriver controller. The agent passes a bounded `X-RDF-Deadline-At` to the Python
worker's `/input`; validation, lock acquisition and OS subprocess execution remain
deadline-bounded there. Expired work must not execute later. An uncertain input
outcome marks the worker unavailable for cleanup, rather than permitting retries.
Read-only viewers cannot inject input into an automation-owned session.

On connection loss, queued commands from that connection are fenced out and
in-flight startup, WebDriver and manual-input operations are interrupted. The
agent marks the exact affected worker for cleanup independently of broker SQL;
a quick reconnect cannot revive that operation. Idle sessions retain the bounded
20-second disconnect grace. A socket upgrade
alone is not registration: the broker must send a valid `welcome` with this
agent's exact `hostId` within 10 seconds. Until then, commands are ignored and
the agent is not connected. Only a matching welcome clears disconnect grace and
resets backoff; repeated upgrades without welcome do not prolong retained leases.
Reconnect hellos report current state; results from an old connection are never
sent on a new one. A longer outage triggers cleanup. Revocation close code 4003 triggers
cleanup and exit without reconnecting. SIGINT/SIGTERM stop accepting commands,
cancel work and clean every provider session. Cleanup failure or the 120-second
shutdown deadline results in nonzero status. A supervisor should alert on this
status, not erase state or repeatedly reset workers.
Shutdown remains bounded even if initial recovery never settles, preserves
unresolved mutation markers, and returns nonzero rather than declaring cleanup
complete. Keep host clocks synchronized for broker-issued command deadlines.

The durable owner-scoped mutation store preserves unresolved Docker operations
across restart. Startup recovery removes previous disposable workers before
advertising capacity. Never delete, replace, move, or reset the store or change
the owner to bypass pending work. Operator repair must first establish that
daemon operations have settled and verify removal of all owned containers and
networks, preserving evidence of uncertain intents. Do not use an empty state
directory as a recovery workaround.

## Operator Smoke Check

Preload the audited images explicitly; the runtime never pulls missing images.
Use a dedicated validation agent identity/state directory, never active rentals.
After the independent sandbox and firewall review, start the agent normally and
allocate each configured browser slot. Use the [example](../../examples/browser/README.md)
with a matching `BROWSER_NAME` (`chrome` for Chromium, `firefox` for Firefox).
Verify exact driver-returned versions, headed launch, full desktop video in the
intended client browsers, explicit manual OS input, automation-only viewing,
deadline rejection and removal of worker containers/networks before slot reuse.

The gateway pins `/usr/bin/chromium`, `/usr/bin/firefox-esr`,
`/usr/bin/google-chrome` or `/usr/bin/microsoft-edge` according to the profile,
with headed arguments, without `--no-sandbox`. Clients cannot select binaries,
arguments, extensions, debugger, proxy or paths. A real session does not prove
sandbox/firewall isolation or hostile-tenant safety. Inspect each image's sandbox;
on failure retain the durable store and investigate, never reset it to retry.

## Verification

```sh
node --test agent/src/browser-agent*.test.mjs
```

These agent tests use local brokers/providers, not live Docker workers. Other
source tests cover real FFmpeg H.264/WebCodecs moving pixels and real server
HTTP/auth/SQL/agent WebSocket integration with fake Docker/driver boundaries.

Local FFmpeg/WebCodecs checks encode a synthetic 1920x1080 stream with a 60 FPS
timebase and draw its moving pixels into a native 1920x1080 canvas. They also
restart capture generations with timestamps reset to zero, including H.264's
1088-coded/1080-visible crop. Separate local MP4 fixtures check 20/60 FPS metadata,
eight frames and matching duration. These verify format handling, not sustained
delivery at 60 FPS from the new worker on a live node.

A separate live check used Chromium 156.0.8078.114 and a headless Chromium
frontend. Native WebCodecs decoded H.264 and drew the visible 1920x1080 image:
359 frames over a 6.008-second synthetic animation, averaging 59.75 FPS.
One-second counting windows ranged from 57 to 62 frames, with a median of 60;
window quantization does not describe instantaneous FPS. Native clicks and text
input beyond desktop x=1280 and nested scrolling changed the worker's DOM as
expected. Limits remained 2 CPUs, 2 GiB and 512 PIDs. Rental release removed the
worker and network and returned the slot; logout invalidated the cookie with
`401`. This does not cover heavy pages, sustained load or live 60 FPS MP4 recording.

A separate isolated Linux VM check of the earlier 1280x720 configuration used
Chromium 156.0.8078.114, Docker 29.9.3
and stock Selenium 4.40.0. It verified the headed worker's namespace/seccomp-BPF
sandbox under a dedicated seccomp policy, nonroot UID/GID, dropped capabilities,
`no-new-privileges`, and actual cgroup limits of 2 GiB memory and zero swap.
Separate UID 1200/GID 1201 TCP-probe containers could not connect to four live
guest-host/peer IPv4/IPv6 targets; positive controls confirmed their availability.
Certificate-verified HTTPS/nginx `/wd/hub` supported DOM search, text input,
title and PNG commands. Opt-in MP4 from the worker was downloaded after quit;
its hash, H.264 1280x720 stream, 301 frames and one FFmpeg-decoded RGB frame were
checked. Worker/network removal, slot return and `401` after API-token/cookie
revocation were also confirmed. See the [verification matrix](../verification.md).

A separate Linux-host bare-worker check verified Chromium's namespace/seccomp-BPF
sandbox, actual memory/swap limits, desktop input and H.264 capture. Separate
nonroot TCP probes on dedicated `rdfb` bridges confirmed denial of live host and
peer targets over IPv4 and IPv6, plus two IPv4 management endpoints. Host-side
controls succeeded before and after. These are bounded checks of one configuration, not a complete
tenant-isolation test or proof of browser-origin traffic filtering.

A separate end-to-end UI check used one headless Chromium frontend and a live
Linux worker with the earlier 1280x720 desktop and 20 FPS capture target.
Native WebCodecs decoded H.264 frames and drew them to the
1280x720 canvas. The UI connected a manual driver, navigated to a public HTTPS
page with the expected title, then sent a canvas click, text and Backspace;
the worker's DOM confirmed the resulting input value. Rental release removed
the worker and network, and the logged-out cookie received `401`. This was an
automated UI check, not a human assessment of playback or hardware compatibility.

**Not tested:** other host/kernel/LSM combinations and complete network perimeters;
Firefox-ESR, Chrome for Testing and Edge; cold-build reproducibility; human
interaction, other frontend browsers and hardware decoders; WAN, sustained load, in-flight
restart/revocation failure paths and production operation. The VM's configuration
and policy do not attest Docker defaults or another host. Repeat the prerequisites
on the intended host before enabling slots. Trusted-lab use only.
