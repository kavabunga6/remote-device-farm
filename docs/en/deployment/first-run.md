# Install your first farm on Linux

This walkthrough sets up the web UI, PostgreSQL, the built-in registry and one Android agent with a single slot on a new Linux host. Once they are connected, you can [build your first Android image](../guides/build-android.md).

For an existing farm, see [upgrades](maintenance.md) or [adding a node](agent.md). If other people will connect over the network, plan for [HTTPS](server.md) and a [registry address that all nodes can reach](registry.md).

## 1. Check the host

Start with Linux, KVM, Docker Engine 28 or later, Compose 2.30 or later with BuildKit, Git, OpenSSL and Node.js 24. Run the commands in Bash with Docker access. A dedicated machine is easiest for a first install. If you use a VM, make sure the hypervisor exposes virtualization extensions to the guest.

```bash
uname -m
test -c /dev/kvm && ls -l /dev/kvm
docker version
docker compose version
docker buildx version
node --version
openssl version
git --version
free -h
df -h "$(docker info --format '{{.DockerRootDir}}')"
```

- Look for the `/dev/kvm` character device and the server section of the Docker output. If KVM is missing, check virtualization in UEFI, the KVM modules and your hypervisor settings.
- For a catalog build, we recommend 35 GiB of free Docker storage and 12 GiB of available memory. For new phone and tablet profiles, budget 4 CPUs and 6 GiB per slot in addition to the needs of other services. See [agent checks](agent.md) and [capacity testing](../validation/android-capacity.md).
- NVIDIA hardware is optional. First verify KVM and ADB with software graphics. Then [set up the GPU](agent.md) if you have one.

## 2. Get the code and create a configuration

```bash
git clone https://github.com/kavabunga6/remote-device-farm.git &&
  cd remote-device-farm &&
  git rev-parse HEAD &&
  umask 077 &&
  node scripts/init-local.mjs
```

Record the revision. The setup script creates `.env`, `.env.agent`, a certificate and key in `certs/`, and `compose.override.yaml`. If these files already exist, the script stops. Find the existing installation before you proceed.

Keep `SECRETS_KEY` in a secrets manager separate from the database backup. Protect the other configuration files and keys too. You will need `LOCAL_ADMIN_PASSWORD` from `.env` to sign in for the first time. Keep these files and their values out of CI logs.

## 3. Isolate emulators from the host and the internal network

On a permanent node, [install the network policy with systemd](../../../deploy/firewall/README.md) before handing out devices. For a one-time check on a dedicated host, apply the same rules from the project root.

```bash
sudo modprobe br_netfilter &&
  sudo sysctl -w net.bridge.bridge-nf-call-iptables=1 &&
  sudo sh deploy/firewall/rdf-egress-firewall.sh apply &&
  sudo sh deploy/firewall/rdf-egress-firewall.sh status
```

Check the egress and management network rules. If verification fails, resolve it before continuing. Check the policy again after a host or Docker restart. To reach a specific internal test service, follow the firewall guide to grant only that access.

## 4. Start the containers

Stay in the installation directory and use the same shell for this step. The Bash array `farm` holds the Compose file arguments. Define it again if you open another shell.

```bash
farm=(docker compose -f compose.yaml -f compose.agent.yaml -f compose.override.yaml)
(
  set -euo pipefail
  "${farm[@]}" config --quiet
  "${farm[@]}" up -d --build --wait --wait-timeout 480
  "${farm[@]}" ps -a
  "${farm[@]}" exec -T server node -e "fetch('http://127.0.0.1:8080/health').then(async r => {console.log(r.status); if (!r.ok) process.exit(1)})"
)
```

Wait for `/health` to succeed. The `postgres`, `registry`, `server`, `web`, `agent-control` and `agent` services should be running. The one-time `agent-keys` job should exit with code 0. If something fails, check the latest logs locally.

```bash
"${farm[@]}" logs --tail 80 server web agent-control agent
```

If the build cannot reach npm, see [dependency downloads](server.md#when-dependency-downloads-fail). Remove internal addresses, personal information and secrets before sharing any logs.

## 5. Sign in and check the connections

1. Open the [local UI](http://localhost:8088) on the Linux host. For a headless host, run `ssh -N -L 8088:127.0.0.1:8088 user@node` on your workstation with the correct username and host. Keep the tunnel open and visit the same URL on your workstation.
2. Sign in as `admin` using the password from step 2. For routine testing, [create a separate account with the necessary permissions](../guides/roles.md).
3. Open **Nodes** and find the agent. Check that the node is enabled, KVM is available and the free slot has enough resources for your profile.
4. Under **Images**, check the built-in registry. Only Docker on this host can use `localhost:5000` to reach it. Other machines need a [reachable address with TLS](registry.md).

## 6. Verify a complete session

1. [Build one Android image](../guides/build-android.md) and wait for its profile to appear.
2. [Start a test session](../guides/first-test.md), open Android settings, take a screenshot and end the session with deletion of the test data.
3. Check that the slot is free again and the old ADB access has been revoked. Before onboarding a team, run the [acceptance test](../validation/android-pilot.md).

[Troubleshooting](../troubleshooting.md) · [Backups](maintenance.md) · [Shutdown and removal](removal.md)
