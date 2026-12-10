# Resource requests

The registered resource API discovers capacity and queues owned allocations. It
reuses `queue_entries`, account quotas, profile access, sessions and release flows
with legacy `/api/queue` and `POST /api/sessions`; it is not a test runner.
For browser automation, prefer the [standard WebDriver entry](browser-sessions.md#automated-tests)
unless your client needs to manage allocation separately.

## Discover resources

Authenticate with a personal bearer token or normal session cookie.
`GET /api/resources` requires `sessions.view` and returns:

```json
{ "resources": [], "nextCursor": null, "truncated": false }
```

Each resource includes an opaque stable `id`, `hostId`, `name`, `kind`, `platform`,
`state`, `capabilities`, a reusable `selector`, and available declared metadata.
Busy and unavailable inventory can be included; discovery is not a reservation.
Only declared metadata and the intersection of device/provider capabilities are
exposed. Missing metadata is unknown, not a compatibility match.

A response has at most 1000 resources and a bounded scan budget. While `nextCursor`
is non-null (`truncated: true`), URL-encode it and request
`GET /api/resources?cursor=CURSOR`. Continue even after an empty page. Cursors are
opaque, not offsets; pagination is not a frozen availability snapshot. Invalid
cursors return `400 invalid_resource_cursor`; the traversal guard can return
`503 resource_catalog_limit`. HTTP discovery accepts no documented selector filter;
the allocator scans independently and is not limited to the first display page.

## Submit allocation intent

`POST /api/resource-requests` requires `sessions.create` and current profile access.
Send `Content-Type: application/json` and, for retry safety, a persisted
`Idempotency-Key` header. This browser body uses the tested selector shape:

```json
{
  "selector": { "kind": "browser", "browserName": "chrome" },
  "label": "Browser check",
  "leaseTtlSeconds": 120
}
```

Alternatively select an emulator with
`{"selector":{"kind":"emulator","profileId":"YOUR_PROFILE_ID"}}`.
Replace the profile ID with one available to your account. A browser selector
matches configured inventory; it does not download or provision a browser image.
The response is `201 { "request": {...} }` for a new request or `200` on replay.
Only `selector`, `label` and `leaseTtlSeconds` are accepted at the top level.
`label` is optional, at most 60 characters, without control characters.

Selectors require `kind`: `emulator`, `usb-android`, `browser`, or `ios-simulator`.
Optional fields are `platform`, `hostId`, `deviceId`, `profileId`, `browserName`,
`browserVersion`, `browserProfile`, `osVersion`, `model`, `deviceType`, and
`capabilities`. Unknown fields are rejected. `platform` must agree with kind;
`deviceId` requires `hostId` and is invalid for emulators. `profileId` is emulator-only;
browser fields are browser-only. Browser names here are `chromium`, `chrome`,
`firefox`, `edge` (W3C `MicrosoftEdge` belongs to WebDriver capabilities instead).
Every requested capability must be declared. Versions match exactly, without ranges,
wildcards or nearest-version substitution. Installed versions still need validation.

## Retry and inspect

An idempotency key contains 1-128 characters from `A-Z a-z 0-9 . _ : -`.
Persist it before sending. Retrying with the same owner, key and normalized intent
returns the existing request, including after assignment or cancellation; it does
not create a replacement. Changed intent with that key returns
`409 idempotency_conflict`. Key lookup is shared with legacy queue admission, so
use distinct keys for distinct operations. Without a key, an interrupted response
is ambiguous: inspect owned requests rather than blindly resubmitting.

`GET /api/resource-requests/:id` returns `{ "request": {...} }`.
`GET /api/resource-requests` returns `{ "requests": [...] }`, newest first, at most
500 entries. These reads and cancellation are requester-only, including for admins;
another user's ID returns 404, not an administrative view.

The request has `id`, `state`, normalized `selector`, `resourceKind`, `sessionId`,
`sessionState`, `label`, `createdAt`, `expiresAt`, `position`, and `error`.
States are `waiting`, `assigning`, `assigned`, `cancelled`, or `expired`.
`position` is one-based among competing waiting selectors, not a global FIFO rank
or time estimate; it is zero outside waiting. `error` is null or `{ "code": "..." }`.
Keep request and session identities separate even though current allocation uses
the request UUID as its stable session UUID. `assigning` can expose a session ID
before the session row exists. Wait for `sessionState: "running"` before commands;
released assignments can report `sessionState: "released"`.

## Cancel, renew and release

`DELETE /api/resource-requests/:id` atomically cancels a still-waiting request and
returns `200 { "request": {...} }`. If assignment won, it returns
`409 { "request": {...} }` with `assigning` or `assigned`, not the legacy queue's
`{error, entry}` envelope. Recover `request.sessionId`, wait for an in-flight
assignment to settle, and release the owned session. A 409 does not stop it.

An optional explicit `leaseTtlSeconds` is an integer from 30 to 3600. Its deadline
starts at session creation, independently of the request's queue `expiresAt`.
Use owner-only `POST /api/sessions/:id/keepalive` before expiry; ordinary commands
do not renew explicit leases and expired leases cannot be revived. Poll the session
for its deadlines. Omitting this field retains normal interactive lifecycle policy.
In contrast, standard WebDriver establishment defaults to a managed 300-second
lease renewed by subsequent standard commands; an explicitly supplied TTL disables
that command-based renewal after establishment.

Always release separately allocated sessions through `DELETE /api/sessions/:id`,
including on test failure. A 202 means cleanup was accepted, not completed. Ending
only a farm-scoped backend driver does not release its allocation; standard
WebDriver quit has its own bound-lease release behavior. Uncertain cleanup must not
be treated as capacity ready for reuse. Never pass backend credentials or arbitrary
forwarding URLs in selectors.

## Artifacts and scope

[Session artifacts](session-artifacts.md) implement shared private metadata/storage,
upload/download, retention and access checks for `log`, `screenshot`, `video`,
`report`, `trace`, and `har`. WebDriver command metadata is collected automatically;
browser MP4 recording is opt-in, including `rdf:options.recordVideo` on the standard
entry. Supported kinds do not imply automatic screenshot, HAR or console capture.

Runs/attempts, external iOS services, TV adapters and native Windows/macOS execution
remain out-of-scope design, not allocation features. A known `ios-simulator` kind
does not establish an external iOS adapter. Web executions use the farm's own workers.

## Sources and verification

[Registered routes](../../server/src/http-application.ts),
[HTTP contract](../../server/src/routes/resource-routes.ts),
[admission/idempotency](../../server/src/resource-requests.ts),
[catalog](../../server/src/resource-catalog.ts), and
[selector validation](../../server/src/resource-selector.ts) define this API.
[Route tests](../../server/test/resource-routes.test.ts),
[policy tests](../../server/test/resource-policy.test.ts), and
[unified queue tests](../../server/test/unifiedqueue.test.ts) exercise local HTTP/SQL
and fake worker boundaries, not live browser or external-platform compatibility.
