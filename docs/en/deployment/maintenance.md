# Upgrade, back up and restore the farm

An upgrade replaces containers while keeping the database, applications, registry, keys and disks of stopped sessions. Start by recording where those resources live. If only an Android image needs to change, use [image rebuild and rollback](../guides/images.md#roll-back-a-build).

## 1. Record your installation

1. Note the revision, Compose project name, file order and environment files. Keep the current images or their verified digests available for rollback. Base tags can move.
2. In **Nodes**, choose **Disable node** for the maintenance window. The token stays valid. Coordinate with session owners to save any required data. Wait for builds, queued work and active sessions to finish or be resolved.
3. Check free space for new layers, backups and restoration. Let users know when the UI will be unavailable.

This example assumes the [single-host installation](first-run.md). Run the commands in Bash from its directory. For other layouts, use the same `-p`, `--env-file` and `-f` options you used at installation. Missing a file can change exposed ports, volume names or GPU mode.

```bash
farm=(docker compose -f compose.yaml -f compose.agent.yaml -f compose.override.yaml)
git rev-parse HEAD
git status --short
"${farm[@]}" config --quiet
"${farm[@]}" ps -a
"${farm[@]}" images
"${farm[@]}" config --volumes
```

If you have local changes, prepare the upgrade in another checkout and preserve your deployment settings. Keep the output of `docker compose config` private because it can contain expanded credentials.

## 2. Create and verify a backup

Check that the `server` and `registry` containers exist. Choose a private, writable backup destination. In this example the operator has already created `/secure/backups`.

```bash
umask 077
bash scripts/backup-farm.sh /secure/backups -f compose.yaml -f compose.agent.yaml -f compose.override.yaml
```

The script temporarily stops `web`, `server` and `registry`, writes the database dump and archives, then restarts the services that were running. If the backup fails, resolve the error before continuing. After a successful backup, locate the new `farm-…` directory. Set `BACKUP` to its exact path before checking the files.

```bash
BACKUP=/secure/backups/farm-YYYYMMDDTHHMMSSZ
(cd "$BACKUP" && sha256sum --strict --check SHA256SUMS) &&
  "${farm[@]}" ps -a
```

Check that all three files pass verification. If any checksum fails, stop and create a fresh backup before you upgrade.

| Data | Where to find the backup |
| --- | --- |
| PostgreSQL, profiles, users and resource bindings | `postgres.dump` |
| Applications and the built-in registry | `app-store.tar.gz` and `registry-data.tar.gz` |
| Secrets, certificates, custom Compose settings, proxy and firewall configuration | Back these up separately. Keep the original `SECRETS_KEY` in protected storage |
| Agent ADB keys and build log | Back up `agent_adb_keys` and `agent_image_builds` on each node |
| Android disk, SD card and snapshots of a stopped session | [Back up each required Android disk](android-disk.md) separately |
| External registry | Follow the operator's procedure to back up the manifests and layers for all required digests |

Keep the installation free of new writes until the database and disk backups have finished. Store a verified copy off the host. Before a risky upgrade, practice the restore in step 5.

## 3. Upgrade the server and agent

1. Choose a tested release and review schema, configuration and network policy changes. Update a clean checkout. Use `git pull --ff-only` only if the remote branch points to the chosen release and your branch can fast-forward.
2. Compare the updated configuration examples with your files. Add any required variables and keep your node ID, certificates and keys. Leave `init-local.mjs` for new installations.
3. Before starting the updated agent, [update the network policy](../../../deploy/firewall/README.md), including `network-policy.json`, and verify its status. See [standalone node upgrades](agent.md#upgrade-a-node) and [NVENC setup](../guides/nvenc.md#installation) where applicable.
4. Build the services before switching over. Run this block in the same shell you used in step 1. If configuration validation or the build fails, the commands stop before replacing the running containers.

```bash
(
  set -euo pipefail
  "${farm[@]}" config --quiet
  "${farm[@]}" build
  "${farm[@]}" up -d --no-build --wait --wait-timeout 480
  "${farm[@]}" ps -a
  "${farm[@]}" logs --tail 80 server web agent-control agent
)
```

Check both agent services. The `agent-control` service manages Docker, while `agent` maintains the server connection. Updating them leaves existing Android images unchanged. If the release changes the launcher inside an image, [build a new image](../guides/build-android.md) and retain the old digests.

## 4. Verify the upgrade

1. Repeat the [health check](first-run.md#4-start-the-containers), open the UI and sign in as a test user. Compare profiles and apps with your inventory.
2. Confirm that the server recognizes the same agent ID. Enable one test node, check its slot count and verify it can pull the intended digest.
3. [Run a test session](../guides/first-test.md). Verify video, gestures, APK installation, ADB and slot release.
4. Use a disposable session for a [save and restart cycle](../validation/android-persistence.md). Once it passes, re-enable the remaining nodes.

## 5. Restore or roll back

- **Only the Android build failed.** Point the profile back to its [previous verified digest](../guides/images.md#roll-back-a-build). Keep the session disk.
- **The failure preceded schema changes.** Restore the matching service images, Compose files and configuration from the earlier revision. Check the network policy and repeat step 4.
- **The schema changed or compatibility is uncertain.** Preserve the current state for diagnosis. Prepare an empty, isolated installation of the original release. Start only PostgreSQL, then [restore the dump and two volumes](server.md#rehearse-a-restore-on-an-isolated-host). Supply the original encryption key. Keep production agents and users disconnected throughout restoration.
- **An Android disk was lost.** Verify the owner, session, node ID, image digest and checksum. Follow the [disk recovery rehearsal](android-disk.md). Never run two copies with the same node ID at once.

Record the backup time. Later changes may need separate reconciliation. Restore the production address only after checking sign-in, data, images and a test session.
