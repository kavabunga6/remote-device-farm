# Troubleshooting

[← Contents](README.md)

Start with two quick checks. The first verifies that the server can answer requests and reach its database. The second helps you check the agent connection. If both succeed, find your symptom in the [table below](#common-symptoms).

## Check the server

From the installation directory, inspect the containers and recent log entries.

```sh
docker compose ps
docker compose logs --tail=100 server web postgres
```

This command calls the API from inside the server container and checks connectivity to PostgreSQL.

```sh
docker compose exec -T server node -e 'fetch("http://127.0.0.1:8080/health").then(async r => { console.log(r.status, await r.text()); process.exitCode = r.ok ? 0 : 1; }).catch(e => { console.error(e.message); process.exitCode = 1; })'
```

Expect `200 {"ok":true}`. The default nginx configuration keeps `/health` internal, so opening the same path in a browser is a different test.

## Check the agent

On the node, open the repository directory and inspect both agent processes. Replace `rdf-agent` with your existing Compose project name if it differs.

```sh
docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml ps
docker compose --env-file .env.agent -p rdf-agent -f compose.agent.yaml logs --tail=100 agent agent-control
```

If you installed from a downloaded archive, use the Compose filename given in the [agent installation guide](deployment/agent.md).

## Common symptoms

| Symptom | What to check |
| --- | --- |
| The web interface opens but sign-in fails | The first local login and password come from `.env`. After changing a password, use the new one. For LDAP or OIDC, check the `server` log. |
| A node is missing or offline | Check that the agent can reach `AGENT_BROKER_URL`, including `/agent/connect`. Verify `AGENT_ID` and the token issued for that ID. The proxy must support WebSocket upgrades. |
| A node is visible but the list of issued agent tokens is empty | The first agent can use a bootstrap token from `.env`. Check its configuration label, refresh the page and inspect the server log before issuing any new token. |
| The node is disabled | An administrator has paused new launches. Enable it in node settings. Running devices will keep their state. |
| A node has free slots but the device cannot start | Compare the profile with the per-slot CPU and memory limits, KVM availability, image architecture and GPU requirements. A free slot can still be incompatible. |
| JSON import reports a profile error | Follow the field path, for example `$.profiles[0].container.env.PATH`. Check for unknown fields, reserved variables, unsupported Docker options or `-partition-size` and `-sdcard` in extra arguments. A single error prevents the whole import. |
| A profile from a manifest is missing from the launch list | Imports create disabled profiles. Verify the image and enable the profile under **Device profiles**. |
| GPU mode is unavailable | For NVIDIA, check Container Toolkit on the node. For DRI, set an existing render device such as `AGENT_DRI_DEVICE=/dev/dri/renderD128` and check the node's `driGpuAvailable` report. |
| A third-party image exits immediately | Open the [session log](guides/session-diagnostics.md). An image may already supply `-gpu`, `-memory` and `-cores`, and duplicate flags can break startup. Check `launch.emulatorParamsEnv` and `farmFlags` against the vendor's instructions. Keep internal ADB, gRPC and console ports private during the test. |
| Environment values appear missing or cannot be decrypted | Values depend on `SECRETS_KEY` or a key in `app_secrets`. After moving the database, restore the same key or enter affected values again. |
| An image is missing or not permitted | Check the Docker reference, registry tag and `AGENT_ALLOWED_IMAGE_PREFIXES` on the node. For a private registry, pre-pull the image on the node when required. Provide a Docker reference rather than a link to a ZIP file. See [choosing an image](guides/images.md). |
| Storage or SD card size is rejected | Check `diskMaxGb` and `sdcardMaxGb`. Each defaults to the profile's initial size. With no SD default or maximum, the card must stay disabled. |
| A download appears slow | The first launch pulls Docker layers to the node. Check registry access, free disk space and the `agent-control` log. Subsequent launches reuse cached layers. |
| The image is present but Android will not boot | Check `/dev/kvm`, image architecture, memory and the agent log. A VM may lack nested virtualization. |
| A device exits with code 137 | The process was killed, possibly due to memory pressure. Check `OOMKilled` and the agent log before raising profile and slot limits. |
| The screen works but sound is missing | Enable audio in the session and allow browser playback. Android and image support vary. Read the status beside the stream controls. |
| Video fails over plain HTTP at a remote IP | WebCodecs needs HTTPS or localhost. Open the farm over HTTPS or use a [local interface with a proxy](development.md). Screenshot fallback handles a scrcpy failure on the device. It cannot provide a missing browser decoder. |
| The browser console works but `adb connect` fails | External ADB needs published TCP ports on the server, network access to them and the key selected for the session. See [server configuration](deployment/server.md). |
| Changes to `.env` have no effect | `restart` keeps the container's existing environment. Run the corresponding `docker compose … up -d` command with the original project and Compose files. |
| Release appears stuck | The server needs the agent to confirm cleanup. Restore connectivity and inspect the agent logs. Keep the slot reserved until cleanup is confirmed. |

## Collect evidence

Record the failure time, preceding action, node and session IDs, profile name, image digest, CPU and memory limits and graphics mode. Include the error, several preceding log lines and the revision from `git rev-parse --short HEAD`.

Remove tokens, passwords, private keys and secret URL parameters before sharing anything. A full database dump is unnecessary for ordinary diagnosis.

## Disk space and Docker cache

Check free space and Docker usage on the node.

```sh
df -h
docker system df
```

Images stay cached to speed up future launches. Releasing a temporary session removes its data. A saved session keeps its disk and snapshots on the node. Before deleting anything, check [disk usage](guides/virtual-phones.md#disk-usage) and [image protection](guides/image-management.md#node-caches). A global Docker volume cleanup can destroy data belonging to other services.
