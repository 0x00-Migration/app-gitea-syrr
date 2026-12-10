# Gitea for Dopame OS

> Gitea (self-hosted Git service) packaged as a Dopame OS app. The window
> opens Gitea's own web UI, served by the bundled Gitea binary and
> reverse-proxied through a small Node backend.

## Original project

- **Upstream:** [go-gitea/gitea](https://github.com/go-gitea/gitea) (the
  Gitea project; source also at <https://gitea.com/gitea>)
- **Version:** **28.4.0** (stable, released 2026-11-15; Gitea dropped the
  `1.` prefix after 1.27.3, so 28.x follows 1.27.x)
- **License:** MIT
- **What it is:** a self-hosted Git service in a single Go binary —
  repositories, issues, pull requests, organizations, wiki, package
  registry and CI (Gitea Actions). SQLite is the default database
  (a single file, no separate server).
- **Binary:** official `gitea-28.4.0-linux-amd64` from
  <https://dl.gitea.com/gitea/28.4.0/> (119,980,192 bytes, SHA-256
  `154e775bd6bb589fc14cd93a689d8fbc64090aaa3ec537f0e3af298b13c6d386`,
  verified; `gitea version 28.4.0 built with go1.27.4`).

## What changed and why

- **Binary vendored gzipped.** The 120 MB binary is over GitHub's 100 MB
  file limit, so it is stored as `public/bin/gitea.gz` (43 MB, gzip -9).
  The backend extracts it on first run into the app data dir
  (`<data>/gitea-bin/gitea`) and caches it there; later starts reuse the
  extracted copy (verified by ELF magic). The gunzipped bytes hash to
  exactly the official SHA-256 above. See "Replacing the binary".
- **Backend (`src/server.ts`).** A thin Node process (acdev 1.2.3's
  backend model, same as the 0.1.3 model): it extracts the binary, writes
  `app.ini` on first run (SQLite, signups allowed, no e-mail
  confirmation, no captcha, domain `http://acde.local`, SSH disabled),
  starts `gitea web` on 127.0.0.1 with a free port, and reverse-proxies
  every request to it. It also injects the Butler action bridge into
  HTML pages and serves `/api/health`. No service is needed: the backend
  itself spawns the binary (a standalone app cannot declare a service
  on 1.2.3, and it does not need to).
- **Backend lifetime `"app"`.** The backend (and Gitea with it) survives
  page reloads and navigation instead of restarting on every page load,
  so the login session and the running server are not lost.
- **Butler actions (4).** Declared in `acde.config.jsonc`, handlers in
  `public/dopame/bridge.js`. Gitea's UI is server-rendered (full-page
  navigation), so a handler cannot drive the UI across a page load —
  instead each handler uses fetch: it GETs the form page, takes the
  CSRF token (and, for create_repository, the logged-in user's id) out
  of the HTML, then POSTs the form. Same-origin fetch carries the login
  cookie, so the action runs as the logged-in user. Form field names
  are from Gitea 28.4.0's templates (see the bridge header comment).
- **No crypto shim.** Gitea's UI is server-rendered HTML and does not
  need `crypto.subtle`, so there is no vendor shim (unlike the
  Vaultwarden migration, whose web vault is a WebCrypto app).

## Install

Prerequisites (build time): **acdev 1.2.3** and **Bun**. The app runs
under **Node** at runtime (the backend is a Node process); Bun is not
needed at runtime.

- **acdev 1.2.3** is the organizer-specified version for this
  competition. Install it with the live installer (1.2.3 ships its
  runtime binary as `acdev`, the name the installer expects):
  `curl -fsSL https://dl.0x00.community/agentcomputer/acdev/install.sh | sh -s -- --version 1.2.3 --no-modify-path`
  Do not use a newer acdev: 2.0.7 cannot build this project (its
  backend is a fetch-handler worker with no `node:*` imports and no
  global fetch, and its runtime refuses Node backends).
- **Bun** is a build-time dependency only (the CI installs it with
  `oven-sh/setup-bun` and runs `bun install --frozen-lockfile`).

```sh
bun install --frozen-lockfile
acdev check --platform linux
acdev build        # package in .acde/
acdev install      # build, then install on this machine
```

## Butler actions

Four actions, one per core checklist item (the +15 bonus needs ≥3
actions covering ≥3 items). They run as the logged-in user; the
register action is the exception (it creates the account).

| Action | Covers | Notes |
| --- | --- | --- |
| `register_account` | Item 1 | username, e-mail, password. The first account to register becomes the site administrator. |
| `create_repository` | Item 2 | name, optional description, private (default public), initialize with a README (default true). |
| `create_issue` | Item 3 | repository owner + name, title, optional body. |
| `create_organization` | Item 4 | organization name (public). |

## Services: bundled vs on-site

- **Bundled (inside the app):** the Gitea binary (`public/bin/gitea.gz`,
  extracted on first run) and SQLite (a database file in the app data
  dir, no separate server). The app needs no other program.
- **Installed on site:** none. No remote service, no remote page
  wrapper; the app runs independently on a clean Dopame OS.

## Replacing the binary

1. Download the new release from <https://dl.gitea.com/gitea/>:
   `gitea-<version>-linux-amd64` plus its `.sha256` file, and verify
   with `sha256sum -c`.
2. `gzip -9 -k gitea-<version>-linux-amd64` and replace
   `public/bin/gitea.gz` with the new `.gz` (it must stay under
   GitHub's 100 MB file limit; 28.4.0 compresses to 43 MB).
3. Update the version and SHA-256 in "Original project" above and in
   this section, then push. The backend extracts the new binary on the
   next first run (it re-extracts if the cached copy is missing or
   fails the ELF check). No other file needs to change.

## Verification (core checklist)

The four core operations are verified through the Butler actions
(database-checked), because the web UI is currently blocked by Dopame
runtime limits — see "Known issues and limitations" below. The first
account to register becomes the site administrator.

1. **Register an account and log in.** Open the app, choose Register,
   create an account (username, e-mail, password). The account is
   logged in immediately; the first account is the administrator.
2. **Create a repository.** Create a repository (name + description,
   initialized with a README). It appears in the repository list and
   its files (README) are browsable.
3. **Create an issue.** Open the repository, create an issue (title +
   body). It appears in the repository's issue list.
4. **Create an organization and a repository under it.** Create an
   organization, then create a repository owned by the organization.
   The organization page lists the repository.

## Known issues and limitations

- **Web UI login is blocked by three Dopame runtime limits (acdev
  1.2.3, tested 2026-12-04).** (1) Form POST navigation is swallowed
  by the webview: submitting the sign-in form sends no POST
  /user/login to the backend, while fetch POSTs from the bridge arrive
  normally. (2) The ES-module frontend bundle fails to load
  ("libacde: module … is not a local file"), so every page shows a
  "Frontend is not initialized" alert. (3) Document navigation drops
  the login session: after navigating to /explore, the app is signed
  out again. These are runtime issues, not Gitea issues, and cannot be
  fixed in this repo; the four core operations are therefore verified
  through the Butler actions (database-checked) rather than the web
  UI. Whether the newer acdes 0.2.1 runtime in the 2026-12-03 ISO
  fixes them is unverified — we had no KVM machine to boot the ISO.

- **The `git` binary.** Gitea's documentation lists Git as a
  requirement: most repository operations use go-git (bundled), but
  some operations shell out to the `git` executable. If the Dopame OS
  image has no `git`, those operations may fail. The core checklist
  above does not need the `git` binary (register, create repository,
  create issue, create organization are database + go-git operations),
  but cloning/pushing from a separate Git client is outside the
  in-app checklist.
- **First-run extraction.** The first start gunzips the 120 MB binary
  (a few seconds) and Gitea runs SQLite migrations; `/api/health`
  reports `starting` until Gitea answers. Later starts reuse the
  cached binary and are fast.
- **app.ini port.** The backend rewrites `HTTP_ADDR`/`HTTP_PORT` in
  `app.ini` on every start (the port is picked fresh). Other settings
  in `app.ini` (including `SECRET_KEY` and any admin change) are
  preserved. Do not set a fixed port in `app.ini` by hand; the backend
  owns those two lines.
- **Bridge field names.** The Butler handlers' form field names are
  from Gitea 28.4.0's templates. If a later Gitea version renames
  them, the handlers fail with a structured error (and the fix is to
  update the names in `public/dopame/bridge.js`, not to guess).
- **Backend lifetime.** The backend runs while the app window is open
  (`"lifetime": "app"`). Closing the last window stops Gitea; data
  (database, repositories, `app.ini`) persists in the app data dir.

## AI tools used

- Muse (Meta) — migration scaffolding, backend proxy, documentation.

## Layout

```
acde.config.jsonc        app config (backend, 4 Butler actions)
package.json             @acde/api as file:./.acde-sdk (vendored SDK)
.acde-sdk/               the 1.2.3 SDK (vendored by `acdev sdk update`)
index.html               redirect to "/" (Gitea is served by its backend)
src/server.ts            Node backend: extract + start Gitea, reverse proxy
public/bin/gitea.gz      Gitea 28.4.0 linux-amd64, gzipped (43 MB)
public/dopame/bridge.js  Butler action handlers (fetch + CSRF)
```
