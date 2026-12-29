# Administration

[Documentation](../README.md) · [Work with a device](sessions.md)

Open **Administration** in the left menu to connect nodes, prepare images and profiles, manage access and see who used a device. Your permissions determine which sections are visible. Return to **Sessions** to launch your own device.

## Roles and access

Use **Roles and permissions** to create a role with the read and action permissions a user needs. To assign it, click the shield beside the user. See [the permission list and revocation rules](roles.md).

## Nodes, agents and slots

| Term | What it means |
| --- | --- |
| Server | Authenticates users, stores settings and assigns sessions |
| Agent | Software that launches devices and streams their screens from a machine |
| Node | The machine as shown in the panel, including name, resources, availability and occupied slots |
| Slot | Capacity for one emulator session on a node |
| Profile | A Docker image and the settings used to create a device |

Open **Nodes** to see where devices can run. From here you can connect more nodes or revoke an agent token in the node's settings.

The first agent can connect with `BOOTSTRAP_AGENT_ID` and `AGENT_TOKEN` from the server configuration. The list identifies it as configured in the environment. You can use it without issuing a second token in the interface.

**Physical devices** appears when an agent reports Android phones or tablets connected over USB. **Connected to node** identifies the host that has the device plugged in. This list excludes emulator slots.

## Connect a node

1. Open **Administration → Nodes → Connect a node**.
2. Enter a unique ID, the node IP and a server address reachable from the agent machine. You can change the display name after connecting.
3. Save the issued token and configuration securely. The secret appears at issuance. Keep it away from farm users.
4. Download the agent package and follow the [installation instructions](../deployment/agent.md) on the node.
5. Wait for **Online**. If the node fails to connect, check the server address, token and agent logs.

Give each simultaneously running machine its own ID.

## Configure a node

Click the node card to see its IP, last response and current sessions. You can rename the node, choose how to calculate capacity and set CPU and memory limits per slot in the same window.

The resource pairs compare occupied slots, launch CPU allowance, available memory and free disk space with their respective totals. The CPU allowance is the number of logical processors the farm may use. For current utilization, open diagnostics. A dash means the agent did not report the value.

### Check the node status

Card headers have the same colors on the overview and **Nodes**. An administratively disabled node stays gray even if it later disconnects.

| Status | What to do |
| --- | --- |
| Online, green | The agent is responding. New sessions can start if slots and resources are available. |
| Disabled, gray | An administrator has paused launches. Click **Enable node** when maintenance is complete. |
| Offline, red | The server lost contact with the agent. Check the process and its server connection. |

Use **Disable node** for scheduled maintenance. Running sessions continue. If you also need to stop the agent, wait for the slots to be released or end those sessions with the owners' agreement.

**Revoke token** removes the agent's access to the server. To pause new launches temporarily, disable the node.

### Choose the slot count

In manual mode, set a fixed number of slots. On a small node you might start with two and measure utilization with both devices running.

For Android emulators, both modes reserve 20% of logical CPUs, rounded up to at least one CPU. A node with 12 threads reserves three, leaving nine for all emulators combined. Dynamic mode also reserves 20% of memory when calculating capacity.

Node settings and launch options show the reserve and available CPU allowance. If one session already holds five of nine CPUs, a second session can use up to four when a slot and memory are available. Queue a larger request until resources are released. The server counts the allocations of starting, running and stopping devices, even when idle. If an older node has a slot configured for ten CPUs but only nine available, the limit for that launch is nine.

**CPU per slot** and **Memory per slot** also restrict which profiles fit. A profile with a 6 GB container cannot run in a 4 GB slot. The editor identifies incompatible profiles before saving.

Reducing the number of slots leaves devices running. New sessions become available when occupancy falls below the limit. Dynamic capacity requires an agent with slot policy support. The interface indicates when an upgrade is needed. See [slot and ADB limits](node-scaling.md).

### Check load and ownership

Expand **Node diagnostics** for CPU usage, memory, disk, GPU, agent version and limits. Check when the last sample was taken. The agent's limits show its CPU and memory allowance. They do not measure its current consumption. Check GPU detection and NVIDIA runtime availability separately. Detecting a card cannot guarantee the container can use it.

Under **Occupied slots**, review the profile, owner and state. Click the entry to open that session.

### Remove an agent from the farm

1. In **Nodes**, click the red trash icon on the node card. This requires `nodes.manage`.
2. Check the name and ID. The server blocks removal if the node has active or saved sessions, occupied slots or requests waiting for it. If the node builds images, wait for builds to finish. To unassign the builder when removing the node, select the checkbox in the confirmation dialog. This requires `images.settings`. If the node is offline, verify that its jobs have finished on the node itself.
3. Confirm removal. The node disappears from the list and the connection closes. The old ID can no longer connect, even with a token from the server configuration.

The agent software stays on the machine. To reconnect it, use a new ID and token. To pause a node temporarily, disable it in its settings.

## Choose an image

A profile specifies an Android image and the resources its device will use. For a first installation, [build an image from the catalog](build-android.md). If you already have a custom image, [verify compatibility and ADB authentication](images.md#third-party-images) first. Database migrations supply starter profiles.

When creating or editing a profile, click **Docker image**. With image read access, you will see published builds in the built-in registry. Start typing an Android release, API, architecture, tag or part of the digest. Current builds come first. Click a row or use the arrow keys and press Enter. Esc closes the list and keeps what you typed.

For an external registry or your own image, type the full reference in that same field. This works even without permission to view the list. Selecting a build pins its digest. For a current build, the profile also keeps the tag for future catalog updates.

A full image reference looks like this.

```text
registry.example.com/rdf-emulator:36.1-google_apis-x86_64@sha256:DIGEST
```

In this example, `36.1-google_apis-x86_64` is the build tag. Replace `DIGEST` with the 64 hexadecimal characters from the reference in **Registry**.

The agent pulls a missing image on the first launch, then uses its local copy. Running a ready image requires no SDK archive download or image build on the session node.

### Add another Android version

Open **Device profiles → Image catalog**. Select a builder and registry, choose the Google system packages and click **Build**. The farm saves the jobs, checks that Android boots and publishes by digest. Profile creation continues in the background when the dialog is closed.

ATD images are lightweight variants for automated testing. Choose a standard image for an interactive session. You can cancel queued and active builds. See [registry setup and builds](../deployment/registry.md).

## Create a profile

Go to **Administration → Device profiles → Profile**. Replace the sample registry reference and `DIGEST` with the values from your verified build.

| Field | Example |
| --- | --- |
| Profile ID | `android-16-google-apis` |
| Name | `Android 16 · Google APIs` |
| Android version | `16` |
| Main Docker image | `registry.example.com/rdf-emulator:36.1-google_apis-x86_64@sha256:DIGEST` |
| Device type | Phone or tablet |
| Android flavor | Google APIs |
| API level | `36` |
| Architecture / ABI | `x86_64` |
| Container CPUs | `4` |
| Container memory | `6144` MB |
| Android cores | `4` |
| Android memory | `4096` MB |
| Default / maximum internal storage | `16` / `32` GB |
| Default / maximum SD card | `1` / `4` GB |
| Emulator arguments | `-no-snapshot` |

Use these values as a starting point. Check node load and peak memory with the apps your team actually runs. Remove conflicting snapshot flags before [enabling Quick Boot or named snapshots](boot-and-snapshots.md).

### Container and Android resources

The **container** limit covers the entire emulator process. **Android** settings allocate resources to the guest inside it. The editor requires at least 1024 MB of container memory beyond the amount assigned to Android.

Software rendering and WebView can need considerably more headroom. Measure peak usage. Reaching the container's memory limit can kill the emulator instead of reducing Android's allocation. Session diagnostics record the OOM cause.

Use verified values for the model, resolution, ABI and Android flavor in the profile. Editing the description cannot change the image's contents. When unsure, leave optional fields empty and check the actual device after launch.

Use the dedicated Android core and memory fields. Avoid duplicating `-cores` or `-memory` in the additional arguments.

### Storage limits at launch

- `diskGb` sets internal storage to 2–128 GiB by default.
- `diskMaxGb` limits what a user can request. When omitted, the limit is `diskGb`.
- `sdcardGb` sets an SD card of 1–32 GiB. Leave it empty to omit the card.
- `sdcardMaxGb` defaults to the configured SD size. Set it to allow users to enable a card or increase its size.

Users may reduce internal storage to 2 GiB and disable the SD card. Increases are limited by the profile. These values size storage inside Android. A host-level quota on the entire container is a separate concern. Use the dedicated fields and omit `-partition-size` and `-sdcard` from the extra arguments.

### Container environment variables

The administrator can set `containerEnv` for settings read by the Docker image, for example `{"TZ":"Europe/London"}`. These values cannot add mounts, devices or container capabilities.

Use up to 16 variables. Each value may contain up to 512 characters with no newlines or control characters. Names contain letters, digits and underscores and start with a letter or underscore. The farm reserves `ADBKEY_PUB`, `EMULATOR_PARAMS`, `AVD_CONFIG`, `PATH`, `HOME`, `USER`, `HOSTNAME` and the prefixes `NVIDIA_`, `LD_`, `DOCKER_` and `RDF_`. Keep tokens and passwords out of profile settings.

Mark the profile as recommended to feature it for new sessions. Disabling a profile removes it from the launch list until you enable it again.

### GPU settings

Keep one profile for each Android configuration. The user selects **GPU acceleration** at launch and the farm sets up graphics according to the node. NVIDIA nodes use CUDA through NVIDIA Container Toolkit. Compatible DRI nodes give the agent access to the render device. The standard image uses SwiftShader for software rendering when acceleration is off.

Both modes use the same image and memory limit. Test both before offering the profile to users. The launch dialog explains whether the requested GPU mode is unsupported or currently busy.

## Users and access

Manage local accounts under **Users**. Available operations depend on the sign-in provider. Users can supply their name, company and job title in their profile.

After deleting a local account, an administrator can create a new account with the same login. It receives a new ID, password and assigned role, without the previous account's settings, access or history. Deleted LDAP and OIDC accounts remain blocked.

LDAP and Active Directory supply names, job titles and companies from directory attributes. OIDC uses claims returned by the provider. These fields refresh on the next sign-in. If a value is empty, check what the provider returns. Change external account passwords at the provider.

API keys are under **Tokens**. Personal tokens have the owner's permissions. System tokens give administrative integrations access to sessions and service settings. For ordinary test scripts, use a personal token with a suitable expiry date.

## History, journal and statistics

- **Sessions** shows running devices and available actions.
- **Usage history** shows slot occupancy per node, session counts and durations, startup failures and user activity.
- **Journal** records rentals, user and administrator actions and service messages.

After a session ends, its active record and access grants are removed. History keeps the owner, time and node. It cannot restore the device or its files.

Users can view their own history in their profile. Administrators can review the whole farm. To investigate a problem, find the session by owner and time, then compare journal entries with the agent logs.

### Disable or delete a profile

Under **Administration → Device profiles**, green headers indicate enabled profiles and gray headers indicate disabled ones. The status text appears below the name.

- **Disable** prevents new launches while keeping the profile available for later use.
- **Delete** removes the profile from the catalog after confirmation. Session history and images cached on nodes remain. The interface cannot restore a deleted profile, and its ID cannot be reused.

Before deletion, finish active sessions and cancel queued requests. Stopped sessions can still depend on the profile. Owners can see their cards in **Sessions → My sessions**. Deleting a card removes its saved disk. If the data is still needed, disable the profile and keep the cards. An error leaves the confirmation dialog open and displays a notification.

## JSON profiles, secrets and Docker options

Read [Images and profiles](images.md) for the full import format and compatibility notes.

- **Import and export.** Open **Device profiles → Import JSON** and review the preview before applying it. New profiles start disabled. Updating existing ones requires an explicit selection. Export replaces environment values with `null`.
- **Container variables.** The editor masks saved values. Leave a masked row unchanged to keep it or supply a replacement. Values are encrypted with AES-256-GCM using `SECRETS_KEY`.
- **Docker options.** A separate JSON field accepts `shmSizeMb`, `ulimits`, `tmpfs`, `sysctls`, `command`, `entrypoint`, `emulatorParamsEnv`, `adbKeyEnv` and `farmFlags`. You cannot request privileges, host networking, devices or volume mounts.
- **Journal.** Import operations record who changed each profile. The farm excludes file contents and variable values from the audit entry.

## Allow changes at launch

Set a global launch rule for ordinary users. For each profile, choose whether to inherit that rule, allow changes or deny them. The server repeats the permission check when creating a session. Administrators can change options independently of the ordinary user policy. GPU selection still depends on the node.

## Account management and diagnostics

**Users** sorts accounts by name and shows each login, registration date and administrator status. Use the card actions to edit, generate a password reset or delete the account. You cannot delete yourself or the last administrator.

Deletion revokes access, cancels queued requests and starts stopping devices. The server releases a slot only after confirmed cleanup. If the agent is unavailable, stopping resumes when it reconnects. History is preserved. For a managed Keycloak or LDAP account, also block access at the provider when required.

Use **Journal** to view actions, follow the application log and open diagnostics by session ID. The service log includes server, agent and emulator events, node connections, API operations, failures and slow requests. Entries show the source, event code, node and session IDs when available. Successful background polling is omitted. The live log holds the latest 2,000 lines since server startup. Session diagnostics retain a separate history of launches, stops, ADB checks and container status and output, including failed launches.

Use **Logcat** inside the session for Android app logs. You can pause live updates and change the font.

## Manage images

**Administration → Images** brings together the registry, node caches, retention policies and cleanup history. Explicit deletion disables linked profiles. You may also remove the linked profiles along with the image. Assign cleanup and image removal permissions separately in **Roles and permissions**. See [the cleanup guide](image-management.md).

### Load the Google catalog

While the catalog loads, the dialog reports the current stage. The builder checks tools, prepares SDK Manager, requests Google's list and processes the result. During tool builds it shows Docker steps and a download percentage when available.

Elapsed time and the builder's last response are separate. If the connection drops, the interface reports that it cannot check the current status. You can close the dialog and reopen it to follow the same task. Simultaneous requests share a preparation container. If the download fails, retry it before changing the selected builder.
