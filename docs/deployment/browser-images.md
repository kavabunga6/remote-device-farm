# Operator-Locked Browser Images

The source provides separate Google Chrome for Testing and Microsoft Edge stable
Linux recipes in addition to the unchanged Chromium and Firefox ESR recipes.
These are experimental trusted-lab workers, not Selenium server images or a
hostile-tenant isolation boundary. Recipes are supplied, not prebuilt images or
live-validated vendor builds. No gateway, profiles, common Python or entrypoint
changes are required to use these recipes.

## Support Matrix

| Profile browserName | Product | Browser path | Driver path | Vendor recipe architecture |
| --- | --- | --- | --- | --- |
| `chromium` | Debian Chromium | `/usr/bin/chromium` | `/usr/bin/chromedriver` | Existing amd64/arm64 recipe |
| `firefox` | Debian Firefox ESR | `/usr/bin/firefox-esr` | `/usr/local/bin/geckodriver` | Existing amd64/arm64 recipe |
| `chrome` | Google Chrome for Testing | `/usr/bin/google-chrome` | `/usr/bin/chromedriver` | amd64 only |
| `edge` | Microsoft Edge stable Linux | `/usr/bin/microsoft-edge` | `/usr/bin/msedgedriver` | amd64 only |

Chrome for Testing is explicitly **not Chromium**, consumer auto-updating Chrome,
Chrome Enterprise certification, ChromeOS or proof of enterprise policy behavior.
Google describes its automation-focused product and lack of auto-update in the
[official Chrome for Testing documentation](https://developer.chrome.com/blog/chrome-for-testing/).
Microsoft Edge is the vendor Linux browser, not EdgeHTML or Windows Edge policy
certification. Safari, native Windows/macOS workers and Playwright's remote
protocol are not implemented by these images. No external browser platform is
required.

Chrome/Edge builds explicitly select `linux/amd64`; their Dockerfiles also check
BuildKit's `TARGETARCH` and fail with an unsupported-architecture message on
arm64. Do not override `TARGETARCH` to relabel an amd64 archive. Cross-building
on an arm64 host requires operator-managed amd64 emulation and still produces
an amd64 image, not arm64 support. Neither native nor emulated builds are
validated by the source tests.

## Lock Contract

Use Node.js 22+ without npm dependencies. Build execution requires a local Docker
CLI and BuildKit with named build-context support. Invoke from the repository
root. `--image` must be a non-`latest` explicit build tag. A deployment digest is
obtained after a successful build/publish, not supplied as Docker's `--tag`.

For `chrome` and `edge`, `--version`, `--lock` and `--artifacts` are mandatory.
Version means an exact four-part numeric version, never a channel, wildcard,
milestone or `latest`. Browser and driver use the same exact version in these
recipes, intentionally stricter than Microsoft's first-three-parts compatibility
rule. Unknown options, duplicate options and unknown lock fields are rejected.

The JSON lock has exactly these fields, with `baseImage` optional:

```text
browser         "chrome" or "edge"
version         operator-selected exact four-part version
browserUrl      exact canonical official URL for that version
driverUrl       exact canonical official URL for that version
browserSha256   64 lowercase hexadecimal digits, operator-approved
driverSha256    64 lowercase hexadecimal digits, operator-approved
baseImage       debian:bookworm-slim, optionally @sha256:<64 lowercase hex digits>
```

No archive paths, image tags, credentials or arbitrary metadata are allowed in
the lock. Credentials, query strings, fragments, alternate ports, HTTP, mirrors,
path traversal and alternative archive names are not allowed in download URLs.
Redirects are rejected, not followed to another host. Transport failures and
missing releases fail closed. Canonical URL shape is not evidence that an
arbitrary selected version exists.

The only permitted browser/driver URLs are:

```text
https://storage.googleapis.com/chrome-for-testing-public/VERSION/linux64/chrome-linux64.zip
https://storage.googleapis.com/chrome-for-testing-public/VERSION/linux64/chromedriver-linux64.zip
https://packages.microsoft.com/repos/edge/pool/main/m/microsoft-edge-stable/microsoft-edge-stable_VERSION-1_amd64.deb
https://msedgedriver.microsoft.com/VERSION/edgedriver_linux64.zip
```

Google's [official Chrome for Testing source](https://github.com/GoogleChromeLabs/chrome-for-testing)
documents versioned downloads and metadata. Microsoft's
[official APT package metadata](https://packages.microsoft.com/repos/edge/dists/stable/main/binary-amd64/Packages)
contains `Package`, `Version`, `Architecture`, `Filename` and `SHA256`; stable
entries confirm the `.deb` URL shape above. Check the selected version's exact
entry and verify repository signatures independently when relying on its hash.
The [official WebDriver download page](https://developer.microsoft.com/en-us/microsoft-edge/tools/webdriver/)
links Linux archives on `msedgedriver.microsoft.com`; Microsoft's
[WebDriver instructions](https://learn.microsoft.com/en-us/microsoft-edge/webdriver/)
explain matching versions. No upstream driver SHA or signed Chrome archive hash
is supplied or claimed here. Availability of a selected browser/driver pair
must be checked by the operator. There is no local-vendor fallback because the
primary Edge URL shape is documented in official package metadata.

## Prepare And Build

Keep locks and vendor archives outside the repository in an access-restricted
build location. Parents must already exist. The helper creates the final
artifact directory exclusively and refuses to reuse or overwrite it. It contains
only `browser.archive` and `driver.zip`. New lock/artifact files request mode
0600 and the new artifact directory mode 0700; on Windows enforce equivalent
ACLs independently because POSIX modes do not establish Windows access control.

Set `CHROME_VERSION` and `EDGE_VERSION` to independently selected, available exact
versions. Set `LOCK_ROOT` to an existing private build directory. The following
are POSIX shell commands; substitute approved values rather than copying an
unverified version or digest from an example.

For a new Chrome enrollment lock:

```sh
node agent/browser-worker/build-worker.mjs --browser chrome --image "rdf-browser-chrome:$CHROME_VERSION" --version "$CHROME_VERSION" --lock "$LOCK_ROOT/chrome.json" --artifacts "$LOCK_ROOT/chrome-artifacts" --prepare
```

For a new Edge enrollment lock:

```sh
node agent/browser-worker/build-worker.mjs --browser edge --image "rdf-browser-edge:$EDGE_VERSION" --version "$EDGE_VERSION" --lock "$LOCK_ROOT/edge.json" --artifacts "$LOCK_ROOT/edge-artifacts" --prepare
```

Only invoke `--prepare` when a network download is intended. It performs HTTPS
downloads, computes SHA-256 while streaming and writes a new enrollment lock;
it does **not** invoke Docker. Computed hashes are fingerprints of received
bytes, not proof of an upstream signature, published SHA or independent trust.
Review the selected URLs and hashes through the operator's approved vendor
verification process before treating this file as an operator lock. No actual
version/hash is fabricated or silently selected by this workflow.

If an approved lock already exists, the same `--prepare` command downloads into
a **new, absent** artifact directory and verifies both hashes without rewriting
the lock. Do not delete an approved lock merely to enroll changed bytes. If a
download fails, only files/directories created by that operation are removed;
existing locks and directories are preserved. A new lock may be reserved empty
while preparation is running; consumers must wait for successful completion.

Optionally add `--base-image "debian:bookworm-slim@sha256:$DEBIAN_DIGEST"` when
creating a new enrollment lock, using an independently verified 64-digit digest.
An existing lock cannot be overridden with this option. An omitted base uses
`debian:bookworm-slim`, which is mutable. A base digest alone does not pin APT
packages: these recipes use the bookworm repositories, not a dated APT snapshot.
The vendor bytes are reproducibly locked; the whole image is **not claimed
bit-for-bit reproducible**. Record dependency inventories, audit rebuilt images
and deploy by resulting immutable image digest.

After approval, verify artifacts and preview the build arguments offline:

```sh
node agent/browser-worker/build-worker.mjs --browser chrome --image "rdf-browser-chrome:$CHROME_VERSION" --version "$CHROME_VERSION" --lock "$LOCK_ROOT/chrome.json" --artifacts "$LOCK_ROOT/chrome-artifacts" --dry-run
node agent/browser-worker/build-worker.mjs --browser edge --image "rdf-browser-edge:$EDGE_VERSION" --version "$EDGE_VERSION" --lock "$LOCK_ROOT/edge.json" --artifacts "$LOCK_ROOT/edge-artifacts" --dry-run
```

The JSON command preview redacts local artifact paths to `<artifacts>`; it is
not a shell command to paste. The helper runs Docker from `agent/browser-worker`
with explicit argument arrays and no shell. Remove `--dry-run` to perform the
actual builds:

```sh
node agent/browser-worker/build-worker.mjs --browser chrome --image "rdf-browser-chrome:$CHROME_VERSION" --version "$CHROME_VERSION" --lock "$LOCK_ROOT/chrome.json" --artifacts "$LOCK_ROOT/chrome-artifacts"
node agent/browser-worker/build-worker.mjs --browser edge --image "rdf-browser-edge:$EDGE_VERSION" --version "$EDGE_VERSION" --lock "$LOCK_ROOT/edge.json" --artifacts "$LOCK_ROOT/edge-artifacts"
```

Normal builds never download vendor archives through the helper. They verify
local SHA-256 first; Docker verifies both again before extraction. Docker may
still fetch the base/frontend and APT dependencies during build. No runtime
browser or driver downloader/channel resolver is added. Edge extraction checks
package name, architecture and exact version and deliberately avoids package
maintainer scripts and channel repository installation; dependencies are
installed explicitly. Vendor wrappers preserve arguments with `exec`, not a
sandbox bypass. Build-time binary `--version` checks do not prove headed launch.

## Deployment Gates

All workers retain UID 1200/GID 1201, immutable common worker files, headed
native Xvfb and the bounded H.264 desktop path, defaulting to 1920x1080 with a
60 FPS target; see [capture settings](browser-agent.md#desktop-video-quality). Internal ports are 4444 and
9000. Workers receive no Docker socket, broker/web tokens, host mounts or extra
capabilities from these recipes. Chrome/Edge wrappers add no `--no-sandbox` or
headless flags. Check vendor license/distribution terms for the intended use.

Before enabling slots, follow the [browser agent security prerequisites](browser-agent.md#sandbox-and-network-prerequisites):
verify the exact image on the intended kernel, Docker, seccomp and LSM with
dropped capabilities, nonroot sandbox and `no-new-privileges`; independently
verify IPv4 and IPv6 egress isolation. Do not add capabilities, disable the
sandbox, select `unconfined` or use privileged mode to make a test pass. Set the
agent's sandbox attestation only after verification. Use a dedicated validation
identity/state directory rather than live rentals.

Inspect `/usr/bin/google-chrome --version` and `/usr/bin/chromedriver --version`,
or `/usr/bin/microsoft-edge --version` and `/usr/bin/msedgedriver --version`, in
the built image. Then create a real session through the existing agent/gateway
and record driver-returned `browserVersion`; `/status` alone is insufficient.
Validate sandbox operation, full-desktop moving H.264 playback, explicit manual
input, automation ownership, deadlines and container/network cleanup.

Configure operator profiles using existing `{id,browserName,browserVersion,image,slots}`
fields with `browserName` `chrome` or `edge`, the verified driver-returned exact
version, and the audited resulting `image@sha256:...`. Do not use placeholder
digests, a browser version as evidence of installed bytes, or a mutable tag as
an immutable deployment pin. The agent uses `--pull never`, so explicitly preload
the audited image on its Docker host before enabling the profile. No profile,
gateway, secret environment file or live deployment is changed by the helper.
Rebuild and reapprove locks for security updates; there is no automatic channel
upgrade.

## Verification Limits

```sh
node --test agent/browser-worker/*.test.mjs
```

Tests use injected fake HTTPS responses and fake Docker process boundaries.
They cover trusted URL restrictions, exact versions, lock fields and hashes,
digest validation, explicit preparation, offline dry runs/build preflight,
non-overwriting artifacts/locks, cleanup and source-level image contracts.
POSIX permission assertions run only on POSIX hosts. They do not validate real
vendor transfers, package extraction or dependency sufficiency.

**Not tested:** actual Docker builds; real Chrome/Edge/Xvfb launch; sandbox or
network isolation; vendor archive availability/hash for an operator-selected
version; deployed H.264 client playback; sustained load; production readiness.
