# Local development

[Back to the wiki](README.md)

## Edit the interface against a running farm

Use Node.js 24 and npm to run the frontend. You only need access to an existing test farm. You can leave the database and agent on that farm.

**Choose the farm carefully.** If you start or stop a session, upload an APK or edit a setting, the change takes effect on the server you select. To work with sample data, [start the demo instead](#work-on-the-layout-with-sample-data).

Replace the example URL with the address of the test farm and run the following commands from the repository root.

```sh
cd frontend
npm ci
npm run dev:live -- https://farm.example.com
```

Open **http://localhost:5173** and sign in with a local or LDAP account on that farm. Save a frontend file to see Vite update the page. You can keep the Docker containers running while you edit.

If your test farm uses a self-signed certificate, you can start the local proxy with the following option.

```sh
npm run dev:live -- https://farm.example.com:8443 --insecure
```

The `--insecure` flag disables certificate verification in the development proxy. Use a trusted certificate for regular connections.

OIDC needs a separate setup. The identity provider redirects the browser to the farm's `PUBLIC_URL`, while the development UI sets a cookie on `localhost`. To debug single sign-on, use a separate backend with a local `PUBLIC_URL` and register the matching callback with the provider.

### Choose another port

If the default port is busy, stop the previous development server with `Ctrl+C` or choose another port. Run this command in Bash to use port 5175.

```sh
DEV_PORT=5175 npm run dev:live -- https://farm.example.com
```

In PowerShell, set the variable before starting the server.

```powershell
$env:DEV_PORT = '5175'
npm run dev:live -- https://farm.example.com
```

## Work on the layout with sample data

Start the demo from the repository root when you want to check a layout without changing the state of a farm.

```sh
cd frontend
npm ci
npm run dev:mock
```

The demo supplies sample devices and simulates command responses. Use the actual image catalog when deploying a farm. To check how the server handles requests, run the [API and interface checks](#api-and-interface-checks).

## Keep the save action visible on long forms

Forms with an explicit save action use `FormSaveActions` from `frontend/src/FormSaveActions.tsx`. Pass the form ID, whether a value has changed and whether a request is in progress. When the main button scrolls out of view, a bar appears at the bottom of the workspace. It disappears when the user saves, restores the original values or leaves the form. Both buttons submit the same form and run the same validation.

Settings that save automatically and dialogs with a fixed footer have their own controls.

## Run the backend locally

The easiest way to run a backend is to follow the [Docker Compose instructions](deployment/server.md). You can keep using Vite and point it at the local web service.

```sh
cd frontend
npm run dev:live -- http://localhost:8088
```

To debug the Node.js server directly, prepare a PostgreSQL instance and review the variables in [`.env.example`](../../.env.example). Install the dependencies from the repository root.

```sh
cd server
npm ci
```

Set `DATABASE_URL` and the remaining variables in your terminal or IDE. Compose reads `.env` automatically. The development command expects the values in its environment. Start the server from the `server` directory.

```sh
npm run dev
```

The server runs migrations on startup and listens on port `8080` unless you set `PORT`. The base Compose configuration keeps PostgreSQL on its internal network. A Node.js process on the host needs a separate database or an explicit port mapping bound to the loopback interface.

## Check your changes

Install dependencies for each component you changed with `npm --prefix <directory> ci`. From the repository root, run the checks that cover those components.

```sh
# Check frontend types, build the interface and run unit tests.
npm --prefix frontend run build
npm --prefix frontend test

# Check public text, links and screenshots.
node scripts/check-public-content.mjs
node scripts/check-repository-privacy.mjs

# Build and test the server.
npm --prefix server run build
npm --prefix server test

# Run the agent tests.
npm --prefix agent test
```

Agent scenarios that depend on Docker and KVM need a Linux node. Schedule a live device test separately if a change affects startup or access to hardware.

## Find the implementation

| Directory | What you will find there |
| --- | --- |
| `frontend/src` | Pages, components, the API client and video playback |
| `frontend/dev` | The development proxy and demo API |
| `server/src/routes` | HTTP endpoints |
| `server/migrations` | PostgreSQL schema changes |
| `agent/src` | Device control, Docker commands and the connection to the server |
| `docs` | User and operations guides |

Keep local configuration in the ignored `.env` and `.env.agent` files. Leave passwords, tokens, certificates and private addresses out of examples you commit.

## API and interface checks

Run the following commands from the repository root.

```sh
npm --prefix server ci
npm --prefix frontend ci
npm --prefix server run test:contracts
npm --prefix frontend exec -- playwright install chromium
npm --prefix frontend run e2e:api
```

The `test:contracts` suite compares routes and permissions with OpenAPI and checks which HTTP methods and paths the UI calls. It then validates real responses against OpenAPI and the UI's data types. The tests cover cookie and token authentication, access denials, isolation between owners, queueing, startup and background cleanup.

The `e2e:api` suite runs Vite and the server with the real routes, authentication and migrations. It creates a temporary PGlite database and APK directory and removes both at shutdown. A simulated agent answers RPC calls, so the suite runs without Docker, Android or external services. Browser tests cover sign-in, sign-out, session creation, the Android proxy, role assignment and access denials in the UI and with a bearer token. They also compare JSON requests and responses with the API specification and client types.

Both processes listen on `127.0.0.1`. The UI uses port `5192` by default. If another process already owns it, set `API_UI_PORT` to a free port. The suite always starts its own server. Use `npm --prefix frontend run e2e` to test against the demo API.

In GitHub Actions, the `browser-ui` jobs split the desktop suite by file. Each job runs its own server and a single Playwright worker because the tests modify data in the demo API. To reproduce the third of seven shards locally, check out the same revision, set the environment variable `PLAYWRIGHT_CHANNEL=chrome` and run `npm --prefix frontend run e2e -- --shard=3/7`. The `verify (frontend)` job runs `e2e:api` once.

The capture tests require Chrome and the `ffmpeg` and `ffprobe` commands on `PATH`. They check pixels in the downloaded PNG and WebM files. Set `CAPTURE_CPU_THROTTLE=4` to simulate a fourfold CPU slowdown during recording.

See [verification coverage](verification.md) for the separate checks that require a real agent, a live device, PostgreSQL under load or an external OIDC or LDAP provider.

## Node.js versions in CI

CI uses Node.js 22 LTS for the server and frontend API tests. Their temporary PGlite database releases WebAssembly resources at shutdown, which can trigger a [garbage collection issue in Node.js 24](https://github.com/nodejs/node/issues/66366). The agent, integration packages and media checks use Node.js 24. PGlite is a development dependency. CI builds and tests the production containers with the runtimes specified in their Dockerfiles.
