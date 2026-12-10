# Browser sessions

Browser sessions are experimental resources on the farm's own dedicated
[Linux browser agent](../deployment/browser-agent.md), not Android, ADB or KVM.
Worker recipes cover Chromium, Firefox-ESR, Google Chrome for Testing and Microsoft
Edge. [Chrome/Edge recipes](../deployment/browser-images.md) require operator-locked
exact versions and approved archive hashes; no prebuilt images are supplied.
Only the bounded Chromium configuration in the [verification matrix](../verification.md)
has isolated-VM acceptance. Other profiles and cold-build reproducibility remain
unverified. Trusted-lab use only.

## Automated tests

Prefer the standard Selenium remote URL:

```text
https://farm.example.com/wd/hub
```

Configure the client's transport to send `Authorization: Bearer TOKEN` on **every**
request. Never place credentials in the URL, capabilities, logs or artifacts.
Creation is `POST /wd/hub/session`; the root alias is `POST /session`, with commands
under the corresponding `/session/:driverId/...` paths. The farm allocates through
the resource queue, waits for running and establishes one automation driver.
You do not need to allocate an explicit resource first.

For Python/Selenium/Chrome, use the [Python example](../../examples/browser/python/README.md)
and its [entry point](../../examples/browser/python/remote_chrome.py). It uses the
official `webdriver.Remote`, `ClientConfig` and `AuthType.BEARER`, with certificate
verification enabled and optional `RDF_CA_CERTS` for a private CA. Local HTTP/TLS
checks use a modeled worker. A separate isolated-VM acceptance covers this Python
helper with Chromium; the [verification matrix](../verification.md) records its
scope and remaining host/browser limitations.

The runnable [standard Selenium example](../../examples/browser/standard-selenium.mjs)
uses Selenium 4.40.0 `Builder.usingServer(...).usingHttpAgent(...)`, injects bearer
authentication for every request, and lets the farm allocate through standard
session creation. Configure `RDF_URL`, `RDF_TOKEN` and `TEST_URL` as described in
the [example guide](../../examples/browser/README.md#standard-remote-entry), then run
`npm --prefix examples/browser run selenium:standard`. Use `NODE_EXTRA_CA_CERTS`
for the farm's private CA; TLS verification stays enabled. No explicit farm lease
creation is needed. The example bounds requests and cleanup, rejects redirects
and does not replay a creation or command after an ambiguous network failure.

[Stock Builder contract tests](../../server/test/webdriver-entry-selenium.test.ts)
and [standard CLI integration](../../server/test/browser-standard-example.test.ts)
exercise real local HTTP/auth/SQL with modeled workers, not live browser compatibility.
The separate [explicit-lease Selenium CLI](../../examples/browser/selenium.mjs)
remains available when CI needs a farm session UUID and independent keepalive.

The W3C request can include farm options:

```json
{
  "capabilities": {
    "alwaysMatch": {
      "browserName": "chrome",
      "platformName": "Linux",
      "rdf:options": { "recordVideo": true }
    }
  }
}
```

`browserName` accepts `chrome`, `chromium`, `firefox`, `edge` or W3C `MicrosoftEdge`.
`browserVersion`, when supplied, matches an exact declared version; no wildcard,
download or version resolver exists. A `chrome` request can select configured
Chromium only if no matching Chrome candidate exists. Select an actual Chrome
profile explicitly if product identity matters. Profile metadata is not proof of
the installed binary; the gateway rejects a mismatching pinned driver-returned version.

The [typed capability parser](../../server/src/webdriver-capabilities.ts) defines
`alwaysMatch`/`firstMatch` merging and accepted `rdf:options`: `hostId`, `deviceId`
(requires `hostId`), `browserProfile`, `label`, `leaseTtlSeconds`, `queueTimeoutMs`,
and boolean `recordVideo`. Unknown options are rejected. Queue timeout defaults to
120000 ms, with integer range 1-300000. `platformName` admits Linux, `any` or empty,
case-insensitively, not native Windows/macOS. The farm strips it and `rdf:options`
before forwarding. Executable, arguments, extensions, proxy and debugger overrides
are forbidden. This is a bounded W3C JSON gateway, not Selenium Grid administration.

By default the standard entry manages a 300-second lease, renewed by subsequent
standard commands. Long idle gaps still expire; a single long command is not a
continuous keepalive. Explicit TTL (30-3600 seconds) requires owner keepalive after
establishment; ordinary commands no longer renew it. Establishment renews during
startup and handles timeout/disconnect cleanup. Creation is not an idempotent retry
contract: inspect owned requests/sessions after an ambiguous response.

Standard `driver.quit()` releases the bound farm allocation after successful quit
or a driver `invalid session id` response. Cleanup failure is not success. Farm UUID
and opaque driver ID differ; do not use the driver ID with `/api/sessions/:id`.
The supplied [nginx ingress](../../frontend/nginx.conf) proxies both standard path
families to the API, not the SPA. Validate TLS/ingress on the intended deployment;
the isolated-VM check below covers one configuration.

## Moving Selenium Tests from Moon

Keep test bodies that use supported W3C commands and replace the remote-session
fixture with the Python example's endpoint, bearer authentication and CA settings.
Review the capabilities separately: `moon:options` and unsupported vendor options
produce an error rather than being silently ignored or translated. Select only
documented `rdf:options` for farm allocation, leases and recording. This is a
bounded W3C gateway; generic CDP, BiDi and native Playwright automation endpoints
are not implemented. The separate manual DevTools channel below does not expand
the W3C command allowlist.

## Explicit allocation and viewing

For separate allocation, use [resource requests](resource-requests.md), the Browser
overview, or the existing lease-helper examples. Allocation shares quotas and
profile access (`device-browser`) with existing sessions; the node has zero Android
slots. Wait for `running`, then use the session-scoped endpoint
`https://farm.example.com/api/sessions/SESSION_ID/webdriver`. Quitting only this
backend driver does not release the farm session; call `DELETE /api/sessions/:id`.

The **Browser** button opens the launch parameters. The form preselects a concrete
advertised browser, version and profile, preferring a free configuration. Review
or change the parameters, then select **Start** to request one rental. The assigned
session opens without a second confirmation. If no matching slot is free, the same
request waits in the queue; its status window offers cancellation.
Automatic instance selection chooses one matching slot rather than all advertised
browsers. The viewer attaches manual control for this explicit launch. Opening an
existing session remains read-only until **Connect** is chosen.
Check owned requests before retrying an uncertain allocation response;
the UI does not automatically replay it with a new selector or idempotency key.
An assignment notice reports the slot allocated to you, not the end of your active rental. When assignment
and readiness arrive together, the UI combines their popups without deleting the
stored notifications.

Opening an existing running session subscribes to read-only desktop video independently of
controller mode. It sends no WebDriver creation POST and cannot take over automation.
By default, new workers capture the full native 1920x1080 Xvfb desktop, including browser chrome,
with FFmpeg `libx264` H.264 at a **60 FPS target**, not a guaranteed delivered rate.
Resolution and frame rate have [bounded operator settings](../deployment/browser-agent.md#desktop-video-quality).
Older worker images retain their original 1280x720/20 format. The FPS indicator
counts decoded frames; a larger or high-DPI display can still enlarge the native
image, and additional canvas pixels cannot restore uncaptured detail.
Server WebSocket relay and WebCodecs require a secure context (normally HTTPS) and
runtime H.264 decoder support. Screenshots are not the UI display transport.
Browser audio and direct WebRTC are not implemented.

The **Side by side** view fits the video to the available workspace. **Tools** groups
DevTools, Controls, Session artifacts and WebDriver endpoint into tabs, subject to
the current account's permissions and resource capabilities. **Desk** hides the farm navigation
and provides movable, resizable browser and tools windows, window overview, zoom
and right-button panning. Window geometry, the current mode and camera survive
reloads. The default-view star can select Desk for subsequent sessions; browser
window geometry is stored separately from Android layouts.

On the Desk, drag a tool tab out of **Tools** to create a movable, resizable widget.
Return the widget to the tab bar with its dock control. DevTools uses the same
tab and widget behavior as the other tools.
The browser and Tools remain independent windows.
Use the minus button to minimize a window into a compact bubble at the top right.
The bubbles stay above the workspace when panning or zooming. Selecting a bubble
restores its window and brings it to the front; window overview also includes
minimized windows. Minimizing preserves placement and mounted content, including
an open DevTools connection. This differs from closing DevTools, which detaches
the debugger. Minimized state is saved for the current user's layout and survives
reloads. The same controls are available for Android Desk windows and detached
tool tabs.

On older browsers, moving DevTools between a tab and a widget may close the
inspector connection. Select the page and choose **Open DevTools** again to reconnect.

## Manual control and access

Choose **Connect** to create or reattach to the manual driver. Use the browser's
own address bar, Back, Forward and Reload controls inside the video. Click the
desktop to focus it, then type or paste text and use Enter, Tab or arrow keys.
Keyboard input is limited to the focused, healthy viewer; modifier shortcuts are
not forwarded. Escape exits Desk or native fullscreen before reaching the browser.

With Chromium, closing the last tab ends the manual browser, but keeps the farm rental. The viewer
shows **Browser closed** and **Open browser** after confirming termination. Opening
it again creates a fresh browser in that rental; closed tabs are not restored.
Reopening requires the same manual-control permissions. A timeout or uncertain
command result does not authorize another browser, and automation ownership remains
exclusive.

The WebDriver navigation API accepts HTTP/HTTPS and `about:blank`; it rejects
credential-bearing, local-file, JavaScript and data URLs. These API checks do not
filter navigation entered into the browser's own address bar.
Clicks/text/keys use OS-level
`POST /api/sessions/SESSION_ID/browser/input`, not WebDriver screenshot coordinates.
The mouse wheel uses bounded W3C wheel actions at the pointer's content-viewport
position, accounting for the captured browser chrome and displayed frame scale.
It scrolls the page or nested scroll area under that position; accepted wheel
events do not scroll the farm page. Ctrl-wheel remains available for Desk zoom.
Input requires the matching manual driver and healthy video; automation-owned
drivers cannot accept it. Deadlines reach the Python worker via `X-RDF-Deadline-At`.
Uncertain input makes the worker unavailable pending cleanup; do not blindly retry.

Read-only viewing requires ownership or `sessions.manageAll`, plus `sessions.view`.
Driver/input additionally require `sessions.control`, `sessions.files` and
`sessions.console`. Standard entry requires creation permission and is owner-bound;
an admin cannot address another owner's standard driver. Share links grant no
browser access. Owners with `sessions.stop` can end their rental without automation
permissions. Video clears on hidden pages/access loss/known expiry; resuming needs
fresh session metadata. Do not enter secrets into untrusted pages.

Manual reconnection reattaches to the existing driver. Only confirmed terminal
window closure permits an explicit manual replacement in the same rental. Quitting
the backend driver or a failed/uncertain creation does not authorize another
attempt. To switch controller modes or recover an uncertain creation, end the
farm session and allocate anew.
Release removes worker private data/container/network; uncertain Docker cleanup
retains a reservation or durable recovery marker.

An admitted WebDriver or manual-input operation remains bound to its original
authorization and worker. Revoked access, an expired lease or a command deadline
cancels the RPC and requests worker interruption through the original agent
connection. Role changes invalidate active commands immediately; token and lease
state are rechecked every second. A disconnected write request also interrupts
its worker; closing a read-only poll does not end a healthy session. A slot stays
reserved until cleanup is confirmed. An offline agent or uncertain cleanup does
not make the resource available for another user.

## DevTools

Chromium resources can provide the real Chrome DevTools frontend in a **Tools** tab
that can also be detached on the Desk. Connect the manual browser first, select a page target and explicitly
open DevTools. This does not create another browser or take over an automation
driver. Access requires the rental owner and `sessions.control`, `sessions.files`
and `sessions.console`; it is privileged browser control, including JavaScript
execution, rather than read-only viewing. Firefox and other vendor profiles are
not enabled by this implementation.

The agent reports the `devtools` resource capability only after the worker's
readiness response confirms the installed bridge. Rebuild and pin both worker
and agent images for this feature. Older workers keep WebDriver and video without
advertising DevTools. Verified support can be retained for free resources using
the same immutable image; mutable image tags are not cached as proof.

Serve the official DevTools frontend assets from a separately configured HTTPS
origin matching `DEVTOOLS_ORIGIN`. With `PUBLIC_URL` configured, the default is
the same hostname on port 8444. Pin frontend assets compatible with the selected
Chromium revision. The isolated origin needs its own TLS listener and must not
proxy farm HTTP APIs or forward farm cookies. A different port alone does not
isolate cookies. See the supplied nginx/deployment configuration when exposing
this origin.

The bundled web image verifies the official asset lock during its build and serves
the frontend locally. Its base Compose listener binds to loopback; explicitly bind
`DEVTOOLS_PORT` to the intended interface for remote access. The TLS certificate
must be trusted by the frontend browser. The default nginx CSP permits the usual
same-host UI and debugger ports. For a different hostname or reverse-proxy port,
configure the exact debugger origin in the main UI's `frame-src` and the exact UI
origins in the debugger listener's `frame-ancestors`; do not replace these with
wildcards or add the debugger to the farm's CORS origins.

The UI obtains a single-use ticket, valid for at most 30 seconds, for the selected
driver and page. The broker binds the channel to its owner, rental and current
agent connection. Browser closure/reopening, lease termination, revoked access
or agent disconnection retires the channel; opening it again requires a fresh
authorized request. Closing the widget detaches DevTools without quitting the
browser. Frames are bounded to 8 MiB and pending CDP data to 16 MiB.

Debugging stays inside the leased worker and travels through the authenticated
farm broker. No debugger address is returned in WebDriver capabilities, and no
public CDP port is needed. Keep the existing sandbox, dropped capabilities,
`no-new-privileges` and network perimeter; do not publish port 9222 or enable a
wildcard remote-debugging origin. The [verification matrix](../verification.md)
separates local protocol checks from live frontend/browser acceptance.

## Artifacts

[Private session artifacts](session-artifacts.md) include automatic bounded WebDriver
command metadata and opt-in MP4, not just live viewing. `recordVideo: true` requires
`webdriver` and `video`, starts capture before driver creation and finalizes on farm
release without a live viewer. Explicit start/stop controls are also available.
Supported upload kinds do not imply automatic browser HAR, console or screenshot
capture. Pixel content is not sanitized; grant artifact access accordingly.

## Verification limits

Source tests cover HTTP/auth/SQL, agent WebSocket integration, ownership, explicit
and managed leases, stock Selenium 4.40 Builder serialization, real synthetic FFmpeg
H.264/MP4, and WebCodecs moving pixels. Docker/driver boundaries are modeled.
See [entry tests](../../server/test/webdriver-entry.test.ts),
[recording tests](../../server/test/artifact-video.test.ts) and the
[verification matrix](../verification.md).

Local FFmpeg/WebCodecs tests encode a synthetic 1920x1080 stream with a 60 FPS
timebase and render its moving pixels at native canvas size, including a capture
generation change with restarted timestamps. Separate MP4 fixtures verify the
20/60 FPS timebase and duration. This does not measure live-node throughput or
establish that a new worker sustains 60 delivered frames per second.

A separate live Linux-worker check used Chromium 156.0.8078.114 and a headless
Chromium frontend. Native WebCodecs decoded H.264 and drew the visible 1920x1080
image: 359 frames over a 6.008-second synthetic animation, averaging 59.75 FPS.
One-second counting windows ranged from 57 to 62 frames, with a median of 60;
these are window counts, not instantaneous frame rates. Native canvas clicks and
text input beyond desktop x=1280, plus nested scrolling, were confirmed in the
worker's DOM. Limits remained 2 CPUs, 2 GiB and 512 PIDs. Release removed the
worker and network, returned the resource, and logout invalidated the cookie with
`401`. Heavy pages, sustained load and live 60 FPS MP4 recording remain untested.

A separate isolated Linux VM verified the earlier 1280x720 configuration with
Chromium 156.0.8078.114 and stock Selenium
4.40.0 over certificate-verified HTTPS/nginx `/wd/hub`, DOM/text/title/PNG commands
and `quit()` cleanup. Opt-in MP4 from the headed worker was downloaded after quit;
its hash, H.264 1280x720 stream, 301 frames and one FFmpeg-decoded RGB frame were
checked. Worker/network removal, slot return and `401` after API-token/cookie
revocation were confirmed. This did not exercise the manual UI or a WebCodecs
viewer. Sandbox and separate four-target IPv4/IPv6 TCP-probe checks apply only to
that VM's configuration and policy, not the physical deployment or hostile tenants.

A separate end-to-end check used one headless Chromium frontend with a live
Linux worker configured for the earlier 1280x720 desktop and 20 FPS capture target.
Native WebCodecs decoded H.264 and drew the 1280x720 desktop
canvas. **Connect**, public HTTPS navigation and its expected title were
verified. A canvas click, text submission and Backspace sent through the UI
changed the worker's DOM input value as expected. Rental release removed the
worker and network, and logout invalidated the cookie with `401`. This
automated check does not establish human-perceived smoothness or compatibility
with other frontend browsers and hardware decoders.

A bounded live check exercised the pinned official DevTools frontend from its
isolated HTTPS origin through the deployed broker with Chromium 156.0.8078.114.
It explicitly opened a selected page target, evaluated JavaScript in **Console**,
selected a DOM node and verified its id and text in **Elements**, and observed a
request with status `200` in **Network**. Console remained usable after interaction
with the Desk window; closing the widget detached DevTools without quitting the
browser. Reusing the consumed ticket was rejected. Closing the browser disposed
the iframe, and explicitly reopening it created a fresh driver without automatically
minting another DevTools ticket. The rental was released and the resource returned;
logout invalidated the cookie with `401`. This verifies that smoke path, not every
tool or interaction in those panels.

**Not tested:** other host/kernel/LSM configurations and complete network perimeters;
Firefox-ESR, Chrome for Testing and Edge; cold-build reproducibility; human
interaction, other frontend browsers and hardware decoders; WAN, sustained load, in-flight
restart/revocation failure paths and production operation.
Generic CDP/BiDi automation endpoints and native Playwright remote protocol are
**not implemented**. The separate manual Chromium DevTools channel above has its
own worker, permission and frontend requirements. Other DevTools panels and
workflows, other frontend/Chromium revisions and vendors, and in-flight DevTools
revocation/reconnection during failures remain **not tested**.
Mobile Safari uses a [dedicated macOS simulator agent](../deployment/ios-simulator.md) and the standard Selenium endpoint.
Desktop Safari with `safaridriver`, Windows workers and physical iPhones remain out of scope.
