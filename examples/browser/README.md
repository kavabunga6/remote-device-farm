# Browser Automation Examples

These operator-run clients need an authorized target and ready browser provider.
Start with the [Python/Selenium/Chrome example](python/README.md) for a Python
test suite. JavaScript examples recommend Node.js 22+; their helpers require
20.3+ (`fetch`, `AbortSignal.any`).

## Moving Selenium Tests from Moon

Test bodies using supported W3C commands can stay; replace the remote-session
fixture and review capabilities. Use `https://farm.example.com/wd/hub` and the
official Python `ClientConfig` with `AuthType.BEARER` on every command. Keep
certificate verification enabled and set `RDF_CA_CERTS` for the farm's private CA.
The [Python entry point](python/remote_chrome.py) shows this configuration and
calls `quit()` in `finally`; its guide covers installation and CI timeouts.

`moon:options` and unsupported vendor capabilities are rejected, not silently
ignored or translated. Use only the documented [W3C capabilities and
`rdf:options`](../../docs/guides/browser-sessions.md) for selection, lease settings
and recording. A `chrome` request may select configured Chromium; it does not
install or provision Google Chrome.

Local Python client checks use real HTTP/TLS with a modeled worker. Separate
isolated-VM acceptance also covers the public Python helper with Chromium; the
[verification matrix](../../docs/verification.md) records its exact scope. Verify
the selected client, worker and host before migrating CI suites.

## Standard Remote Entry

Prefer Selenium remote URL `https://farm.example.com/wd/hub` with
`Authorization: Bearer TOKEN` on every request through a header-injecting transport.
The root `/session` alias is also supported. Standard establishment allocates and
waits through the resource queue; successful standard quit releases its allocation.
Default managed leases renew on commands; explicit TTLs need keepalive. See
[browser sessions](../../docs/guides/browser-sessions.md) for options, including
`rdf:options.recordVideo`, ingress and verification limits.

The operator-run [standard Selenium example](standard-selenium.mjs) uses the
installed Selenium 4.40.0 `Builder`, `usingServer` and `usingHttpAgent`. The farm
allocates a resource during standard session creation; the example does not call
`POST /api/sessions`, select inventory or create an explicit lease beforehand.

Install the example's existing locked dependencies when preparing the CI runner:

```sh
npm ci --prefix examples/browser --ignore-scripts
```

Supply `RDF_TOKEN` through the CI secret store or an existing protected environment.
From the repository root:

```sh
export RDF_URL='https://farm.example.com'
export TEST_URL='https://your-authorized-test.example.com'
# For a private CA, set this before starting Node:
# export NODE_EXTRA_CA_CERTS='/etc/company/farm-ca.pem'
npm --prefix examples/browser run selenium:standard
```

`RDF_URL` is the root service URL; do not append `/api` or `/wd/hub`.
`RDF_WEBDRIVER_PATH` defaults to `/wd/hub`; an empty value selects the root alias.
No other path is accepted. `BROWSER_NAME`, `BROWSER_VERSION`, `TEST_TITLE`,
`TEST_SELECTOR` and `SCREENSHOT_PATH` have the meanings below. Optional paired
`RDF_HOST_ID`/`RDF_DEVICE_ID` become exact `rdf:options` selectors without a separate
allocation request. Omitting them uses the server's resource queue.

The [native HTTP agent](standard-transport.mjs) injects bearer authentication on
every actual request without putting the token in Selenium command objects.
It requires HTTPS outside exact loopback, keeps normal certificate verification,
rejects `NODE_TLS_REJECT_UNAUTHORIZED=0`, redirects and ambiguous network retries,
and disables Selenium's environment URL/browser overrides. The explicit-lease
example's plaintext lab opt-in does not apply to this standard example.

Creation has a five-minute deadline; subsequent requests, including streamed
bodies, are bounded to 30 seconds and a ten-minute work budget. Requests are at
most 2 MiB and responses at most 6 MiB. Signal cancellation aborts work; a confirmed
driver gets one `quit()` attempt with an independent 60-second cleanup budget
(each request still has its 30-second ceiling). Successful standard quit releases
the allocation. An unconfirmed creation or failed quit exits nonzero and asks the
operator to inspect owned sessions; it never retries creation or claims cleanup
success. Server cleanup and lease expiry remain the fallback after an uncertain
outcome or abrupt client loss.

This example navigates, optionally checks a title/selector and writes a requested
PNG. It uses no local browser or Selenium Manager. The existing explicit-lease
CLIs below remain useful when CI also needs a farm UUID and independent keepalive.

## Run Explicit-Lease Examples

Supply environment variables through your shell or CI secret store. Nothing loads
`.env` files, browser profiles or credentials from disk automatically.

| Variable | Purpose |
| --- | --- |
| `RDF_URL` | Root HTTP(S) service URL, without `/api`, credentials, query or fragment. HTTPS is mandatory outside exact `localhost`, `127.0.0.1` or `[::1]`. Aliases such as `127.1` are not exempt. |
| `RDF_TOKEN` | Personal bearer token, 1-4096 visible ASCII characters, no spaces. Sent as an Authorization header, never in a URL or printed. |
| `RDF_HOST_ID`, `RDF_DEVICE_ID` | Set both for an explicit inventory resource. Explicit IDs remain authoritative. Omit both for client-side selection from `GET /api/hosts`. |
| `BROWSER_NAME` | W3C name: `chrome` (default), `firefox` or `MicrosoftEdge`. Must match the configured slot. |
| `BROWSER_VERSION` | Optional exact inventory/driver version, also sent in session capabilities. No wildcard or automatic version/profile resolution. |
| `TEST_URL` | Required HTTP(S) target, without embedded credentials, reachable from the remote browser. |
| `SCREENSHOT_PATH` | Optional relative `.png` artifact path. Existing parent directories only; no absolute paths, drive/stream names, traversal or overwrites. |
| `TEST_TITLE` | Selenium only: optional exact expected page title. |
| `TEST_SELECTOR` | Selenium only: optional CSS selector to locate. Does not click, submit or enter data. |
| `RDF_ALLOW_INSECURE_HTTP` | Only `1` permits non-loopback HTTP. Use solely on an explicitly trusted isolated lab network: bearer tokens otherwise travel in clear text. Prefer HTTPS. |

From the repository root, the original raw example needs **no dependencies**:

```sh
node examples/browser/webdriver.mjs
```

It creates a farm lease, waits for running, creates a driver, navigates, reads a
screenshot, optionally writes it, deletes the driver and releases the lease.
It still reads and validates the screenshot when artifact output is omitted.

The distinct, optional official Selenium JS example has its own package and lock:

```sh
npm ci --prefix examples/browser --ignore-scripts
npm audit --prefix examples/browser
node examples/browser/selenium.mjs
```

Use `npm.cmd` if PowerShell blocks npm. Install only in `examples/browser`, not
root/server. `selenium-webdriver` is pinned to **4.40.0**; re-audit on updates.

Selenium navigates, reads the title, optionally asserts it and finds an element
by CSS. A screenshot is requested only with `SCREENSHOT_PATH`. It uses official
`WebDriver.createSession(executor, capabilities)`, `HttpClient` and `Executor`.
An `HttpClient.send` override uses the common bounded, authenticated fetch
transport because stock Selenium HTTP transport has no response-body limit or
abort support. Official serialization/session decoding remain; no local driver is used.

## Selection And Lifecycle

Automatic selection examines online, non-disabled hosts and free `browser`
devices advertising `webdriver`. It requires exact browser/version metadata.
Inventory `chromium`/`chrome` maps to W3C `chrome`, and `edge` to `MicrosoftEdge`.
Missing metadata is not guessed. Explicit IDs bypass selection; setting a
browser name does not change or provision that resource. Version metadata alone
does not verify installed binaries; matching session capabilities must be
enforced by the configured worker/driver.

Inventory is not a reservation/queue. Only automatic selection retries allocation
409s, rereading inventory for up to three attempts with identical criteria. Other
failures and explicit-ID conflicts are not retried. No browser/version fallback,
profile provisioning or matrix runner is added by these examples.

The 120-second lease renews every 30 seconds, single-flight, independently during
startup and commands. Renewal failure aborts normal requests. Each HTTP request
(including response streaming) is limited to 30 seconds, JSON responses to 6 MiB,
and request JSON to 2 MiB. Redirects are rejected. Farm readiness has one total
10-minute deadline, including each poll and individual HTTP call.

SIGINT/SIGTERM abort work and enter cleanup. Renewal is stopped and joined before
release, with handlers removed afterward; no interval is left running. Driver
deletion and farm release share **one total 60-second cleanup budget**. Driver
deletion gets at most half the remaining budget so a hanging quit cannot consume
the farm release opportunity. Release retries pending responses and HTTP 502;
HTTP 404 confirms the lease is already absent. Driver deletion failure still
causes a nonzero exit even if farm release succeeds. Unconfirmed release prints
only the farm UUID: inspect it before reusing the resource.

Cancellation before allocation sends no creation request. A lost/aborted creation
response leaves an unknown outcome: these examples use non-idempotent direct
`POST /api/sessions` and do not retry ambiguous creation. Inspect owned sessions;
explicit lease expiry is the fallback for crashes, SIGKILL and partitions.
Separately, [resource requests](../../docs/guides/resource-requests.md) support
`Idempotency-Key` replay; these helpers do not use that API. Catchable-signal cleanup
is best effort, not a guarantee.

HTTP failures and malformed W3C failure envelopes stop work without provider text.
Ordinary HTTP-200 `{value: {error: ...}}` and script results remain application values;
actual W3C script failures must use an error HTTP status.

PNG signature/size checks are not full image decoding or content sanitization.
Artifact directories must be trusted (no sandbox against parent symlink changes).
`wx` prevents replacing existing files/symlinks; POSIX permissions use `0600`,
while Windows access control follows the containing directory's ACL. Artifacts
can contain sensitive page content; opt in only when appropriate.

## Gateway And Verification

For these explicit-lease CLIs, the remote W3C endpoint is
`{RDF_URL}/api/sessions/{farmSessionId}/webdriver`. Every request authenticates
with a bearer header. Raw commands explicitly send
`X-RDF-WebDriver-Client: automation`; Selenium driver commands omit it, exercising
the gateway's `automation` default. The header coordinates controllers and does
not grant permissions, ownership or a lease exemption. Manual takeover is not a
handoff; release and reacquire the resource to change controllers.

The caller needs creation/viewing/stopping and `sessions.control`, `sessions.files`,
`sessions.console`. Commands require ownership or authorized administration;
keepalive is owner-only. Commands do not renew explicit leases. Only allowlisted
W3C commands are supported, not Grid administration, arbitrary vendor extensions,
BiDi, CDP or Playwright protocols.

Run focused checks after installing server and optional example dependencies:

```sh
node --test examples/browser/*.test.mjs
cd server
node --import tsx --test test/browser-example.test.ts test/browser-selenium.test.ts test/webdriver-entry-selenium.test.ts
```

Helper tests cover validation, limits, renewal, cancellation, selection and artifacts.
Server tests exercise both CLIs over real HTTP/auth/SQL with **fake worker RPC**.
Official Selenium 4.40 sends real W3C requests; tests check bearer headers,
capabilities, element serialization and cleanup. The separate standard-entry
Builder test uses stock Selenium HTTP transport and skips if its optional package
is absent; the explicit-lease Selenium test requires the install.

The [standard CLI integration](../../server/test/browser-standard-example.test.ts)
also exercises root/hub creation, managed release, failure redaction and a local
TLS listener with an ephemeral private CA. Its Docker/browser boundary remains
modeled. Standard transport tests cover cancellation, quit deadlines, size limits,
redirect rejection and no replay after connection loss.

These example contract tests use modeled workers. The [verification matrix](../../docs/verification.md)
records separate isolated-VM checks with JavaScript Selenium 4.40.0 and the public
Python/Selenium 4.54.0 helper against Chromium 156.0.8078.114. **Not tested:** the
intended physical host and its sandbox/network policy, actual Google Chrome or
Chrome for Testing, other browser builds, manual UI/WebCodecs playback, sustained
load, failure recovery or hostile-tenant safety. Browser BiDi/CDP/native Playwright
are not implemented. Use audited, pinned worker profiles; these examples never
install images.
