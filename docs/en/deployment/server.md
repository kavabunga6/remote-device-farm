# Deploy the server

[Wiki home](../README.md) · [Connect an agent](agent.md)

The server stores accounts, settings and sessions. An agent starts devices on its node and carries the screen stream to the browser. You can run both on one Linux host or use separate machines.

When transferring a build, create a private temporary directory with `mktemp -d /tmp/rdf-deploy.XXXXXXXX` on the target machine. Extract sources and run one-time checks there. Clean up this directory on both success and failure. Stream an archive directly to commands that accept standard input. Keep live configuration, persistent data and backups in dedicated locations so deployment files do not accumulate in a user's home directory.

The main `compose.yaml` starts four services.

| Service | Responsibility |
| --- | --- |
| `web` | Serves the UI and forwards API and WebSocket requests |
| `server` | Checks permissions, assigns slots and communicates with agents |
| `postgres` | Stores accounts and configuration |
| `registry` | Stores Android builds served through `/v2/` on `web` |

Only a **node that runs emulators** needs KVM and Android images. A dedicated server can run without them.

## Quick start

For a fresh single-host setup, `node scripts/init-local.mjs` prepares passwords, an encryption key, a local registry and an agent. See [first installation](first-run.md) and [expanding to several nodes](registry.md). The following steps show how to configure HTTPS manually.

Install the [network policy](../../../deploy/firewall/README.md) on every emulator host before granting device access, including an agent on the server host. New management connections are blocked without the required allow rules. When upgrading, install the new policy before the agent. Arrange for old sessions to be saved and recreated as needed.

Use Linux, Git, OpenSSL, Docker Engine 28 or later and Docker Compose 2.30 or later with BuildKit and `additional_contexts`. Run these checks as a user with Docker access.

```bash
docker version
docker compose version
```

### When dependency downloads fail

The server build downloads npm packages. The image builder also downloads the Android SDK. Test access to `registry.npmjs.org` and `dl.google.com` from the host and Docker. If your network requires an HTTP proxy, supply it for the build only. Use an address the build container can reach. Its own `127.0.0.1` points back to the container.

Use this example after preparing the files in steps 1–3. If the build succeeds, replace `--build` with `--no-build` in step 4. For a combined installation with an agent, supply the same Compose files you used for the first start.

```bash
docker compose build \
  --build-arg HTTP_PROXY=http://proxy.example.com:3128 \
  --build-arg HTTPS_PROXY=http://proxy.example.com:3128
```

These commands leave the Docker daemon and host network rules unchanged. Keep proxy passwords out of Dockerfiles, Git and logs. A successful npm build does not verify the builder node's separate path to the Android SDK.

### 1. Download the project

```bash
git clone https://github.com/kavabunga6/remote-device-farm.git &&
cd remote-device-farm
```

### 2. Create the configuration

Use this example only for a **new installation**. Replace `192.0.2.10` with your server's IP address, or `127.0.0.1` for local use. If `.env` exists, edit it and preserve the current passwords and agent token.

```bash
FARM_HOST=192.0.2.10
(
  set -euo pipefail
  set -C
  umask 077
  [[ ! -e .env && ! -L .env ]]
  db_password=$(openssl rand -hex 24)
  secrets_key=$(openssl rand -base64 32)
  admin_password=$(openssl rand -hex 16)
  agent_token=$(openssl rand -hex 32)
  cat > .env <<EOF
POSTGRES_DB=devicefarm
POSTGRES_USER=devicefarm
POSTGRES_PASSWORD=$db_password
HTTP_PORT=127.0.0.1:8088
PUBLIC_URL=https://${FARM_HOST}:8443
COOKIE_SECURE=true
TRUST_PROXY=1
SECRETS_KEY=$secrets_key
RDF_BUILTIN_REGISTRY_ADDRESS=${FARM_HOST}:8443
RDF_AUTO_IMAGE_BUILDER=true

AUTH_MODE=local
LOCAL_ADMIN_USERNAME=admin
LOCAL_ADMIN_PASSWORD=$admin_password

BOOTSTRAP_AGENT_ID=agent-1
AGENT_TOKEN=$agent_token
EOF
)
```

The hexadecimal database password can go in the connection URL without additional encoding. The `.env` file holds secrets. Keep it out of Git. The HTTP port [only accepts connections on this host](https://docs.docker.com/engine/network/port-publishing/). Use HTTPS for network access.

### 3. Supply a certificate and expose HTTPS

The built-in `web` service needs a certificate and key. Without them nginx cannot start, even for an HTTP connection.

For an initial check, create a 30-day test certificate in the same terminal where you set `FARM_HOST`. The example stops if `certs` or `compose.override.yaml` already exists. If you have certificates, check their paths and merge just the required `web` settings into your own Compose file.

```bash
(
set -euo pipefail
set -C
umask 077
[[ -n "$FARM_HOST" && ! -e compose.override.yaml && ! -L compose.override.yaml ]]
mkdir certs
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 30 \
  -subj "/CN=${FARM_HOST}" \
  -addext "subjectAltName=IP:${FARM_HOST}" \
  -keyout certs/ip.key -out certs/ip.crt

cat > compose.override.yaml <<'YAML'
services:
  web:
    ports:
      - "8443:443"
    volumes:
      - ./certs/ip.crt:/etc/nginx/tls/ip.crt:ro
      - ./certs/ip.key:/etc/nginx/tls/ip.key:ro
YAML
)
```

Compose loads `compose.override.yaml` alongside the main file. Keep both in the installation directory. Git ignores `certs/`.

Browsers will warn about a self-signed certificate. For the initial check, use the request below with the certificate supplied explicitly. For normal use, install a certificate trusted by users and agents, such as a certificate issued by your organization's CA. Put the chain in `certs/ip.crt` and the key in `certs/ip.key`.

### 4. Start the containers

```bash
docker compose up -d --build --wait --wait-timeout 480 &&
docker compose ps
```

On first startup the server creates the database tables and administrator account. Compose [waits for the services](https://docs.docker.com/reference/cli/docker/compose/up/) for up to eight minutes. When it finishes, check that the API can reach PostgreSQL.

```bash
docker compose exec -T server node -e "fetch('http://127.0.0.1:8080/health').then(async r => { console.log(await r.text()); if (!r.ok) process.exit(1) }).catch(e => { console.error(e.message); process.exit(1) })"
```

Expect `{"ok":true}`. Then check the route through the web service.

```bash
curl --fail --cacert certs/ip.crt "https://${FARM_HOST}:8443/api/config"
```

### 5. Sign in and connect a node

Open `https://<server-IP>:8443`, for example [https://192.0.2.10:8443](https://192.0.2.10:8443). Sign in as `admin`. Retrieve the generated password in a private terminal.

```bash
sed -n 's/^LOCAL_ADMIN_PASSWORD=//p' .env
```

[Connect the first agent](agent.md). Give a separately installed agent an HTTPS URL with a certificate it trusts. The example binds HTTP to `127.0.0.1`, so a separate container cannot reach it through `host.docker.internal`. You can start a device once a suitable agent appears under **Nodes**.

Change the password in the account profile after sign-in. Editing `LOCAL_ADMIN_PASSWORD` in `.env` **does not reset an existing account's password**.

## Access from another computer

Serve the device screen over HTTPS with a trusted certificate. HTTP on `localhost` works for development. Plain HTTP at a node's IP address can leave browser video features unavailable.

After replacing certificate files, run `docker compose restart web` so nginx reloads them.

Set `PUBLIC_URL` to the exact address users open, including its scheme and any nonstandard port.

```dotenv
PUBLIC_URL=https://farm.example.com
COOKIE_SECURE=true
```

Recreate the service to apply changes to `.env`.

```bash
docker compose up -d server
```

### Use an existing HTTPS reverse proxy

Forward the whole site to the HTTP port published by `web`, normally `8088`. Preserve `/api/`, `/agent/` and `/v2/`. Forward WebSocket `Upgrade` and `Connection` headers over HTTP/1.1 and allow long connections without buffering.

For an external proxy forwarding to `web` and then to `server`, use the following settings.

```dotenv
PUBLIC_URL=https://farm.example.com
COOKIE_SECURE=true
TRUST_PROXY=2
```

If the proxy runs on this host, restrict the HTTP port to loopback.

```dotenv
HTTP_PORT=127.0.0.1:8088
```

In `compose.override.yaml`, remove the `8443:443` mapping under `web.ports` and keep the certificate mounts under `volumes`. Users will then connect through your HTTPS proxy. Recreate `web` after changing the port binding.

```bash
docker compose up -d web server
```

Point the agent at `wss://farm.example.com/agent/connect`. On a remote node, `localhost` would refer to the node itself.

### Allow a separate development frontend

If the API is remote and Vite runs on your computer, allow the second origin.

```dotenv
PUBLIC_URL=https://farm.example.com
FRONTEND_ORIGIN=http://localhost:5173
```

The server checks the origin on browser requests. See [local development](../development.md) for the Vite proxy.

## Connect with adb connect

You can use the browser console without publishing ADB ports. Set up this section if developers will use Android Studio or local `adb`.

In `.env`, specify the server address that developers can reach and a range of ports.

```dotenv
ADB_PUBLIC_HOST=192.0.2.10
ADB_PORT_START=15555
ADB_PORT_COUNT=8
```

Replace `192.0.2.10` with the server address on your trusted network or VPN.

Add `server` alongside `web` in the existing `compose.override.yaml`. Preserve the HTTPS port and certificate mounts from the quick start.

```yaml
services:
  server:
    ports:
      - "192.0.2.10:15555-15562:15555-15562"
```

Compose loads both files. Apply the change to the server.

```bash
docker compose up -d server
```

Publish the range on the **server**. Set `ADB_PUBLIC_HOST` to that server or a TCP proxy in front of it. The API and UI return the server address and assigned port. The eight ports in this example allow ADB access to sessions. Configure the number of device slots separately.

A user adds a public ADB key to their profile, selects it at launch and copies the command from the session header. For example, a connection might look like this.

```bash
adb connect 192.0.2.10:15555
```

The server verifies the key before forwarding ADB traffic over the existing agent connection. Revoking access closes that connection. With no configured range the API returns `adb_port_disabled` and never falls back to the device's direct address.

The client-to-server TCP connection carries unencrypted ADB traffic. Restrict it to a trusted network or VPN. Use the server's HTTPS address for remote agents so their connection uses WSS. Leave Android container port `5555` unpublished. Keep the agent default `AGENT_ALLOW_DIRECT_CONNECTIONS=0` to prevent direct WebRTC access.

## Main settings

See the [complete configuration template](../../../.env.example).

| Variable | Meaning |
| --- | --- |
| `PUBLIC_URL` | Browser-facing UI address, such as `https://farm.example.com` |
| `HTTP_PORT` | HTTP binding of `web`, default `8088` |
| `COOKIE_SECURE` | `true` for HTTPS, `false` for local HTTP |
| `TRUST_PROXY` | Number of proxies before the API. Use `1` with the built-in `web` or `2` with an additional proxy |
| `BOOTSTRAP_AGENT_ID` | Must match the first agent's `AGENT_ID` |
| `AGENT_TOKEN` | Shared bootstrap secret of at least 32 characters. Give every additional agent its own token |
| `SECRETS_KEY` | Encrypts stored secrets including profile environment values. Generate once with `openssl rand -base64 32` and store separately from database backups. If omitted, the farm generates a key in the database. Losing the key requires re-entering the protected values |
| `MAX_SESSIONS_PER_USER` | Defaults to `3` simultaneous sessions per user. Set `0` to remove the limit. Administrators are exempt |
| `IDLE_TIMEOUT_MINUTES` | Defaults to `0` for no idle timeout. Set `60` to release after an hour of inactivity |
| `MAX_SESSION_HOURS` | Maximum session length, disabled by default with `0` |
| `QUEUE_TTL_MINUTES` | Time in the queue, normally `30` minutes |
| `APP_STORE_MAX_FILE_MB` | Maximum APK size in the personal library, normally `200` MiB |
| `APP_STORE_MAX_MB_PER_USER` | Personal library quota, normally `1024` MiB |

### Choose a sign-in method

Select a single `AUTH_MODE`.

| Mode | Required settings |
| --- | --- |
| `local` | Set `LOCAL_ADMIN_USERNAME` and a `LOCAL_ADMIN_PASSWORD` of at least 12 characters. The administrator creates other accounts |
| `ldap` | Use `LDAP_URL` with `ldaps://`, `LDAP_BASE_DN`, `LDAP_BIND_DN` and `LDAP_BIND_PASSWORD`. Include `{{username}}` in `LDAP_USER_FILTER` |
| `oidc` | Set `PUBLIC_URL`, an HTTPS `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` |
| `none` | Anonymous access. Administrative operations need a separate `ADMIN_TOKEN` of at least 32 characters |

For OIDC, register `https://farm.example.com/api/oidc/callback` with your actual hostname. List LDAP DNs, OIDC subjects or usernames separated by commas in `ADMIN_SUBJECTS` to grant initial administrator roles. Other new accounts start as ordinary users. Later role changes in the UI survive subsequent sign-ins.

Use `local`, `ldap` or `oidc` for regular deployments. With `AUTH_MODE=none`, each browser gets a guest account without identity verification. Reserve this mode for tightly controlled environments. The `ADMIN_TOKEN` protects administrative operations and leaves guest session creation open.

## Backups and migration

Back up PostgreSQL, the app library volume `app_store` and the registry volume `registry_data` as one set. Store `.env`, certificates and `SECRETS_KEY` separately in a secrets manager. A restored farm needs the same key to read encrypted profile values. If you did not set `SECRETS_KEY`, the generated key lives in `app_secrets` and travels with the database.

### Consistent backup

During a maintenance window, run this from the installation directory.

```bash
bash scripts/backup-farm.sh /secure/backups
# For custom Compose layouts, pass the original options after the destination directory.
# bash scripts/backup-farm.sh /secure/backups --env-file /opt/device-farm/secrets/app.env -f /opt/device-farm/compose.yaml
```

The backup needs existing `server` and `registry` containers, a running PostgreSQL instance and the `docker`, `tar`, `gzip` and `sha256sum` commands on the host. Temporary helpers mount the original volumes read-only and keep the archive stream out of Docker logs. Each runs without a network and has limits of 1 CPU and 256 MiB.

The script stops `web`, `server` and `registry`, creates a PostgreSQL dump, archives both volumes and writes checksums. The panel is unavailable during the backup. Android containers on agents stay in place. Even on failure the script tries to restart the services that were running. If the command fails, check those services and repeat the backup. Never restore an incomplete set.

The server backup excludes `.env`, ADB keys, agent build logs and saved session disks on the nodes. Review the [complete backup list](maintenance.md#2-create-and-verify-a-backup) and keep copies in private storage.

### Rehearse a restore on an isolated host

1. Use an isolated Docker host. Check the target with `docker context show`. Keep production agents, notification endpoints and services out of reach. A second checkout on the original host can reuse the same [Compose project name](https://docs.docker.com/compose/how-tos/project-name/) and production volumes.
2. Use the original release and the database settings that match the backup. In a separate `.env` file, supply the original `SECRETS_KEY` if it was set. Use `https://127.0.0.1:18443` as `PUBLIC_URL`. Place a test certificate for `127.0.0.1` and its key under `certs`. Leave production DNS unchanged.
3. With the standard `compose.yaml`, save the following as `compose.restore.yaml` in the test installation directory. It binds HTTPS to the loopback interface. If your deployment uses custom volume names or external storage, prepare separate empty volumes and verify each mount in your configuration first.

```yaml
services:
  web:
    ports:
      - "127.0.0.1:18443:443"
    volumes:
      - ./certs/ip.crt:/etc/nginx/tls/ip.crt:ro
      - ./certs/ip.key:/etc/nginx/tls/ip.key:ro
```

Run the following block in Bash from the root of the test installation. Set `BACKUP` to the absolute path of a trusted backup set. The example verifies the checksums before contacting Docker. It uses a dedicated project name and stops before writing data if that project already has containers or volumes.

```bash
(
  set -euo pipefail
  BACKUP=/secure/backups/farm-YYYYMMDDTHHMMSSZ
  (cd "$BACKUP" && sha256sum --check --strict SHA256SUMS)
  project=rdf-rehearsal
  export HTTP_PORT=127.0.0.1:18088
  restore=(docker compose -p "$project" -f compose.yaml -f compose.restore.yaml)
  "${restore[@]}" config --quiet
  containers=$("${restore[@]}" ps -a -q)
  volumes=$(docker volume ls -q)
  if [[ -n "$containers" || "$volumes" == *"${project}_"* ]]; then
    echo "Choose a new project with no containers or volumes." >&2
    exit 1
  fi
  "${restore[@]}" build server registry web
  "${restore[@]}" up -d --wait --wait-timeout 120 postgres
  "${restore[@]}" exec -T postgres sh -ec \
    'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --exit-on-error' < "$BACKUP/postgres.dump"
  "${restore[@]}" run --rm --no-deps -T --entrypoint tar registry \
    -C /var/lib/registry -xzf - < "$BACKUP/registry-data.tar.gz"
  "${restore[@]}" run --rm --no-deps -T --entrypoint sh server \
    -ec 'tar -C "${APP_STORE_DIR:-/data/apps}" -xzf -' < "$BACKUP/app-store.tar.gz"
  "${restore[@]}" up -d --no-build --wait --wait-timeout 480 server registry web
  "${restore[@]}" ps -a
)
```

If a command fails, inspect the error and keep logs in a private location. After an interrupted import, start the next attempt with empty volumes. Never extract a backup over partially restored data.

Open `https://127.0.0.1:18443` on the test host. Check sign-in, settings and APK access. A request to `/v2/` without credentials should return `401`. To check a pinned digest and start a test session, connect a dedicated test node to an isolated registry. At this stage the registry needs an [address the node can reach](registry.md).

### Move an existing key out of the database

**Do not replace an existing key by simply setting a new `SECRETS_KEY`.** The server processes a database key and an environment string differently. Setting a random new string without migration makes profile variables and the external registry password unreadable.

> **Check the outbound proxy password before rotating keys.** The current tool migrates profile variables and the external registry password but skips the saved outbound proxy password. If you have one configured, verify that your secrets manager holds a copy. Postpone rotation if you cannot retrieve it. After migration, enter the proxy password again and test the catalog before starting builds.

1. Make sure the database has the current server migrations. Create a consistent backup and stop all `server` instances, including replicas.
2. Store a new random `SECRETS_KEY` of at least 32 characters in the protected `.env` file. If the previous key also came from the environment, pass it separately as `PREVIOUS_SECRETS_KEY` in a protected environment file for the one-off container. Omit that variable when migrating a database key.
3. Run the offline migration using the newly built server image.

```bash
(
set -euo pipefail
docker compose stop server
docker compose build server
docker compose run --rm --no-deps -e RDF_SERVER_STOPPED=1 server node dist/migrate-secrets-key.js
docker compose up -d server
)
```

The migration re-encrypts all profile variables and the registry password and removes the old database key in one transaction. It prints no secret values. If it fails, the transaction rolls back. Restore the previous configuration before restarting the server. After success, remove `PREVIOUS_SECRETS_KEY` from the temporary environment. Retain the old key in protected storage for older backups. Do not rerun the migration after the old key has been removed.

To transfer profiles without a database migration, use **Administration → Device profiles → Export**. The JSON contains `null` in place of secret variable values. **Import JSON** creates disabled profiles at the destination. Enter the values there or supply them in a protected import file.

## Updates and logs

[Back up the farm](maintenance.md), including a separate copy of `SECRETS_KEY`, before updating. Database migrations run automatically before the API becomes ready. If your chosen revision is the current tip of `main`, run the following in a clean checkout. On a shared host limit changes to the services listed.

```bash
git pull --ff-only origin main &&
docker compose up -d --build --wait --wait-timeout 480 server web registry &&
docker compose ps
```

The update recreates the server, registry and UI. Open clients reconnect. Repeat the internal `/health` check from the quick start. Upgrade the [agent separately](agent.md).

An administrator can open the application log in the UI to search, filter by severity, pause, copy or download the API server's text output. New lines arrive through SSE and the client catches up after brief disconnects. The buffer holds the latest 2,000 messages of up to 4,096 characters each and resets on server restart. Use Docker logs for older runs. Agent and Android logs have their own channels.

Read recent messages from the services.

```bash
docker compose logs --tail=100 server web postgres
```

Follow the API log while reproducing a problem.

```bash
docker compose logs --follow --tail=50 server
```

Press Ctrl+C to stop following the log. The container keeps running. After changing `.env`, use `docker compose up -d` to recreate affected containers. A simple restart retains their old environment.

PostgreSQL, the APK library and registry use named Docker volumes. Recreating containers preserves these volumes. **Running `docker compose down -v` deletes them.**

If the UI is unavailable, an agent is missing or sign-in fails, see [troubleshooting](../troubleshooting.md).

## Accounts and roles

The user list is sorted by name and shows logins and registration dates. Administrators can create accounts, reset or generate passwords and remove accounts. End active sessions first. Deleting an account revokes access and pending requests while preserving history. A later LDAP or OIDC login cannot bring back a deleted account.

Configure LDAP over LDAPS or Keycloak through OIDC using `.env`. Choose one `AUTH_MODE`. The `ADMIN_SUBJECTS` list sets initial roles. Use **Users** for later changes. See [roles and permissions](../guides/roles.md). Group synchronization is unavailable.

## Outbound proxy

With `server.settings` permission, open the outbound proxy section in **Server settings**. Enter an HTTP or HTTPS proxy reachable from the builder node. Supply the origin without a path or embedded credentials. Enter the username and password separately.

Under **NO_PROXY**, list domains or individual IPv4 and IPv6 addresses separated by commas, for example `localhost,127.0.0.1,::1,example.com`. A domain covers subdomains and the server strips a leading dot. A lone `*` bypasses the proxy everywhere. Ports, CIDR ranges, URLs and patterns such as `*.example.com` are rejected. BuildKit, APT, curl and the SDK adapter receive this list and omit proxy credentials from direct requests.

The server encrypts the password with `SECRETS_KEY` and excludes it from API responses and audit logs. Leaving the field blank keeps the saved password. Use the separate removal action and save the form to delete it. Retain the encryption key when moving the server.

The proxy covers Google's catalog, Android SDK access and downloads inside image builds. BuildKit receives the password through a temporary secret mount, keeping it out of build arguments and image layers. For `sdkmanager` a local adapter runs in the download container. Java receives a loopback address without credentials. TLS verification stays on for the HTTPS proxy and destination services.

For HTTPS proxies the build temporarily receives the CA bundle from `/etc/ssl/certs/ca-certificates.crt` on the node's control process. This supports early stages before the CA package is installed. Add your organization's proxy certificate to the trusted CAs on the node first. If the proxy inspects HTTPS traffic, the SDK tools' Java runtime must also trust the certificates used for destination requests.

Saved settings apply to subsequent operations without a service restart. Queued builds retain their original settings until completion. The job file excludes credentials. A new catalog request after a proxy change cancels the previous request and bypasses its cache.

The Docker daemon pulls the BuildKit image using [its own proxy configuration](https://docs.docker.com/engine/daemon/proxy/). The server setting leaves device networking, agent connections, app downloads by URL and registry traffic unchanged. A Docker administrator can inspect proxy credentials in the temporary worker's environment. Cleanup removes the worker.

For checks of the protocol, authorization and propagation of settings, see the [verification matrix](../verification.md).
