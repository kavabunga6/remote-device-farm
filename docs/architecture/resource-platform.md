# Resource platform

## Scope and implementation boundary

The platform shares allocation policy and session ownership across its own Android
and web workers. Browser execution uses the dedicated Linux browser agent and
worker containers, not an external browser backend. No browser backend integration
is required or specified by this architecture.

Implemented foundations include provider inventory/capabilities, resource selectors,
queued requests, sessions, leases, profile access rules, account limits, authorized
protocol gateways and private session artifacts. The device contract recognizes
`emulator`, `usb-android`, `browser`, and `ios-simulator`; recognition does not prove
installed capacity, readiness or complete automation support.

Runs/attempts, external iOS services, TV adapters, native Windows/macOS execution,
cross-provider pools and project-wide scheduling are separate, out-of-scope design
directions. They are not release milestones or assertions of implementation.
See [resource requests](../guides/resource-requests.md),
[browser sessions](../guides/browser-sessions.md) and
[verification limits](../verification.md).

## Responsibilities

```text
UI / CI / Selenium clients
    -> control plane: catalog, requests, policy, ownership, leases
    -> own agent/provider: provisioning, execution, cleanup
    -> authorized session-bound protocol gateway
    -> selected resource
    -> private session artifacts
```

The control plane admits requests under current permissions/profile policy and
shared quotas. Resource requests persist in `queue_entries` and reuse the existing
session creation, lease and release paths. Legacy direct `POST /api/sessions` and
`/api/queue` remain supported; there is no independent capacity ledger that can
bypass their reservations. Dispatch rechecks policy, readiness and availability.

Agent `DeviceProvider` and `ProviderRegistry` own lifecycle/capability routing.
Providers provision, connect, release and reconcile resources. Uncertain cleanup
retains a reservation or recovery marker rather than silently returning capacity.
The browser node advertises zero Android slots and its own browser inventory.

Protocol gateways bind commands to an authorized allocation and controller; they
do not schedule a second resource. ADB, Appium and bounded browser W3C WebDriver
are distinct integrations. Browser CDP, WebDriver BiDi and native Playwright remote
protocol are not implemented as automation endpoints. Android WebView CDP is
separate from the owner-only [manual Chromium DevTools channel](../guides/browser-sessions.md#devtools).

## Resource, request, session, and run

- **Resource:** a catalog candidate with provider-scoped identity, kind/platform,
  declared metadata, availability and capabilities.
- **Resource request:** persisted selector intent, requester, queue deadline and
  eventual assignment. Waiting does not grant control.
- **Session:** one owned allocation with deadlines, capability snapshot, controller
  policy, connection bindings and release/cleanup lifecycle.
- **Run:** proposed logical execution with attempts, results, cancellation and
  session associations. There is no implemented Run service or artifact run ID.

Resource, request, farm-session and protocol-driver IDs are separate concepts.
Current queue allocation uses the request UUID for its eventual session UUID, but
clients must use returned identities. A driver UUID is never inferred to be a farm
UUID. Credentials and credential-bearing URLs must not serve as identifiers.

## Catalog and selectors

`GET /api/resources` is registered, authenticated and requires `sessions.view`.
It exposes declared metadata and effective capabilities without owner identities,
internal addresses or cleanup details. Inventory state includes busy/unavailable
resources; a catalog response is neither a reservation nor proof of future readiness.

The HTTP page contains `resources`, `nextCursor` and `truncated`, with at most
1000 resources and bounded scanning. Clients follow opaque cursors to exhaustion,
including empty intermediate pages. The allocator performs its own bounded-memory
keyset scan and is not restricted to the first display page. Pagination is not a
transactional snapshot of changing inventory.

Selectors require a current `kind`; optional constraints cover declared platform,
host/device/profile identity, OS/model/device type, browser name/version/profile
and capabilities. Unknown fields and inconsistent kind/field combinations are
rejected. Missing values do not match requested constraints. Every requested
capability must be present; browser versions match exactly, not ranges or downloads.
Future pool/provider selectors are not accepted API fields.

## Admission, retries and ownership

`POST /api/resource-requests` accepts `{selector, label?, leaseTtlSeconds?}` and
returns `{request}`. New requests return 201; a replay returns 200. Admission checks
active membership, `sessions.create`, profile policy and shared queue limits.

`Idempotency-Key` is scoped to the requester and shared admission storage. The same
key and normalized intent recover the existing request, including terminal state;
different intent returns `409 idempotency_conflict`. Persist the key before sending
and keep keys distinct between operations and legacy queue payloads. Neither
direct session creation nor standard WebDriver establishment inherits this retry
contract merely because queued resource admission supports it.

Request reads/lists/deletes are requester-only, even for an administrator. The list
returns at most 500 recent requests. State is `waiting`, `assigning`, `assigned`,
`cancelled` or `expired`. Waiting positions count competing selectors, not all
requests globally. An assignment's session can still be starting or already released.

`DELETE /api/resource-requests/:id` cancels waiting intent only. An assignment race
returns `409 {request}` and its stable session ID, including before session commit.
Clients must inspect the assignment and release the session, not assume it was
killed. This differs from the legacy queue's `{error, entry}` conflict envelope.

## Leases and standard WebDriver

Explicit leases accept 30-3600 seconds and start at session creation, not while
waiting in the queue. Owner-only keepalive renews a still-valid lease; normal
commands do not renew it. Interactive sessions without an explicit TTL retain
their normal lifecycle policy. Expiry triggers cleanup, not immediate safe reuse.

The standard entry supports `POST /session` and `/wd/hub/session`, plus bound-driver
commands. It selects configured inventory through the same queue, waits for running,
creates one automation driver and returns W3C responses. `alwaysMatch`/`firstMatch`
are validated, with at most 32 alternatives. It selects a free alternative before
a busy one. W3C `MicrosoftEdge` maps to inventory `edge`. A `chrome` request can
use configured Chromium only when no matching Chrome candidate exists; this is
not a claim of Chrome product equivalence or arbitrary browser substitution.

`rdf:options` admits host/device/profile constraints, label, queue timeout, TTL and
boolean `recordVideo`. The farm strips these options and `platformName` before
driver forwarding. Linux is the worker OS; native Windows/macOS are not selected.
Browser executable/arguments/extensions/proxy/debugger overrides remain forbidden.

Without explicit TTL, establishment creates a managed 300-second lease and later
standard commands renew it. Long idle periods still expire. With explicit TTL,
clients renew through keepalive after establishment. Establishment renews during
startup; timeout/disconnect/failure cancels waiting or releases owned allocations.
This is cleanup handling, not idempotent standard session creation.

Standard quit releases only its bound allocation after a trusted successful quit
or driver `invalid session id`; a cleanup timeout is not success. In contrast,
quitting only a farm-scoped driver requires separate farm release. Driver and farm
IDs remain separately bound and owner-checked. The supplied nginx ingress proxies
both standard path families instead of returning the SPA.

Stock Selenium 4.40 Builder source integration covers bearer-header injection,
root/hub paths and Chrome/Edge capability serialization with fake worker RPC.
Live Linux browser compatibility and deployed ingress remain unverified.

## Browser execution boundary

The own-worker path is Linux Docker/Xvfb with a headed 1280x720 desktop and FFmpeg
H.264 at a 20 FPS target, relayed by server WebSocket to WebCodecs. Viewing does
not acquire a driver/controller. Explicit manual OS input cannot control an
automation-owned driver. Audio and direct WebRTC are not implemented.

Chromium and Firefox-ESR recipes are supplied. Separate Chrome for Testing and Edge
recipes require operator-selected exact browser/driver versions, canonical vendor
URLs and approved SHA-256 locks. No prebuilt images or validated vendor builds are
supplied. Operators build, audit, preload and pin resulting images; profile labels
do not prove installed versions. The gateway checks pinned driver-returned versions.

Only trusted-lab use is supported pending real image/launch, sandbox, IPv4/IPv6
firewall and deployed client-playback validation. Source tests and synthetic media
checks do not establish hostile-tenant isolation, sustained load or production readiness.
See [browser agent](../deployment/browser-agent.md) and
[operator-locked images](../deployment/browser-images.md).

## Session artifacts

Shared private artifact storage and APIs are implemented, independently of a Run
model. Central kinds are `video`, `screenshot`, `log`, `report`, `trace`, and `har`;
an accepted upload kind does not imply an automatic producer on every resource.
Metadata includes session identity, kind, media type, filename, byte size, hash,
collection state/failure, creation/expiry and restricted producer metadata.

The WebDriver producer automatically stores bounded JSONL command metadata at farm
release: method, fixed route name, final HTTP status and duration. It does not retain
command bodies, scripts, URLs, tokens, page text or arbitrary driver errors.
This covers farm-scoped and standard routes, including hub aliases.

Browser MP4 recording is opt-in through video controls or standard
`rdf:options.recordVideo: true`. It consumes admitted H.264 independently of live
viewers, starts before driver creation when requested there, and finalizes on release.
Stream/configuration changes and recording failures produce explicit failed artifacts;
live viewing alone never enables recording. There is no automatic browser HAR,
console or screenshot producer, and no audio recording.

Artifact authorization uses the owner/retained rental history or `sessions.manageAll`
and required permissions; live share links grant no artifact access. Files are
private attachments, not public URLs. Quota reservation, retention, deletion retry
and interrupted-write recovery are implemented. Session deletion does not itself
delete artifacts. Uploaded content/pixels are not promised sanitized or malware-free.
See [session artifacts](../guides/session-artifacts.md) for limits and API details.

## Future design boundary

Any later Run model must distinguish cancellation intent from session cleanup,
associate attempts/results without redefining allocation identity, and report partial
or unsupported collection honestly. Existing session artifacts need not wait for it.
External iOS and distinct TV families would require separately verified ownership,
capability, access and cleanup contracts; `ios-simulator` and Android TV profiles do
not establish those adapters. Playwright WebKit is not a native Safari claim.
No external adapter implementation or migration is specified here.

## Source anchors

[Registration](../../server/src/http-application.ts),
[resource routes](../../server/src/routes/resource-routes.ts),
[catalog](../../server/src/resource-catalog.ts),
[admission](../../server/src/resource-requests.ts),
[dispatcher](../../server/src/queue-dispatcher.ts),
[standard entry](../../server/src/routes/webdriver-entry-routes.ts),
[typed capability parser](../../server/src/webdriver-capabilities.ts), and
[artifact service](../../server/src/session-artifacts.ts) define implemented boundaries.
Contract and local integration tests are linked from the corresponding guides;
they do not replace live deployment validation.
