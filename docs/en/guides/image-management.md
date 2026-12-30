# Manage images and reclaim disk space

Open **Administration → Images**. Viewing images requires the corresponding read permission. Roles grant cleanup and deletion separately.

First, find out which disk is filling up. If only one node is short of space, start with the [local cache](#node-caches). For shared storage, check the **Registry** tab. The agent can download a local copy again as long as the original build is in the registry.

The summary shows layer sizes and the numbers of unused and protected images. Click a category to filter the list. Combine search with status and Android version filters. Copy a digest or registry reference from the relevant row.

Selections survive filter changes. Before removing images, check the selection count and total layer size. The link for items outside the filter reveals selected rows that are currently hidden. Refreshing excludes newly protected or missing images from the selection. Shared layers can be counted more than once, so the total is only an estimate of the space you might recover.

## Registry

Here you can see every version of `rdf-emulator`, including untagged ones. Each row lists the digest, Android package, date, layer size and linked profiles. Search by package, tag or digest. The farm leaves other repositories alone and blocks garbage collection on a shared registry.

1. Select the relevant versions and open the removal preview. Check linked profiles carefully. The farm disables them automatically. Choosing to remove them as well hides them like a normal profile deletion and preserves session history.
2. Check which versions are protected by running sessions, occupied slots, queued requests, saved disks or downloads. Incomplete builds and transfers block maintenance.
3. For policy-based removal, preview cleanup instead of selecting individual versions. The preview keeps the versions required by profiles, including disabled ones, as well as current builds and versions in use.
4. To reclaim space already eligible for garbage collection without deleting more versions, choose **Reclaim space**.

During maintenance the farm pauses new sessions, publication and downloads. Running devices continue to work. The supervisor lets existing HTTP requests finish, deletes the selected manifests, stops Distribution, runs garbage collection and starts Distribution again. It avoids `--delete-untagged` because profiles and indexes can depend on untagged versions.

The registry allows up to 24 hours for garbage collection. Schedule a maintenance window if the registry holds terabytes of layers. You can close the panel and check **Cleanup history** later.

The farm recognizes references pinned by digest in `rdf-emulator` even when they use an old registry address or a mirror. Renaming a server preserves both protections and links to profiles.

### Recover a removed build

A profile that refers to a removed image cannot be enabled or used for a new session. Wait for cleanup to finish successfully, then start a new build from the catalog. If the digest matches the removed build, the server verifies publication under the correct tag. Reopening an old job or its log cannot restore an image.

After the build succeeds, the server creates missing profiles with new IDs and enables them, even if the image digest is unchanged. Profiles you kept during cleanup remain disabled. If the digest changed, first update them to the new build through the catalog, then enable them in **Device profiles**. Local copies on nodes have a separate cleanup process.

Manage an external registry with the provider's tools. You can still manage local node caches in the farm.

## Node caches

Choose a node to review its local images. Remove individual copies, preview the retention rules or run cleanup on all connected nodes. You can process offline nodes when they reconnect.

Select **Delete selected** to open **Cleanup progress**. The farm checks dependencies first. You can cancel this check without deleting anything. Review the plan before you confirm, as it can include untagged intermediate images.

After you confirm, the window shows elapsed time and the number of images the agent has verified as removed. You can hide the window and reopen it with **Cleanup progress**. If the connection drops, the panel keeps the last known count and retries the status request. See **Cleanup history** for the result and any errors.

The agent removes only images labeled `remote-device-farm.contract=emulator-v1`. Existing containers, profile references, the current catalog, queued requests and downloads protect images. An unrelated tag that shares the same local image ID protects it too. The agent leaves SDK and build caches and other applications' images intact. It never uses a system-wide Docker prune or force removal.

If the node is preparing a session, pulling, building or verifying an image, cleanup waits. A removed local copy will be downloaded again if it is needed.

Under **Usage**, select a protection reason or the shield at the end of the row. You can search by container role, name or ID. Resolve each relevant dependency and refresh the list.

The first column identifies the Android package. **Usage** tells you what holds a local reference. Each NVIDIA emulator runs its own Xorg process inside its container. If **Xorg display server** appears as a separate protection reason, a standalone graphics container was created from the same image. It may belong to an older installation. Check for clients before scheduling maintenance.

- **Current package build.** A catalog reference protects the cache even when no profile uses it. Publish the next version to release the old copy. If the entire farm no longer needs the current build, review the plan before removing it under **Registry**. Wait for cleanup to succeed and refresh **Node caches**.
- **Linked profile.** Check the references in the row. Even a disabled profile can keep an image. Move that profile to a different version or delete the profile if it is obsolete.
- **Saved device.** A stopped session may still need the exact build. Preserve the data first. Only the owner can delete the device under **My sessions**.
- **Session, queue entry, transfer or build.** Finish the relevant operation and wait for normal cleanup.
- **Docker container.** Match its name and ID on the selected node with `docker ps -a --no-trunc`. Even a stopped container holds a reference. The panel blocks image and tag removal while the container exists.
- **Dependent images.** Look up the IDs on the node with `docker image ls -a --no-trunc`. Keep the parent if you still need any of its children. You can select unused copies together with their parent.
- **Additional Docker reference.** You can remove a specific tag from the panel without signing in to the node. First make sure no other service needs that name.

### Remove one local tag

1. Open **Images → Node caches**, choose the node and select the shield on the image row.
2. Select **Remove tag** next to the exact name you no longer need. Check the node, full image ID and the other names that will remain. If this is the last reference, Docker may also remove the local copy. The registry image is unaffected.
3. Confirm **Remove tag**. Check **Cleanup history** for the tag and any removed image ID. If the copy is still cached, you can review it separately for cleanup.

This action requires an updated server and agent, permission to view images and nodes, and permission to run cleanup. The button appears only for eligible tags with no other protection reasons. Retention policies cannot remove these extra names. Each confirmation can be used once. Open a new preview if the tag changes or ten minutes have passed. If the connection drops, refresh the cache and check the history before trying again.

While the job is queued or running, the farm prevents profiles from adopting the selected tag. External tools can still change Docker tags independently. Pause any such updates to this name until the job finishes.

### Why a similar image can appear after cleanup

Different builds can share the same name and size. Compare the full IDs in **Cleanup history**. Docker usually hides an untagged parent until its last child is removed.

Updated agents also report intermediate images. Expand the preview to verify their IDs before confirming. The limit of 100 images per job includes these parents. The farm keeps shared parents if any child is retained. Retention rules also check the age of intermediate images. Older agents may require another review after cleanup.

An image's size includes its parent layers. When the parent size is known, the panel shows the difference next to the full size. The amount of disk space recovered depends on the layers Docker continues to use.

The farm allows up to 24 hours to remove the selected copies from a node. Before each removal, the server checks whether any profiles or sessions now depend on the image. While Docker removes an image, the node rejects new launches. Other nodes remain available. Wait for cache cleanup to finish before starting registry maintenance.

The server saves the result for each processed image. If the connection drops, Docker may finish a deletion already in progress. The agent stops sending further requests. Refresh **Node caches** before confirming another cleanup and select only the remaining copies.

The agent records usage times in `cache-usage.json` in the existing build state volume. For images pulled before an upgrade, the first detection after that upgrade starts the timer. The Docker creation date is irrelevant here.

## Retention policies

Automatic cleanup is off by default. Once enabled, the server checks the schedule in the background, even when the interface is closed. PostgreSQL stores the rules and jobs.

- **Registry.** Set how many recent versions to keep per package and the minimum age of unused builds to remove. Unknown builds without verified metadata are excluded from automatic deletion.
- **Cache.** Specify the maximum time since last use and the target size in GB. Set the size to zero to disable the size limit. If the cache exceeds the target, the oldest eligible copies are considered first.
- **Schedule.** Set an interval of 1–720 hours. The first check runs on the next server cycle after you enable it.

Images can share layers, so adding their listed sizes overestimates the space garbage collection might recover. Protected copies alone can exceed the cache target. When no eligible copies remain, the agent keeps images still in use.

## Review history and resolve errors

**Cleanup history** shows the stage, result and errors for manual and scheduled jobs. If the preview changes, confirm the new plan. For multiple nodes, the farm creates a separate job for each so you can review successful and failed results independently.

After a restart, the server resumes polling the saved registry job. The supervisor marks unfinished work as interrupted. If a cache deletion has an unknown outcome, refresh the inventory before retrying. The farm will not replay it automatically.

A partial failure can leave profiles disabled. Versions already removed stay blocked. You can select verified surviving versions in profile settings.

A corrupted usage history prevents cache cleanup while leaving the agent and sessions running. Repair `cache-usage.json` and restart `agent-control`. Missing usage dates start again. The service log records job stages and errors, and the audit log records completion.

## Upgrade an installation

Before your first cleanup, [back up the farm and upgrade it](../deployment/maintenance.md). Wait for builds to finish and active sessions to release their slots. For standalone agents, follow the [node upgrade guide](../deployment/agent.md#upgrade-a-node). Keep the original Compose project name, file order and environment settings.

The existing `registry_data` volume stays in place. The `registry_control` volume holds the service token and supervisor state. The server mounts it read-only. Control port 5001 stays unpublished on the host. Distribution listens only on loopback inside the container. The farm server requires no Docker socket.

See [registry deployment](../deployment/registry.md) and [OpenAPI](../../api/openapi.yaml).
