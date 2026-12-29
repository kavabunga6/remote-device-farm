# Configure a registry and publish images

[Server setup](server.md) · [Images and profiles](../guides/images.md) · [OpenAPI](../../api/openapi.yaml)

## Manage images in the UI

Open **Administration → Images** to inspect registry builds, delete versions and disable linked profiles, review node caches, configure retention and check cleanup history. See the [step-by-step guide](../guides/image-management.md).

The registry service is built from `deploy/registry`. It keeps image data in `registry_data` and stores a private maintenance token and supervisor state in `registry_control`. The server reads that token from the volume without access to the Docker socket.

## Single Linux host

For a new farm, follow the [single-host installation guide](first-run.md). It covers local configuration, network isolation and container startup. Run `node scripts/init-local.mjs` only for a new installation. The operator manages the Docker daemon, firewall and host networking.

The script creates `.env`, `.env.agent`, the nginx certificate and `compose.override.yaml`. It refuses to overwrite existing files. It generates passwords, the agent token and `SECRETS_KEY` locally without printing them. Save `SECRETS_KEY` in a secrets manager. For the administrator password, look for `LOCAL_ADMIN_PASSWORD` in `.env`.

Open `http://localhost:8088` in a browser on the host. Browsers treat this local origin as a secure context. The Docker daemon **on this host** reaches the registry at `localhost:5000`. The port binds to `127.0.0.1`. Each request passes through nginx and a check of the farm's temporary credentials. The backend `registry:5000` stays private. Docker normally permits HTTP for loopback registries, so the helper leaves `daemon.json` alone. See [Docker's loopback rule](https://docs.docker.com/reference/cli/dockerd/#insecure-registries).

For a headless host, run `ssh -N -L 8088:127.0.0.1:8088 user@node` on your workstation and visit `http://localhost:8088` there. For shared access without a tunnel, use HTTPS as described below.

The setting `RDF_BUILTIN_REGISTRY_ADDRESS=localhost:5000` fills in a missing database value only. With `RDF_AUTO_IMAGE_BUILDER=true`, the farm can select the only connected and enabled KVM node with a supported architecture. When several qualify, select the builder explicitly in the catalog. An existing selection is preserved.

### Build a starter image

The legacy starter profile stays disabled until runtime verification. For a new installation, build from the SDK catalog. A profile alone cannot tell you whether the SDK package exists, the image was downloaded or Android and ADB passed verification.

Open **Device profiles → Image catalog**, choose one package and click **Build**. Start with one `google_apis` package for the desired API level. Recent mobile images provide phone and tablet profiles. TV, Automotive and Wear need their own SDK packages. Each image consumes several gigabytes and downloads SDK components, so avoid starting the whole catalog at once. The catalog can only offer combinations Google publishes for a compatible architecture.

Build, verification and registry push run in the background. Before publishing each new build, the builder boots Android in a temporary container. It checks `sys.boot_completed=1`, `ro.adb.secure=1`, rejection of an unknown ADB key, resources and display settings for each generated profile. A ready NVIDIA or DRI builder also tests hardware rendering. You can stop this step under **Android boot and ADB verification**. A failed check blocks publication and profile creation and leaves the previous build available. Existing images do not automatically undergo the new checks.

Verification needs an idle KVM builder and at least 2 GB free beyond the test container limit. It uses an internal Docker network without published ports. The builder removes temporary networks and containers on success, failure or cancellation. User launches take priority. Verification yields the node and retries when it becomes available. The boot timeout is ten minutes per variant and graphics mode.

After the push and digest are confirmed, the server creates profiles even if you closed the catalog. If `agent-control` restarts, interrupted jobs appear as failures you can retry. Preserve `agent_image_builds` across agent recreation to retain this history.

## Several nodes and HTTPS

Each node has its own loopback interface. Replace `localhost:5000` with one address that **every node** can reach, for example `farm.example.com:8443`. Omit the scheme and `/v2/` in this setting. nginx serves the registry protocol under `/v2/`.

1. Start `registry`, `server` and `web` from `compose.yaml`.
2. Configure a trusted HTTPS certificate on `web` or an external reverse proxy. Forward the complete `/v2/` path, `Authorization`, original `Host` and protocol. Allow large request bodies and long uploads without buffering. Avoid adding another Basic authentication layer in front of `/v2/`.
3. Under **Image catalog → Registry**, choose the built-in registry and set its address. New installations can supply `RDF_BUILTIN_REGISTRY_ADDRESS`. It preserves a previously saved value.
4. If image restrictions are enabled, add `<address>/rdf-emulator` to `AGENT_ALLOWED_IMAGE_PREFIXES` on the nodes. Keep the other prefixes still in use.
5. Select a builder, build a package and verify that another node can run the exact same `@sha256:…` digest.

Substitute your farm URL and the path to its trusted certificate. Check nginx and try a request without credentials.

```bash
docker compose exec -T web nginx -t
curl --cacert certs/ip.crt --include https://farm.example.com:8443/v2/
```

Expect **401** and a `WWW-Authenticate` header. A 200 response would mean anonymous access. In normal use the server issues short-lived credentials for pull or push as appropriate. A personal API token cannot authenticate to the registry. PostgreSQL stores settings and temporary token hashes. The registry stores the actual images.

### Trust a private CA

A browser and the Docker daemon have separate trust stores. Install your **CA certificate** in `/etc/docker/certs.d/farm.example.com:8443/ca.crt` on each Docker host. Keep the CA private key off these nodes. The directory must match the registry address including the port. Follow your site's change procedure before restarting Docker because other containers may share it. The farm leaves daemon configuration to the operator. See [Docker registry certificates](https://docs.docker.com/engine/security/certificates/).

### HTTP in an isolated lab

Loopback at `localhost:5000` normally needs no extra settings. Using HTTP on a network address requires a daemon-wide `insecure-registries` entry and can send credentials without TLS. Use HTTPS with a trusted CA for regular deployments.

If the administrator explicitly chooses HTTP in an isolated lab, add the address to the existing array in `/etc/docker/daemon.json`. Preserve other entries and settings.

```json
{ "insecure-registries": ["192.0.2.10:5000"] }
```

Validate the configuration with `dockerd --validate --config-file=/etc/docker/daemon.json`. Schedule any Docker restart in an approved maintenance window. Neither the helper nor the agent performs this automatically.

## External registry

Select the external registry in the catalog. Supply `host[:port][/prefix]`, a username and a password restricted to push and pull in the target repository. The server encrypts the password using `SECRETS_KEY` and omits it from API responses. Switching registries leaves old images and profile references in place. Copy or rebuild images in the new registry first, then update the profiles.

## Resources, backups and maintenance

Compare profile memory and CPU limits with slot settings. Container memory must cover both the guest and emulator overhead. Allow additional disk space and network access for builds and first pulls.

Back up `registry_data` **together with** the database and `app_store`. The database references digests whose content lives in the registry. See [server backup and restore](server.md#backups-and-migration). On each node, `agent_image_builds` holds build history and `/home/agent/.android` holds separate agent keys and state.

Before releasing a build, [test the actual images](../release-checklist.md#images-and-nodes). Simulated Docker tests cannot verify Android boot, ADB authentication or hardware graphics.

### Preload images

As an administrator, send `POST /api/admin/emulator-images/prewarm` with `{}` to preload all enabled profiles pinned by digest on enabled nodes. Restrict a request with `hostIds` and `profileIds`. The response includes `queued` and `skipped` counts. A `GET` on the same endpoint lists `items` with states `queued`, `pulling`, `done` or `failed` and any errors. Use a personal administrator API token.

Repeating the request avoids a duplicate download of the same image on the same node. Preloading occupies no session slot and does not boot Android. Test startup separately.

For a slow disk, optionally enable `AGENT_ANDROID_READ_AHEAD=1` in `agent-control`. After an explicit preload, the agent reads the system disk of a trusted `avd-v1` build into the Linux file cache. The helper has no network, KVM, keys or user volumes. The node must be idle with 6 GiB free in addition to the 20% memory reserve (minimum 2 GiB). A user launch interrupts the read. Measure preparation separately. The cache can be evicted and ADB must still confirm readiness.

### Clean up unused digests

For routine cleanup, use [**Images** in the UI](../guides/image-management.md). This procedure is for administrators maintaining the **built-in** registry from the command line. Follow the operator’s instructions for an external registry.

#### 1. Check what the farm still needs

Connect every node, including former builders. Wait for builds to finish and for the server to import their results. Each completed or interrupted job needs a server receipt and acknowledgement (ACK). Create and [verify a backup](maintenance.md) before deleting anything.

Run a preview in the installation directory while the server is running. Keep the original project name, Compose files and environment options in every command in this section.

```bash
docker compose exec -T server node dist/registry-cleanup.js --dry-run
```

Compare your image digests with the cleanup plan.

| Field | What to check |
| --- | --- |
| `retain` | Check for images used by profiles, active and saved sessions, the current catalog and pending or active preloads |
| `remove` | Make sure you no longer need any listed build. If you see one you need, stop and investigate the missing reference |
| `unreconciledTags` | This must be empty. A build may have reached the registry just before an outage. Let its builder synchronize with the server |
| `activeSessions` and `recentNodes` | Both counters must reach zero before applying the plan |

A registry read error or an unreconciled publication prevents cleanup. Keep the database records intact while you investigate.

#### 2. Remove the reviewed manifests

Schedule a maintenance window, finish active sessions and stop all writes to the registry. Stop the API, agents and builders. Keep PostgreSQL and the registry running. Wait at least 90 seconds after the last node heartbeat. Run another preview from a temporary container and compare `remove` with the first plan.

```bash
docker compose run --rm --no-deps server node dist/registry-cleanup.js --dry-run
```

Once the list is correct and both counters are zero, apply the plan. The `--maintenance` flag confirms that you have stopped writes. The command leaves the services running.

```bash
docker compose run --rm --no-deps server node dist/registry-cleanup.js --apply --maintenance
```

The CLI recalculates the plan, tags protected builds and deletes the selected manifests. If it fails, check the registry and generate another preview. Its internal address defaults to `http://registry:5000`. Override it with `RDF_REGISTRY_MAINTENANCE_URL` if required. Keep this port private because it bypasses nginx.

#### 3. Preview storage cleanup

The layers of a deleted manifest stay on disk. Several images can share the same layer. Stop the registry and run a [Distribution garbage collection preview](https://distribution.github.io/distribution/about/garbage-collection/) to see which blobs are no longer in use.

```bash
docker compose stop registry &&
  docker compose run --rm --no-deps --entrypoint registry registry garbage-collect --dry-run /etc/docker/registry/config.yml
```

Leave the registry stopped until collection finishes. Check that the preview completed successfully and that the results make sense. If you have doubts, skip deletion and proceed to the service startup command.

These commands retain untagged publications. Only consider removing them after confirming that **all** current and former builders have reported their results and received acknowledgement. The CLI cannot read an offline node’s journal. A later push may have reused a tag before the previous build was imported. If you decide to include `--delete-untagged`, first repeat the preview with that flag and review the results before including it in the actual collection.

#### 4. Reclaim space and resume service

Once you have reviewed the list and are ready to delete those blobs, run the command without `--dry-run`.

```bash
docker compose run --rm --no-deps --entrypoint registry registry garbage-collect /etc/docker/registry/config.yml
```

If collection fails, inspect the logs and storage before attempting another deletion. After successful cleanup or if you skipped deletion, start the services.

```bash
docker compose up -d registry server web
```

Bring one node back first. Check that it can pull the required images by digest, including the image used by a saved test session. Reconnect the remaining nodes and builders, then check the catalog, preloading and a test session.
