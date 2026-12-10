# Session artifacts

Session artifacts are private files associated with a farm session UUID and its authoritative owner. Session deletion does not delete artifacts. Authorization also checks the retained rental history; a live-view share does not grant artifact access. There is no run model or run identifier.

The central [artifact model](../../server/src/artifact-model.ts) defines shared kinds and metadata. Automatic producers currently provide bounded WebDriver command metadata and explicitly requested browser MP4 recording. Other accepted kinds are uploads, not a promise of automatic HAR, console, trace or screenshot capture. See [resource requests](resource-requests.md) and [browser sessions](browser-sessions.md).

## API

All routes require normal cookie or bearer authentication and `sessions.view`. Metadata listing does not require `sessions.files`; downloads, uploads and deletions do. Video controls additionally require `sessions.files` and `sessions.control`. Only the owner or a user with `sessions.manageAll` may access these routes; share grants never authorize artifact access. Query parameters, including query tokens, are rejected. Downloads never return public URLs.

- `GET /api/sessions/:id/artifacts` returns `{ "artifacts": [...] }`, newest first, at most 200 entries. Works with retained rental history after session release.
- `GET /api/artifacts/:id/download` streams a ready artifact as an attachment. Responses use `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and a restrictive sandbox policy. Pending or failed artifacts return 409.
- `DELETE /api/artifacts/:id` returns 204 after filesystem deletion and database confirmation. Pending artifacts return 409; stop an active recording first. Failed deletion remains durably scheduled for retry.
- `POST /api/sessions/:id/artifacts` accepts streaming multipart form data. Send field `kind` **before** one file field named `file`. The file MIME type declares its content type. Returns 201 with `{ "artifact": {...} }`. Extra metadata is not accepted from multipart fields.
- `POST /api/sessions/:id/artifacts/video/start` additionally requires `sessions.control`, a running unexpired browser session, and its `video` capability. Returns 202 with `{ "artifactId": "uuid" }`. Starting an existing active recording is idempotent.
- `POST /api/sessions/:id/artifacts/video/stop` requires a running, unexpired browser session advertising `video`, just like start. Returns 200 with `{ "artifactId": "uuid" }` or `{ "artifactId": null }` when no recording is active. Poll the artifact list for `ready` or `failed`.

Both video operations revalidate authentication, permissions, ownership, active state, deadlines and resource/container identity after the service operation completes. A new HTTP-started recorder does not subscribe to frames until this revalidation passes. Revocation, identity changes or request disconnection before activation cancel only the recording created by that request; idempotently reused recordings and replacements are not stopped by rollback. A stop already performed cannot be undone when its response authorization subsequently fails. These checks do not continuously reauthorize an already accepted recording or promise cancellation of arbitrary work already in progress.

An artifact object has `id`, `sessionId`, `kind`, `contentType`, `filename`, `size` (bytes), `sha256` (hex or null), `state` (`pending`, `ready`, `failed`), `metadata`, `failureCode`, `createdAt`, and `expiresAt`. Internal paths and quota reservations are not exposed. Timestamps are ISO-8601 strings.

Allowed declarations:

- `video`: `video/mp4`.
- `screenshot`: `image/png`.
- `log`: `text/plain`, `application/x-ndjson`.
- `report`: `application/json`, `text/plain`.
- `trace`: `application/json`, `application/x-ndjson`.
- `har`: `application/json`.

PNG requires its eight-byte magic; JSON and JSONL must parse. MP4 requires a nonempty `ftyp` header. These checks are not a malware scanner or comprehensive format validator. HTML and executable MIME types are unsupported; all files are attachments, never inline application content. Filenames are sanitized display names, not filesystem paths. Uploading HAR, traces, reports or logs can retain sensitive user-supplied content; only trusted automation should upload them.

## Automatic browser recording

For standard WebDriver establishment (`POST /session` or `/wd/hub/session`), explicitly request:

```json
{
  "capabilities": {
    "alwaysMatch": {
      "browserName": "chrome",
      "rdf:options": { "recordVideo": true }
    }
  }
}
```

This requires a resource advertising both WebDriver and video. The farm strips `rdf:options` before forwarding driver capabilities, starts a server-side media consumer before driver establishment, and finalizes on farm release. Recording does not require a live viewer or acquire an input/automation controller.

The [typed capability parser](../../server/src/webdriver-capabilities.ts) accepts only boolean `recordVideo`. Omission or `false` does not start recording; opening live video alone does not enable it. The shipped explicit-lease Selenium CLI does not request this standard-entry option.

Recording supports admitted browser H.264 video only, without audio. It does not promise capture on every browser/platform and does not add Android HAR, browser-console or screenshot producers. Source errors, no media for 30 seconds, changed stream generation/configuration, excessive buffering, or muxing failure produce a failed artifact with a fixed reason code, not driver error details. Generation changes fail rather than mixing streams or silently publishing partial recordings.

## Limits and storage

- `ARTIFACTS_DIR`: `/data/artifacts`; private dedicated directory. Symlink roots/ancestors/files are rejected. POSIX root permissions must be 0700; files are exclusively created with mode 0600. The directory must not be modified by other processes or exposed through static serving.
- `ARTIFACTS_MAX_BYTES`: 16777216 (16 MiB), configurable downward, for manual uploads and metadata logs.
- `ARTIFACTS_USER_MAX_BYTES`: 536870912 (512 MiB).
- `ARTIFACTS_GLOBAL_MAX_BYTES`: 10737418240 (10 GiB).
- `ARTIFACTS_RETENTION_HOURS`: 24; integer 1 through 8760.
- At most 1000 artifact records per user and 10000 globally, including failed records until expiration/deletion.
- A recording has a 256 MiB raw-input cap and 256 MiB output cap, reserving 512 MiB before capture for both files. This intentionally permits only one recording per otherwise-empty default user quota; lower quotas can reject recording before capture.
- Recording has a 4 MiB asynchronous write queue, at most 32 concurrent recordings in this service, and a ten-second ffmpeg mux timeout. Backpressure fails only the recorder and removes its media demand; live relay and session cleanup proceed independently.
- ffmpeg uses fixed arguments, no shell, generated private paths, timestamp generation at 20 fps, H.264 stream copy, and MP4 faststart. The production server Dockerfile installs ffmpeg.

The background worker runs every 30 seconds and handles at most 32 database-selected rows per batch, without scanning directories. Files are removed before deletion of their durable rows; failures retain quota and retry state. Pending writes have a two-minute recovery lease, renewed for active recordings. Expired or abandoned writes are cleaned up after their lease permits it. Ready bytes replace the reservation after atomic publication and hashing. Interrupted finalization can leave a pending row plus a published private file; recovery removes both rather than claiming a ready artifact without database confirmation.

Both the root and homelab Compose files mount the named `artifacts_data` volume at `${ARTIFACTS_DIR:-/data/artifacts}`. The default image directory is owned by `node` with mode `0700`; leave Docker's initial volume copy-up enabled so a new default-path volume inherits these permissions. Do not use `volume.nocopy`. A custom destination or bind mount needs its dedicated artifact directory prepared as `0700` for the numeric UID/GID of `node` in the actual server image, not the Docker operator's host UID. Do not recursively loosen permissions on `/data` or a shared parent volume.

Keep the container's `ARTIFACTS_DIR` equal to the mounted destination. A service `env_file` supplies container variables, not Compose interpolation: use the same `.env`/`--env-file` for mount interpolation (including `--env-file /opt/device-farm/secrets/app.env` for homelab), and account for exported shell overrides. Use an absolute normalized container path. Before recreating an older server that kept artifacts in its writable container layer, stop it and preserve those files separately; attaching a new volume does not migrate them from the old container.

Back up artifact metadata in PostgreSQL and artifact bytes together with the app store and registry. The [backup and restore guide](../deployment/server.md#резервные-копии-и-перенос) covers graceful recording finalization, read-only volume archives, private ownership and legacy backups. Once `session_artifacts` exists, the backup script refuses an unmounted artifact path even when the table is empty. Before migration `060`, it keeps the three-payload backup format without an artifact archive. Real Linux volume copy-up, ownership-preserving restore and live-recording backup consistency are not established by fake-Docker tests.

## Producer interfaces

`sessionArtifacts(hub)` returns the service attached by HTTP application startup. Backend integration can call `startVideo(sessionId, hostId, ownerId)` only after authorizing explicit recording consent, or `stopVideo(sessionId)`. The standard WebDriver establishment path already calls this interface for `recordVideo: true`. HTTP controls pass a `VideoStartAttempt` snapshot as the fourth argument; only a newly created recorder sets `started` and supplies an activation callback. Rollback uses `stopVideo(sessionId, expectedArtifactId, true)` to cancel that exact recorder without muxing or stopping a replacement.

`AgentHub.registerMediaConsumer(sessionId, hostId, listener)` returns an idempotent stop function. The callback runs synchronously only after existing agent-media admission, must not block, and receives a terminal `{ type: 'media-end' }` on session closure/disposal. Consumer demand is independent of WebSocket viewers and forces `relayMedia: true`.

The shared WebDriver proxy calls `commandStarted(sessionId, ownerId, method)` after command admission for both farm-scoped commands and standard WebDriver routes, including `/wd/hub` aliases. It completes the callback from the HTTP response's finish event using the actual response status, or 499 on premature connection closure, rather than recording the unvalidated upstream driver status. Each session keeps at most 1000 records in memory across at most 64 sessions. Farm release writes one JSONL artifact with only `method`, fixed `route` name, `status`, and `durationMs`. A response still outstanding at release is marked 499. Arbitrary command paths, bodies, scripts, arguments, URLs, text, cookies, screenshots, tokens and error stacks are never passed to this producer. Declared artifact metadata permits only known producer identifiers and a boolean truncation flag.

## Verification

Local tests cover authenticated upload/download after session deletion, ownership, attachment headers, quota/size rejection, content validation, exclusive writes, cleanup retry, interrupted database finalization, retention, bounded command metadata, media-consumer isolation, generation/EOF/source/backpressure cancellation, and real synthetic H.264 to decodable MP4 using local ffmpeg. See [artifact tests](../../server/test/session-artifacts.test.ts), [final-status command tests](../../server/test/artifact-command-log.test.ts), [recording tests](../../server/test/artifact-video.test.ts) and [recording authorization tests](../../server/test/artifact-video-auth.test.ts).

The [filesystem suite](../../server/test/artifact-files.test.ts) has also run in an isolated Linux VM: private 0700/0600 modes, symlink roots/ancestors/files, hardlink rejection, and descriptor cleanup after a filesystem failure or concurrent pathname removal. POSIX-specific cases are skipped on Windows. These filesystem checks do not establish Docker volume ownership/copy-up, disk exhaustion, production retention/recovery, backup restore or live worker capture.
