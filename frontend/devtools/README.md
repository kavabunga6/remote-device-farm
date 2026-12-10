# Isolated DevTools assets

The compiled Chrome DevTools frontend is pinned to the revision in `assets.lock.json`.
Builds fetch only that official revision and verify every file's size and SHA256.
The lock also covers the local bootstrap and the upstream redistribution licenses.
No package lifecycle scripts or upstream JavaScript run during packaging.

Prepare a new output directory with Node.js 22 or later:

```sh
node frontend/devtools/prepare.mjs --out .tmp-devtools/dist
```

The directory can be served at `/devtools/` on the isolated HTTPS origin. It contains
compiled assets, licenses, and an `asset-manifest.json` completion marker. Existing
output directories are rejected; an interrupted build is never considered complete.

`open.html` accepts only an encoded relative lease relay path and its single-use
ticket in the fragment. The bootstrap replaces the history entry before loading the
upstream inspector. It never navigates to a caller-supplied host. The server and
reverse proxy must enforce the isolated origin, strip ambient credentials, suppress
ticket query logs, and retain the lease authorization and revocation checks.
The upstream `screencast-enabled` preference is set to false before startup, so the
inspector initially shows its developer panels without duplicating the farm screen.

The CSP permits self-hosted scripts, workers and WebAssembly, inline styles required
by the upstream UI, and self-hosted/data/blob images. It denies external connections,
frames, forms and plugin content. Upstream features that require external services
are consequently unavailable. Packaging and local tests do not establish live
debugging compatibility or tenant isolation.

Lock refresh is an explicit maintainer operation. It uses the existing frontend
TypeScript development dependency for static module analysis, plus the exact npm
source archive named and SHA512-pinned in `prepare.mjs` for dynamic image/locales
inventory and licenses. Source images absent from the compiled release are recorded
separately; required graph dependencies cannot be skipped.

```sh
node frontend/devtools/prepare.mjs --update-lock --npm-tar /path/to/frontend.tgz --cache .tmp-devtools/compiled-cache
node --test frontend/devtools/prepare.test.mjs
```
