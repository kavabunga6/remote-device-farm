# Stop services, remove data and reclaim space

Choose the smallest change that meets your goal. If you still need session data, save it and [verify the backup](maintenance.md#2-create-and-verify-a-backup) before you proceed.

| Goal | Procedure | What stays |
| --- | --- | --- |
| Free a slot and return later | [Save the session](#1-end-a-session) | Session card and disk on the original node |
| Remove a test's data | [End and delete](#1-end-a-session) | Image, profile and personal app library |
| Remove an APK or a snapshot | [Delete a single item](#2-remove-an-app-or-snapshot) | The rest of the session data |
| Free space on one node | [Clear the node cache](#3-clean-a-node-cache) | Registry copy of the image |
| Retire an Android build | [Delete an image version](#4-remove-a-build-from-the-registry) | Other versions and shared layers |
| Retire a node | [Stop the agent](#5-disable-or-retire-a-node) | Server and other nodes |
| Pause the local installation | [Stop the farm](#6-stop-the-whole-farm) | Named volumes, configuration and images |

## 1. End a session

1. Download the videos, screenshots, files and logs you need. Go to **Sessions → My sessions**, select the correct card and choose **End session** or the power button.
2. If you plan to continue later, select **Save session**. Wait for **Stopped**. If the choice is missing, [check profile compatibility](../guides/virtual-phones.md#requirements-for-saving) before deleting data.
3. For a temporary test, confirm that you want to end it without saving. Choose **End and delete data** where available. To delete a stopped session use the delete action on its card. Review the name, ID and warning carefully.
4. Wait for the operation to finish and check the free slots under **Nodes**. Deleting a disk erases this session's files, settings, apps, SD card and snapshots.

If the card still says **Stopping** or recovery is in progress, open the session log and check the agent connection. Leave containers, database records and volumes in place until the agent confirms cleanup. See [session diagnostics](../guides/session-diagnostics.md).

## 2. Remove an app or snapshot

- **From the device.** In Android, open the app's settings, choose uninstall and confirm. Android may only allow disabling some system apps. You can still reuse the APK in your library.
- **From the library.** In **Apps**, select your file and check the package and version before confirming deletion. An already installed copy will keep working.
- **From the snapshot list.** In a running session open **Information → Emulator snapshots** and delete only the intended name. [Verify the list and disk usage](../guides/boot-and-snapshots.md#5-remove-snapshots-you-no-longer-need).

## 3. Clean a node cache

1. Open **Images → Node caches**, choose the node and wait for its current inventory.
2. Match the digest to the registry and verify you can download that version later. Check saved session dependencies.
3. Select a local copy or preview the retention policy. Review protected entries and the reasons for protection.
4. Confirm the selected entries. Check **Cleanup history** and the node's free space.

The next launch needs to download any missing layers. Other applications' images and the builder cache have separate lifecycles. Avoid global Docker cleanup on a shared host.

## 4. Remove a build from the registry

1. In **Images → Registry**, find the package and expand the full digest. Check active sessions, saved disks, the queue, linked profiles and which version you need for rollback.
2. To switch versions, [change the profile](../guides/images.md#roll-back-a-build). To remove a version, choose **Delete image** and read the preview. Linked profiles will be disabled. The separate option to delete profiles hides them.
3. Before recurring cleanup, preview the retention policy and verify that it protects every required version.
4. If you still need to reclaim storage after deletion, choose **Reclaim space** during a maintenance window. Garbage collection removes unreferenced layers. New starts, pushes and pulls can be temporarily unavailable.
5. Check the history, remaining digests and profile status. Use the registry operator's own tools for an external registry.

Images share layers, so adding up their displayed sizes can overstate physical usage. See [image storage management](../guides/image-management.md).

## 5. Disable or retire a node

1. In the node settings, click **Disable node** to suspend new leases. Wait for existing slots to clear and builds to finish.
2. Check for stopped sessions on that node and agree with the owners on what to retain. [Back up their disks and metadata](android-disk.md). The farm does not automatically move them to another server.
3. For temporary maintenance, stop `agent` and `agent-control` and retain the token and volumes. When permanently decommissioning the node, revoke the token in node settings after normal cleanup.
4. The example below assumes a [standalone Linux agent](agent.md) with no extra GPU files. Otherwise use the project name and file set you used at launch.

```bash
node_farm=(docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml)
"${node_farm[@]}" ps -a
"${node_farm[@]}" stop agent agent-control
```

To resume, run `"${node_farm[@]}" up -d`, verify the connection and enable the node. To remove the standalone agent after backing up, run `"${node_farm[@]}" down`. In a combined installation, stop only the two agent services in the original Compose project.

## 6. Stop the whole farm

Check the queue, active sessions, saved disks and [backups](maintenance.md). Run the following in the directory of a standard local installation.

```bash
farm=(docker compose -f compose.yaml -f compose.agent.yaml -f compose.override.yaml)
"${farm[@]}" ps -a
"${farm[@]}" config --volumes
"${farm[@]}" stop
```

Run `"${farm[@]}" up -d` to resume with the same data. To remove project containers and networks while keeping named volumes, use `"${farm[@]}" down`. Manage external agents and other Docker projects separately. Keep the project name, configuration and keys for a later restart.

## 7. Permanently remove an installation

**Deletion is irreversible.** Test your backup in an isolated environment first. Check with users that no required sessions remain. Remove unneeded session disks through the UI while the server and agents can still perform normal cleanup.

1. Before stopping, record the Compose project name and actual volume names. After `down`, match them to the project label and check the owner, purpose and every mount of each volume.
2. Exclude external volumes, other projects and backups. Inspect each confirmed volume separately. The following commands only display information.

```bash
docker volume ls --filter "label=com.docker.compose.project=${PROJECT:?Set the project name}"
docker volume inspect "${VOLUME:?Set the volume to inspect}"
docker ps -a --filter "volume=$VOLUME"
```

3. Once you have verified the exact name and confirmed that no mounts remain, `docker volume rm "$VOLUME"` deletes that volume. Removing `postgres_data` destroys the database, `app_store` the app library, `registry_data` the images and `agent_adb_keys` the node keys. Avoid forced deletion.
4. Check tags and references from other projects. Remove only tags belonging to this installation. Revoke dedicated external credentials and remove the associated reverse proxy and DNS entries.
5. Only after removing every farm node and network on this host, disable the dedicated service with `sudo systemctl disable --now rdf-egress-firewall.service` if installed. Remove its rules with `sudo /usr/local/sbin/rdf-egress-firewall.sh remove`. For a one-time installation, run `sudo sh deploy/firewall/rdf-egress-firewall.sh remove` from the repository. Preserve shared kernel settings and firewall rules for other services.
6. Confirm that no farm containers or listening ports remain. Follow your organization's policy for retiring local copies of keys and configuration. Retain the protected backup for the agreed period.
