# Browser Worker Images

Run the dependency-free build helper with Node.js 22+ from the repository root.
See [image preparation and deployment](../../docs/deployment/browser-images.md)
for the operator lock schema, exact vendor URLs, security prerequisites and
verification limits. No Docker build or live vendor browser validation is implied
by source tests.

| CLI browser | Recipe | Product | Architecture |
| --- | --- | --- | --- |
| `chromium` | `Dockerfile` | Debian Chromium and distribution driver | Existing amd64/arm64 recipe |
| `firefox` | `Dockerfile.firefox` | Debian Firefox ESR and pinned geckodriver | Existing amd64/arm64 recipe |
| `chrome` | `Dockerfile.chrome` | Google Chrome for Testing, not Chromium | amd64 only |
| `edge` | `Dockerfile.edge` | Microsoft Edge stable Linux | amd64 only |

Chromium and Firefox recipes remain unchanged. Their APT browser versions are
not pinned. Chrome and Edge require the operator's exact four-part version,
browser archive SHA-256 and driver archive SHA-256. Their Dockerfiles consume
only local, verified artifacts via a named BuildKit context; they do not download
vendor browser archives. `--prepare` is the only helper operation that downloads
those archives, and never invokes Docker. A 404, redirect or hash mismatch is a
hard failure, not permission to select another version or host.

```sh
node agent/browser-worker/build-worker.mjs --browser chromium --image rdf-browser-chromium:bookworm-audit-1 --dry-run
node agent/browser-worker/build-worker.mjs --browser firefox --image rdf-browser-firefox:bookworm-audit-1 --dry-run
node --test agent/browser-worker/*.test.mjs
```

Use the deployment guide's two-phase prepare/review/build commands for Chrome
and Edge. `--image` is an explicit non-`latest` **build tag**, not a digest; deploy
the resulting audited image by immutable digest. `--dry-run` verifies vendor
artifacts and prints a JSON command array without local directory names. The
artifact context appears as `vendor=<artifacts>` and `.` denotes this directory,
which is the real build helper's working directory. It never invokes a shell.

All recipes use UID 1200/GID 1201, the existing common entrypoint and Python
worker under `/opt/browser-worker`, and internal ports 4444/9000. Chrome and Edge
wrappers `exec` the vendor binary and add no browser flags. The existing headed
Xvfb desktop is captured at its native resolution, defaulting to 1920x1080 with a
60 FPS target. See the [capture settings](../../docs/deployment/browser-agent.md#desktop-video-quality)
for bounded operator overrides and resource limits. There are no worker
Docker socket mounts, broker credentials, added capabilities or sandbox bypasses.

Build setup runs as root; runtime does not. The host must independently support
the nonroot browser sandbox with the agent's dropped capabilities,
`no-new-privileges`, seccomp and LSM policy. Do not work around launch failures
with `--no-sandbox`, privileged mode or extra capabilities. See the
[agent guide](../../docs/deployment/browser-agent.md#sandbox-and-network-prerequisites)
for operator sandbox attestation, IPv4/IPv6 egress isolation and trusted-lab limits.
