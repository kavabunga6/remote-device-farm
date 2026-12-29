# Build and publish the wiki

Read the [English edition](README.md) or the [Russian edition](../README.md) directly in the repository. On the built site, the language menu takes you to the same chapter in the other language. Search runs locally. The site includes examples, screenshots and a downloadable Image Kit.

## 1. Read the packaged site

1. Download **device-farm-wiki** from a successful CI run for your revision.
2. Extract the ZIP into an empty directory. You should see `index.html`, `assets/` and `downloads/` at the top level.
3. In the directory containing `index.html`, run a local server with Python 3.

```bash
python3 -m http.server 4174 --bind 127.0.0.1
```

Open [http://127.0.0.1:4174/en/](http://127.0.0.1:4174/en/). On Windows, use `py -3` in place of `python3`. Press Ctrl+C to stop the server. Opening files with `file://` can prevent scripts and search from loading.

## 2. Build from source

You need Node.js 24, npm and the full repository. The build collects selected examples and Image Kit source files from other directories. Run these commands from the repository root.

```bash
npm ci --prefix docs --ignore-scripts
npm run build --prefix docs
node scripts/check-wiki.mjs
npm run preview --prefix docs
```

The preview listens on [port 4174](http://127.0.0.1:4174/en/). To see edits as you write, run `npm run dev --prefix docs` and open [port 5174](http://127.0.0.1:5174/en/). The farm UI runs separately.

## 3. Publish to GitHub Pages

The [English](https://kavabunga6.github.io/remote-device-farm/en/) and [Russian](https://kavabunga6.github.io/remote-device-farm/) editions go live together. Both are public. For internal material, use a private site as described in the next section.

1. Open **Settings → Pages** and choose **GitHub Actions** under **Source**. In **Settings → Environments → github-pages**, allow deployments only from the `main` branch. The upstream repository already has these settings. [How GitHub Actions publishes a Pages site](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages).
2. Before merging, open **Actions → CI** and check both builds in the `wiki` job. The first is for local use. The second serves every page and file under `/remote-device-farm/`. Opening a pull request does not publish the site.
3. Once `main` changes, wait for the full check suite to pass. In the `publish-wiki` job, follow the link for the `github-pages` environment. Switch languages on the Image Kit page, run a search and download the archive.

If a check flags a token, a personal directory, a private address or an unexpected file, the previous site stays online. Fix the source, review your screenshots and submit the changes for review. Revoke any live credential committed to Git immediately. Stopping a wiki deployment does not hide the history of a public repository.

To roll back, restore the previous content in a new commit and run it through the same review process. Rerunning an old build cannot replace the site once `main` has moved on.

## 4. Host the site for your team

1. Prepare a dedicated HTTPS site for static files. If access is limited to employees, enforce that policy at the reverse proxy.
2. Copy the **contents** of `docs/.vitepress/dist/` or the unpacked ZIP to the site root. For hosting under a path such as `/manual/`, run `export RDF_WIKI_BASE=/manual/` in Bash before building, checking and previewing the site. Serve the resulting files at that path.
3. Serve `index.html` for directory requests and allow direct visits to `.html` pages. You do not need a connection to the farm API, administrator credentials or node environment variables.
4. Check both home pages, search for `snapshots`, switch languages on a nested page and download the OpenAPI specification and Image Kit. Keep the entire previous directory for rollback.

## 5. Add a chapter

- Place the Russian source in `docs/` and the English source under the same relative path in `docs/en/`. Give each page one top-level heading. Explain what readers need, which steps to take, what success looks like and how to recover from a failure.
- Add the path and both titles to the appropriate section in `docs/.vitepress/sidebar.mjs`. Link from the [wiki home page](README.md) when useful. Link to other chapters using relative paths to their `.md` files.
- For examples outside the docs tree, list **each public file** in `docs/.vitepress/downloads.mjs`. Never include a working directory, deployment configuration or credentials. Other source links open on GitHub.
- The stylesheet lives in `docs/.vitepress/theme/style.css`. Check both themes, small screens, keyboard navigation and the readability of code samples.
- Build again and run `node scripts/check-wiki.mjs`. The checker compares the menus to the Markdown files, finds missing pages, anchors or downloads, checks the package and flags signs of private data in the built site. Review the text and screenshots yourself before publishing.

The VitePress version is pinned in `docs/package-lock.json`. When updating dependencies, check compatibility with the Vite override and run `npm audit --prefix docs --audit-level=moderate` against an approved registry.
