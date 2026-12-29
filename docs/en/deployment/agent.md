# Connect a Linux agent

An agent runs on the machine that will host devices. It connects to the server, reports available slots and executes commands from the UI.

[Start the server](server.md), then install the agent from a checkout for development or from the server's downloadable archive if Git access is unavailable. The archive is public. An administrator supplies the connection token separately.

Run the commands below in Bash on the Linux node.

The [single-host setup](first-run.md) includes an agent in the same Compose project. If it already appears under **Nodes**, continue to [image verification](../guides/build-android.md). Never start a second agent with the same ID.

## Check the node

| Requirement | How to check |
| --- | --- |
| Linux x86-64 | `uname -m` prints `x86_64` |
| KVM device | `test -c /dev/kvm && echo "KVM found"` |
| Docker Engine 28 or later | `docker version --format '{{.Server.Version}}'` |
| Docker Compose v2 | `docker compose version` |
| Docker access for the current operator | `docker info` succeeds |
| Server and image registry connectivity | Open the server address and pull the selected image from this node |

A virtual machine needs nested virtualization. These instructions target Linux with KVM. Docker Desktop on macOS and Windows is outside this setup. See [Google's requirements](https://github.com/google/android-emulator-container-scripts#requirements).

Budget CPU and memory for the chosen profiles and the host itself. Start with one slot. After the first successful test, adjust capacity in node settings.

## Prepare a build node

A catalog build needs at least 35 GiB of free disk space and 12 GiB of available RAM. The builder is capped at 4 CPUs and 6 GiB. Every five seconds the agent checks host resources and stops the build if capacity runs low. See [build limits, cache and Docker requirements](../../../deploy/emulator/README.md). Running a prebuilt image does not require the extra build reserve.

In the container setup, `AGENT_IMAGE_BUILD_DISK_PATH` defaults to `/`. If the agent runs directly on the host, point it at Docker's data root to monitor the filesystem that stores the images.

## Option 1. Install from the repository

### 1. Obtain the ID and token

For the **first node**, map values from the server configuration as follows.

| Server `.env` | Node `.env.agent` |
| --- | --- |
| `BOOTSTRAP_AGENT_ID` | `AGENT_ID` |
| `AGENT_TOKEN` | `AGENT_TOKEN` |

For **additional nodes**, open **Nodes → Connect a node** and create a connection token. The server assigns the ID automatically. Save the token when it appears because the UI shows it only once. Assign each token to one node and keep it for subsequent connections.

### 2. Create the configuration

Start in a directory where you want to keep the node's source files. This example is for a new installation. It stops on clone failure and uses `set -C` to protect existing settings.

```bash
git clone https://github.com/kavabunga6/remote-device-farm.git &&
cd remote-device-farm &&
(umask 077; set -C; cat .env.agent.example > .env.agent)
```

If you already have the repository, enter its directory. Keep an existing `.env.agent` and verify its values. If the file is missing, run only the last line of the block. For an existing node, follow the [upgrade instructions](#upgrade-a-node).

Edit `.env.agent` with your node's details. This example uses a preassigned ID for the first node.

```dotenv
AGENT_ID=agent-1
AGENT_NAME=Lab node 1
AGENT_TOKEN=REPLACE_WITH_THE_SERVER_TOKEN
AGENT_SERVER_URL=https://farm.example.com
AGENT_HOST_IP=192.0.2.20
AGENT_SLOTS=1
AGENT_EMULATOR_STREAM=scrcpy
AGENT_ALLOWED_IMAGE_PREFIXES=us-docker.pkg.dev/android-emulator-268719/images/
AGENT_EMU_CONSOLE=auto
```

For NVIDIA, install a compatible host driver and the NVIDIA Container Toolkit. For DRI, set `AGENT_DRI_DEVICE=/dev/dri/renderD128` to the correct device path. The node reports available methods through `gpuCapabilities` as `cuda`, `gpu` or both. When a user requests acceleration at launch, the farm selects a supported method and connects the device to the Android container. See [image settings](../guides/images.md).

For the first node, `AGENT_ID` must match `BOOTSTRAP_AGENT_ID` on the server, normally `agent-1`. Use the server's `AGENT_TOKEN`. For a newly issued automatic token, keep `AGENT_SERVER_URL` and `AGENT_TOKEN` and remove `AGENT_ID`. You can set a display name and management address with `AGENT_NAME` and `AGENT_HOST_IP`. Users without `nodes.view` see the name only, with the IP and network telemetry hidden.

Replace the sample server address and the example node IP `192.0.2.20`. Leave `AGENT_HOST_IP` blank if there is no suitable stable IP.

The [quick start](../../../README.md#quick-start) puts the agent and server in one Compose project. Keep the generated `ws://web:80/agent/connect` address for that setup.

For a separate installation, use a host and port reachable from the agent container.

```dotenv
AGENT_SERVER_URL=https://farm.example.com:8443
```

Node.js inside the container must trust the server certificate. The container's `localhost` points back to itself. It cannot reach a host port bound only to loopback through `host.docker.internal`. Use a shared Docker network or an HTTPS endpoint reachable from the node. Older configurations can keep `AGENT_BROKER_URL`. If both URL variables are set they must identify the same server.

### 3. Install the network policy

Install the [firewall and policy file](../../../deploy/firewall/README.md) before starting devices. Management bridges block inter-container connections by default. The rules let the agent initiate TCP and UDP connections and receive replies while blocking reverse access. Keep `net.bridge.bridge-nf-call-iptables=1` enabled across reboots as described in the firewall guide.

### 4. Start the agent

```bash
docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml up --build -d
docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml ps -a
docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml logs --tail=100 agent agent-control
```

Confirm all three results before allocating a device.

- `agent` and `agent-control` are running.
- The one-time permissions job `agent-keys` exited with code `0`.
- The UI lists the node as **Online** under **Nodes**.

The `--build` option builds the agent software. The node pulls the Android image separately when a user starts a session.

Keep `--env-file .env.agent` and `-p rdf-agent` in subsequent standalone commands. The first passes configuration such as the IP address. The second keeps the Compose project name stable.

## Option 2. Install from an archive

### 1. Download and verify the archive

Open **Nodes → Connect a node** to get the archive link, version, size and SHA-256. The same information is available at `/api/downloads/agent/info`. Copy the expected checksum from a trusted source. The download requires no token.

On the node, choose a private installation directory outside the project checkout. Set `url` to your farm's download address. If your HTTPS service uses a private certificate authority, ask the administrator for its certificate and add `--cacert /path/to/farm-ca.pem` to the curl command.

```bash
(
  set -euo pipefail
  umask 077
  url=https://farm.example.com/api/downloads/agent
  tmp=$(mktemp -d /tmp/rdf-download.XXXXXXXX)
  archive="$tmp/rdf-linux-agent.tar.gz"
  trap 'rm -f -- "$archive"; rmdir -- "$tmp"' EXIT
  read -r -p 'SHA-256: ' expected
  [[ "$expected" =~ ^[0-9a-fA-F]{64}$ ]]
  curl --proto '=https' --fail --show-error --silent --max-time 180 \
    "$url" --output "$archive"
  printf '%s  %s\n' "$expected" "$archive" | sha256sum --check --strict -
  mkdir -m 700 rdf-agent
  tar -xzf "$archive" --no-same-owner -C rdf-agent
)
```

Paste the checksum when prompted. Once the check succeeds, the command creates `rdf-agent` and extracts the agent source, `Dockerfile`, `.dockerignore` and `compose.agent.yaml` there. It removes the temporary download from `/tmp` on exit. Stop if anything fails. If the directory exists, choose another location for the new version. Extracting over an existing installation could overwrite files that have the same names.

The server's Docker build prepares the archive. A server running from source may have no archive. The bundle excludes deployment settings, passwords and certificates.

### 2. Set the address and token

Only after the archive has passed verification and extracted successfully, enter the new directory.

```bash
cd rdf-agent
```

Ask an administrator to create a connection token under **Nodes → Connect a node**. Download `.env.agent` from that dialog and transfer it securely, or create it in the new `rdf-agent` directory next to `compose.agent.yaml`. Restrict its permissions with `chmod 600 .env.agent`.

```dotenv
AGENT_SERVER_URL=https://farm.example.com
AGENT_TOKEN=REPLACE_WITH_THE_NODE_TOKEN
AGENT_SLOTS=1
AGENT_EMULATOR_STREAM=scrcpy
```

Set the actual server address and token **on the node in `.env.agent`**. The address in the dialog is a suggestion. Change `AGENT_SERVER_URL` if the node reaches the server at a different address. The agent uses WS for HTTP origins and WSS for HTTPS. Node.js in the container must trust the server certificate.

For a private CA, request the root and any required intermediate certificates in PEM format. The server certificate alone may be insufficient. Store the public chain in `farm-ca.pem` alongside the Compose file and create `compose.agent.tls.yaml`.

```yaml
services:
  agent:
    environment:
      NODE_EXTRA_CA_CERTS: /etc/rdf/farm-ca.pem
    volumes:
      - ./farm-ca.pem:/etc/rdf/farm-ca.pem:ro
```

Only put public certificates in `farm-ca.pem`. Run `chmod 644 farm-ca.pem` so the agent process can read it.

Add `-f compose.agent.tls.yaml` after `-f compose.agent.yaml` on every startup or upgrade. For downloads use `curl --cacert farm-ca.pem` and keep TLS verification enabled. Configure [Docker registry trust](registry.md) separately on the host.

New tokens identify the node across restarts without manually entering the ID or IP in the UI. Legacy tokens created with an explicit ID and the bootstrap token still require the original `AGENT_ID`. Preserve node configuration and volumes. Never share a token between machines.

### 3. Install the network policy

On hosts with systemd, use the files from the archive's `firewall/` directory.

```bash
(
  set -euo pipefail
  sudo install -m 0755 firewall/rdf-egress-firewall.sh /usr/local/sbin/
  sudo install -m 0644 firewall/network-policy.json /usr/local/sbin/
  sudo install -m 0644 firewall/rdf-egress-firewall.service /etc/systemd/system/
  printf 'br_netfilter\n' | sudo tee /etc/modules-load.d/rdf-bridge.conf
  printf 'net.bridge.bridge-nf-call-iptables = 1\n' | sudo tee /etc/sysctl.d/90-rdf-bridge.conf
  sudo modprobe br_netfilter
  sudo sysctl -p /etc/sysctl.d/90-rdf-bridge.conf
  sudo systemctl daemon-reload
  sudo systemctl enable --now rdf-egress-firewall
)
```

On hosts with another init system, apply the script after Docker starts and before granting device access. Keep bridge netfilter enabled across reboots. Without the policy, new management connections remain blocked.

### 4. Connect the node

These commands assume standard trusted certificates. If you created `compose.agent.tls.yaml`, add `-f compose.agent.tls.yaml` after `-f compose.agent.yaml` in both Docker commands.

```bash
chmod 600 .env.agent &&
  docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml up --build -d &&
  docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml logs --tail=100 agent agent-control
```

The node appears under **Nodes** after its first connection. Possession of the archive grants no farm access. The server verifies the token on each connection. Revoking the token ends the agent's access. Use `.env.agent` to set `AGENT_NAME`, `AGENT_HOST_IP` and allowed image sources.

```dotenv
AGENT_ALLOWED_IMAGE_PREFIXES=us-docker.pkg.dev/android-emulator-268719/images/
```

Add your registry prefix to the comma-separated list. Building the agent containers needs network access. Installation does not preload Android images.

## Route connections through the server

With the default `AGENT_ALLOW_DIRECT_CONNECTIONS=0` the browser receives the screen and sends commands through the server. The agent opens an outbound WebSocket connection. This requires no inbound node ports.

Standard `adb connect` also uses the **server** address and an assigned TCP port. [Configure a server ADB range](server.md#connect-with-adb-connect). Keep the Android container's `5555` port and the agent's local ADB server private. Without a configured server range external ADB is unavailable. The farm never substitutes the node address.

A value of `0` blocks direct WebRTC even in an older setup with `AGENT_WEBRTC_ENABLED=1`. The agent creates no direct connection and supplies the viewer with no ICE addresses or STUN/TURN parameters. Use WebSocket for the screen.

For optional direct streaming, explicitly set `AGENT_ALLOW_DIRECT_CONNECTIONS=1` and [configure WebRTC](../guides/transport-comparison.md). In this mode an authorized viewer may learn network addresses of the node. ADB continues to go through the server.

## Images, streaming and the builder

New installations use scrcpy over WebSocket. On an existing node check `AGENT_EMULATOR_STREAM` in `.env.agent` and Compose overrides. An explicit `native` setting survives upgrades. To return to scrcpy, change it to `scrcpy` and recreate the agent once the active sessions finish.

Linux nodes with NVIDIA can use [NVENC for streaming and NVDEC for VP9 playback](../guides/nvenc.md). NVENC requires an agent build with the encoder and shared buffer. NVDEC needs [support in the Android image](../emulator-images.md#image-changes-for-nvdec) and explicit activation. Both modes are experimental.

In automatic mode the agent caps software-rendered streams at SD from the first frame. If measurements show slow streaming even with hardware graphics, set `AGENT_EMULATOR_STREAM_TIER=low`. To revert, unset it or choose `auto`. Recreate the agent after all slots are free. [Stream sizing](../guides/nvenc.md) leaves Android display resolution, manual selections and USB unchanged.

Managed emulators also support an [experimental gRPC/WebRTC capture source](../guides/native-emulator-stream.md). Selecting `AGENT_EMULATOR_STREAM=native` does not require allowing direct browser connections to the node.

Open **Device profiles → Image catalog**. A connected KVM node downloads the SDK, builds the Docker image, verifies Android and pushes the result to the registry. See [registry and build queue setup](registry.md).

Use the catalog for standard images. Before enabling a vendor build, [verify ADB authentication](../guides/images.md#third-party-images). Some images disable key checks. Leave RAM and disk space for the builder. User sessions take priority over verification. Preserve `agent_image_builds` across restarts. Add `<registry-address>/rdf-emulator` to `AGENT_ALLOWED_IMAGE_PREFIXES` if you restrict sources.

## Configure GPU access

The farm selects acceleration at session startup based on node capabilities. The host administrator installs the drivers.

### Intel and AMD with DRI

Set `AGENT_DRI_DEVICE=/dev/dri/renderD128` in `.env.agent`, verify the path and start the agent.

```bash
docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml -f compose.agent.dri.yaml up -d --build
```

Keep both `-f` arguments for upgrades. Only `agent-control` receives the render node. The agent reports DRI availability to the server.

### NVIDIA

Install a compatible driver and NVIDIA Container Toolkit on the host. Verify GPU access in a regular test container using the Toolkit instructions. Coordinate Docker configuration changes with other users of the host.

```bash
docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml -f compose.agent.nvidia.yaml up -d --build
```

The `gpus` field requires Compose 2.30 or later. This overlay enables `nvidia-smi` and telemetry for the I/O agent. The control process mounts the devices and graphics libraries for the Android container. Verify the actual Android renderer after launch. A GPU in the node inventory alone cannot confirm acceleration.

Get the additional Compose files from the repository. If you installed from the archive, copy the matching overlay beside `compose.agent.yaml`.

## Management network compatibility

After connecting, the agent checks the actual interface MAC. Docker APIs earlier than 1.54 may ignore the requested MAC. For a new attachment on those versions, `agent-control` runs a fixed `ip link` command as root in the I/O agent's network namespace and checks the address again. This short privileged Docker exec leaves persistent agent processes and emulator permissions unchanged. The stock agent image includes `iproute2`. Native streaming uses an ICE/UDP connection initiated by the agent on the same management network without external STUN between agent and emulator.

Docker can change the management interface MAC when the I/O agent restarts. A compliant attachment is reused. On Docker API 1.44–1.53, if the kernel reports a different locally administered unicast MAC assigned by Docker, the agent may replace only its own attachment after checking the network, bridge isolation, participants, emulator interface and DNS name. It detaches the old interface without force and verifies the new one against the kernel. The emulator container and its network stay in place.

Failure to verify the agent's own interface interrupts recovery and triggers a new Docker reconciliation. Access remains closed until verification succeeds. Broken network isolation or an incorrect disk mount can still stop the emulator. Wait for leases to finish before scheduled maintenance. See the [session recovery test](../validation/android-persistence.md#verify-session-recovery).

When a new session fails verification, startup stops and its networks are cleaned up. The agent does not acquire permission to rewrite an already attached interface. Keep Node.js and `/usr/sbin/ip` in custom agent images and leave firewall checks in place.

## Cleanup after a session {#cleanup-and-updates}

Shutdown removes the emulator container, writable layer, anonymous volumes and networks. If cleanup fails, the agent retains the slot, retries and informs an administrator. Resolve the cause before attempting any manual changes.

**Disconnect personal phones before enabling USB.** The agent can automatically erase an allowlisted device before its first lease. Supply an explicit list of serial numbers and a verified [full reset script](../usb-reset-script.md). Keep quarantine state and ADB keys on persistent storage. If the clean record is lost, the phone must [go through cleanup again](../device-providers.md).

## Upgrade a node

Before a planned upgrade, arrange with users to finish or save their sessions. Install the firewall and `network-policy.json` from the new version, then [verify network isolation](../../../deploy/firewall/README.md). Sessions that used older network names, bridge isolation settings or agent MAC addresses need fresh networks on the new version.

When upgrading a standalone agent, keep its project name, `.env.agent`, certificates and all additional Compose files. Prepare the compatible release in a separate directory. For an archive installation, download and verify the new bundle as in step 1. Transfer the saved settings to the new directory. For a combined server and agent installation, use the [single-host upgrade guide](maintenance.md).

The example below assumes a standalone project called `rdf-agent`. Uncomment only the extra files this node uses. Keep all original `-f` options in their original order, including any custom settings for NVENC. Omitting an override may remove trust in your corporate CA or disable GPU access.

```bash
node=(docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml)
# node+=(-f compose.agent.tls.yaml)
# node+=(-f compose.agent.nvidia.yaml)
# node+=(-f compose.agent.dri.yaml)
(
  set -euo pipefail
  "${node[@]}" config --quiet
  "${node[@]}" build
  "${node[@]}" up -d --no-build
  "${node[@]}" ps -a
  "${node[@]}" logs --tail=100 agent agent-control
)
```

Confirm that the agent returns with its original ID, the expected slots and the correct graphics mode. Avoid global Docker cleanup or daemon restarts. Running `docker compose down -v` deletes agent keys, quarantine state and build history.

## Android recovery

Use compatible server, control and I/O agent versions. Before maintenance, check [connection and lease recovery](../validation/android-persistence.md) and [backups of stopped sessions](android-disk.md).
