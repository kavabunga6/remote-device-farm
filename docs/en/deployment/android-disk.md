# Recover the disk of a saved Android session

Use `scripts/android-disk.py` to archive a stopped AVD and its SD card. The archive is bound to the owner, saved session, most recent launch request, disk, node, profile, launch settings and exact Android image. Pair it with a [server backup](server.md#backups-and-migration) taken at the same point in time.

The archive records which settings the agent used for the [serial number and virtual radios](../guides/sessions.md). Restoring the disk preserves those settings. Older archives without this information keep their original behavior. If the archive and image are incompatible, verify that you restored the pinned image and are using current backup tools. Do not add volume labels manually.

## Requirements

- A trusted Linux operator needs Docker access, Python 3.10 or later and two files from the same revision, `scripts/android-disk.py` and `scripts/android_disk_archive.py`. Treat Docker access as administrator access to the node. Farm users do not need it.
- Run the commands on the Docker Engine host that owns the Android volume. The tool reads `POSTGRES_USER` and `POSTGRES_DB` inside the PostgreSQL container and uses its `psql`. Both the database container and the volume must be visible to the same Docker Engine.
- If the live database is on another host, restore a consistent dump into an isolated PostgreSQL container on the volume host. Stop issuing leases and disconnect the original node from management throughout the operation. Locking a row in a restored database cannot prevent changes in the production database.
- Check the provenance of the local I/O agent image with Python 3 and the pinned emulator image. The emulator's `RepoDigests` must contain the full reference. If the cache was lost, pull that digest from the restored registry. A tag may have moved.
- Leave room for the archive and a separate temporary volume. The tool reserves 1 GiB when writing data. Its helper container is limited to 1 CPU, 256 MiB and 32 processes. It cannot reach the network, Docker socket or other backups. Compression uses the CPU and has a time limit.

The `rdf-avd-v1` format stores file records inside gzip. It preserves sparse extents, contents, UID, GID, normal permissions and modification times. It accepts relative links within `device` and absolute links under `/opt/android/` and `/rdf-data/device/`. It never follows links. Special files, hard links and special permission bits are rejected. The format does not preserve ACLs or extended attributes.

## Create a backup set

1. Schedule maintenance, pause new requests, save the session and wait for it to stop. Check that the state is `off`, the volume has no mounts and no requests are pending. Keep the session unchanged until the entire backup is complete.
2. Run `scripts/backup-farm.sh`. Keep PostgreSQL, registry data, apps, configuration and a separate copy of the server keys. For an external registry, back up the manifest and every layer of the pinned image.
3. Set `SESSION_ID` to the persistent ID from `GET /api/virtual-devices`, `OWNER_ID` to the owner's UUID and `AGENT_ID` to the node ID. Set `PG_CONTAINER` and `IO_CONTAINER` to the names or IDs of the PostgreSQL and I/O agent containers. Choose a new absolute `BACKUP_DIR` under a trusted path without symlinks.

```bash
set -euo pipefail
umask 077
mkdir -m 700 -- "$BACKUP_DIR"
helper=$(docker inspect --type container --format '{{.Image}}' "$IO_CONTAINER")
options=(--session "$SESSION_ID" --owner "$OWNER_ID" --agent "$AGENT_ID"
         --postgres "$PG_CONTAINER" --helper-image "$helper"
         --archive "$BACKUP_DIR/$SESSION_ID.avd.gz")
python3 -B scripts/android-disk.py backup "${options[@]}"
```

The command locks the session record in a PostgreSQL transaction. Before reading the disk it checks lease completion, volume labels and mounts, then reserves the writer container name. The source volume is mounted read-only. On failure, save the diagnostics, check free space and retry with a new path. Discard incomplete output as a recovery candidate.

4. Record the successful response's `sha256` in a separate trusted log. **The archive contains unencrypted user data.** Store it on protected media and encrypt it before moving it off the host. Copy the backup and recovery tools to another location and verify their checksums. If the session has run since the backup, its last lease ID has changed. To restore the older backup, use a matching database in an isolated environment.

## Rehearse a restore

Set `ARCHIVE_SHA256` from the trusted log. Supply the same session details. On another host, recreate the `options` array with current paths and container IDs. The operator must own the directory and archive, with modes 0700 and 0600 respectively.

```bash
python3 -B scripts/android-disk.py rehearse "${options[@]}" --sha256 "$ARCHIVE_SHA256"
```

The rehearsal creates a separate volume with a random name. It checks the database binding, extracts into a temporary directory, reads back the written extents, verifies their contents and checksums, and checks the AVD layout. Only a complete directory becomes available. The tool unmounts and removes its own temporary volume after verifying its labels. The fields `elapsedSeconds` and `ageSeconds` give the duration and backup age in seconds. A successful rehearsal verifies file recovery. Test Android startup separately.

## Recover after losing a volume

1. Restore the matching server backup in isolation. Prevent the original and replacement nodes from running under the same ID. Verify the database, profile, owner, most recent lease, image and digest. Run a rehearsal.
2. The destination volume must be absent. The command refuses to overwrite an existing volume, even an empty one, and cannot create missing database records. Keep any existing volume while investigating a conflict.
3. After the rehearsal passes, run the restore command.

```bash
python3 -B scripts/android-disk.py restore "${options[@]}" --sha256 "$ARCHIVE_SHA256"
```

4. On failure, keep the node isolated and inspect logs, volume labels and mounts. The volume may contain a `.restoring` directory or a complete AVD if the response was lost. Keep the volume and all validation checks in place while investigating.
5. After verifying the volume, start the saved session from the UI. Follow the [recovery test](../validation/android-persistence.md) to check the app, file, setting, screen size, DPI and SD card. Measure time to ADB readiness separately from extraction time. Save the session on shutdown. Resume allocations only when the results match and the old node is confirmed offline.
