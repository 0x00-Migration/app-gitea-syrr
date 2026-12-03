// Thin JS backend for the Gitea app on Dopame OS.
//
// Gitea is a self-hosted Git service (a single Go binary) and its web UI
// is served by the binary itself. This backend only:
//   1. extracts the bundled `gitea` binary (shipped gzipped in
//      public/bin/gitea.gz because the 120 MB binary is over GitHub's
//      100 MB file limit) into the app data dir on first run, writes
//      app.ini (SQLite, signups allowed, domain http://acde.local) and
//      starts the binary on 127.0.0.1 with a free port, and
//   2. listens on the port Dopame gives it (acdev's preload turns the
//      listen() into an AF_UNIX socket) and reverse-proxies every request
//      to Gitea, injecting the Butler action bridge into HTML pages.
//   3. serves the Butler action bridge (/__bridge.js) and /api/health
//      directly.
//
// Gitea needs no crypto.subtle shim (its UI is server-rendered HTML, not
// a WebCrypto app), so there is no vendor shim here.
//
// Environment given to the backend by the runtime: ACDE_APP_ID,
// ACDE_APP_DATA (also the working directory), ACDE_APP_SOCKETS, PORT.
// The backend's working directory is the app's data directory, so the
// SQLite database, repositories and app.ini all live there.
//
// The backend config sets lifetime "app", so this backend (and Gitea)
// survives page reloads and navigation instead of restarting on every
// page load.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { openSync, readSync, closeSync, readFileSync, existsSync, mkdirSync, writeFileSync, chmodSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'

// --- package layout -------------------------------------------------------
// The built package has backend/ next to web/ (web holds the files copied
// from public/: bin/gitea.gz and dopame/bridge.js). The backend entry sits
// at backend/server.js on acdev 0.1.3 but at backend/src/server.js on
// acdev 1.2.3, so the web directory is found by walking up from the
// backend's own directory until a web/ directory exists, instead of
// assuming a fixed depth. Both layouts keep working.
const BACKEND_DIR = dirname(fileURLToPath(new URL(import.meta.url)))
function findPackageWebDir(start: string): string {
  let dir = start
  for (;;) {
    const candidate = join(dir, 'web')
    try {
      if (statSync(candidate).isDirectory()) return candidate
    } catch {
      // no web/ here; keep walking up
    }
    const parent = dirname(dir)
    if (parent === dir) break // reached the filesystem root
    dir = parent
  }
  // No web/ found anywhere above: fall back to the old one-level-up path
  // so a broken package fails the same way it did before (loudly, downstream).
  return join(start, '..', 'web')
}
const PACKAGE_WEB_DIR = findPackageWebDir(BACKEND_DIR)
const BINARY_GZ_PATH = join(PACKAGE_WEB_DIR, 'bin', 'gitea.gz')

// The Butler action bridge (public/dopame/bridge.js), loaded at startup;
// a missing file is logged and /__bridge.js answers 404 instead of
// crashing the backend.
function loadPackageFile(relPath: string): string | null {
  try {
    return readFileSync(join(PACKAGE_WEB_DIR, relPath), 'utf8')
  } catch {
    console.error(`[gitea] package file missing: ${relPath}`)
    return null
  }
}
const BRIDGE_JS = loadPackageFile('dopame/bridge.js')

const PORT = Number(process.env.PORT || 3000)

let giteaPort: number | null = null
let giteaReady = false
let giteaChild: ChildProcess | null = null
// Set once startGitea() runs: whether a usable binary exists, and the
// promise for its startup, so the first page load can wait briefly for
// Gitea instead of serving the status page while it is still starting
// (first run includes SQLite migrations, ~2-5 s).
let giteaBinaryOk = false
let giteaStarting: Promise<void> | null = null

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function isRealBinary(path: string): boolean {
  let fd = -1
  try {
    fd = openSync(path, 'r')
    const head = Buffer.alloc(4)
    if (readSync(fd, head, 0, 4, 0) !== 4) return false
    return head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46 // \x7fELF
  } catch {
    return false
  } finally {
    if (fd >= 0) closeSync(fd)
  }
}

function pickFreePort(): Promise<number> {
  // Under acdev, net.Server.listen() is redirected to an AF_UNIX socket
  // and address().port comes back as the requested port (0 for "any"), so
  // a TCP probe cannot tell us a free port. A UDP bind(0) is not redirected
  // (only a non-zero UDP port is refused) and its address().port is the
  // real assigned port. UDP and TCP ports are separate namespaces, so the
  // number is free for Gitea's TCP bind.
  return new Promise((resolve, reject) => {
    const sock = createSocket('udp4')
    sock.once('error', reject)
    sock.bind(0, '127.0.0.1', () => {
      const port = (sock.address() as { port: number }).port
      sock.close(() => resolve(port))
    })
  })
}

// --- Gitea binary (gzipped in the package) --------------------------------
// The 120 MB binary is over GitHub's 100 MB file limit, so it is vendored
// as public/bin/gitea.gz (43 MB) and extracted here on first run into the
// app data dir, where it is cached. Later starts reuse the extracted copy
// (verified by ELF magic); if it is ever missing or corrupt it is
// re-extracted from the package.
function ensureBinary(dataDir: string): string | null {
  const extracted = join(dataDir, 'gitea-bin', 'gitea')
  if (existsSync(extracted) && isRealBinary(extracted)) {
    console.log(`[gitea] using cached binary at ${extracted}`)
    return extracted
  }
  if (!existsSync(BINARY_GZ_PATH)) {
    console.error(`[gitea] no binary in package: ${BINARY_GZ_PATH} missing`)
    return null
  }
  try {
    const gz = readFileSync(BINARY_GZ_PATH)
    const bin = gunzipSync(gz)
    mkdirSync(join(dataDir, 'gitea-bin'), { recursive: true })
    writeFileSync(extracted, bin)
    chmodSync(extracted, 0o755)
    if (!isRealBinary(extracted)) {
      console.error('[gitea] extracted binary failed the ELF check')
      return null
    }
    console.log(`[gitea] extracted binary to ${extracted} (${bin.length} bytes)`)
    return extracted
  } catch (err) {
    console.error(`[gitea] binary extraction failed: ${(err as Error).message}`)
    return null
  }
}

// --- app.ini ---------------------------------------------------------------
// Set one `key = value` inside [section] of an INI text: replace the
// existing line if present, otherwise insert it right after the section
// header (or append the section if it does not exist). Everything else
// in the file is left untouched, so admin changes and Gitea's own writes
// survive a restart.
function setIniValue(text: string, section: string, key: string, value: string): string {
  const lines = text.split('\n')
  const header = `[${section}]`
  let sectionIdx = -1
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === header) {
      sectionIdx = i
      break
    }
  }
  if (sectionIdx === -1) {
    return text + (text.endsWith('\n') ? '' : '\n') + `\n${header}\n${key} = ${value}\n`
  }
  const keyRe = new RegExp(`^\\s*${key}\\s*=`)
  for (let i = sectionIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) break
    if (keyRe.test(lines[i])) {
      lines[i] = `${key} = ${value}`
      return lines.join('\n')
    }
  }
  lines.splice(sectionIdx + 1, 0, `${key} = ${value}`)
  return lines.join('\n')
}

// Write app.ini on first run; on later runs only refresh the listen
// address/port (the port is picked fresh each start) and make sure a
// SECRET_KEY exists. All other settings are preserved.
function ensureConfig(dataDir: string, port: number): string {
  const appIniPath = join(dataDir, 'app.ini')
  if (!existsSync(appIniPath)) {
    const secret = randomBytes(32).toString('hex')
    const ini = `; Gitea configuration for the Dopame OS app.
; Written by the backend on first run. The backend refreshes HTTP_ADDR /
; HTTP_PORT on every start (the port is picked fresh); every other
; setting here is preserved across restarts.
[server]
HTTP_ADDR = 127.0.0.1
HTTP_PORT = ${port}
DOMAIN = acde.local
ROOT_URL = http://acde.local/
DISABLE_SSH = true
LFS_START_SERVER = false
[database]
DB_TYPE = sqlite3
PATH = ${join(dataDir, 'gitea.db')}
[repository]
ROOT = ${join(dataDir, 'gitea-repositories')}
DEFAULT_PRIVATE = false
[service]
DISABLE_REGISTRATION = false
REGISTER_EMAIL_CONFIRM = false
ENABLE_NOTIFY_MAIL = false
ALLOW_ONLY_EXTERNAL_REGISTRATION = false
ENABLE_CAPTCHA = false
[security]
INSTALL_LOCK = true
SECRET_KEY = ${secret}
`
    writeFileSync(appIniPath, ini)
    console.log(`[gitea] wrote ${appIniPath}`)
    return appIniPath
  }
  let text = readFileSync(appIniPath, 'utf8')
  text = setIniValue(text, 'server', 'HTTP_ADDR', '127.0.0.1')
  text = setIniValue(text, 'server', 'HTTP_PORT', String(port))
  if (!/^\s*SECRET_KEY\s*=/m.test(text)) {
    text = setIniValue(text, 'security', 'SECRET_KEY', randomBytes(32).toString('hex'))
  }
  writeFileSync(appIniPath, text)
  return appIniPath
}

// --- startup ---------------------------------------------------------------

async function waitForGiteaBriefly(timeoutMs = 8000): Promise<void> {
  if (giteaReady || !giteaBinaryOk || !giteaStarting) return
  await Promise.race([giteaStarting, sleep(timeoutMs)])
}

async function waitForGitea(port: number, timeoutMs = 30000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      // Any HTTP answer (even 4xx) means Gitea is up.
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/version`)
      if (res.status > 0) return true
    } catch {
      // Not up yet.
    }
    await sleep(250)
  }
  return false
}

async function startGitea(): Promise<void> {
  const dataDir = process.env.ACDE_APP_DATA || process.cwd()
  const binary = ensureBinary(dataDir)
  if (!binary) {
    console.log('[gitea] no usable binary (see above); serving status page only')
    return
  }
  giteaBinaryOk = true
  const port = await pickFreePort()
  if (!port) throw new Error('[gitea] could not pick a free port')
  const appIniPath = ensureConfig(dataDir, port)
  // GITEA_WORK_DIR (env) sets the work path; -c after `web` is the
  // documented form for the config path. cwd is the data dir.
  const env = { ...process.env, GITEA_WORK_DIR: dataDir }
  console.log(`[gitea] starting ${binary} web on 127.0.0.1:${port}, data in ${dataDir}`)
  giteaChild = spawn(binary, ['web', '-c', appIniPath], { env, cwd: dataDir, stdio: ['ignore', 'pipe', 'pipe'] })
  giteaChild.stdout?.on('data', (d: Buffer) => process.stdout.write(`[gitea] ${d}`))
  giteaChild.stderr?.on('data', (d: Buffer) => process.stderr.write(`[gitea] ${d}`))
  giteaChild.on('error', (err) => {
    console.error(`[gitea] failed to start: ${err.message}`)
    giteaReady = false
    giteaPort = null
  })
  giteaChild.on('exit', (code, signal) => {
    console.log(`[gitea] exited (code=${code}, signal=${signal})`)
    giteaReady = false
    giteaPort = null
  })
  if (await waitForGitea(port)) {
    giteaPort = port
    giteaReady = true
    console.log(`[gitea] up on 127.0.0.1:${port}`)
  } else {
    console.log('[gitea] did not become ready within 30s')
  }
}

// --- HTTP plumbing ---------------------------------------------------------

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
])

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function injectPageScripts(html: string): string {
  // The Butler action bridge first, then the action loader (registers
  // the bridge handlers with the 1.2.3 action module). Both run on every
  // Gitea page, so Butler can act wherever the user is. The loader is
  // inline (like the Vaultwarden app's) so it runs right after the
  // bridge loads; the proxy adds 'unsafe-inline' to script-src for
  // injected pages (see proxyToGitea).
  const tags = '<script src="/__bridge.js"></script>'
    + `<script>(async function () { try { var mod = await import('acde:actions'); var bridge = window.__dopameBridge; if (!bridge) throw new Error('bridge not loaded'); bridge.register(mod); } catch (e) { console.log('[gitea] bridge loader: action module unavailable (' + e.message + ')'); } })();</script>`
  if (html.includes('__bridge.js')) return html
  const match = html.match(/<\/head\s*>/i)
  if (match?.index !== undefined) return html.slice(0, match.index) + tags + html.slice(match.index)
  return tags + html
}

function statusPage(): string {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Gitea</title></head>
  <body style="font: 15px/1.5 system-ui, sans-serif; margin: 32px">
    <h1>Gitea &mdash; starting</h1>
    <p>Gitea is starting up (first run extracts the binary and runs
    database migrations, which takes a few seconds). Reload this page
    in a moment.</p>
    <p>Status: <a href="/api/health">/api/health</a></p>
  </body>
</html>`
}

async function proxyToGitea(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!giteaReady) {
    // Gitea may still be starting: give it a few seconds before
    // reporting not-ready, so the first page load does not serve the
    // status page just because Gitea needs a few seconds.
    await waitForGiteaBriefly()
  }
  if (!giteaReady || giteaPort === null) {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'gitea not ready yet', status: 'starting' }))
    return
  }
  const target = `http://127.0.0.1:${giteaPort}${req.url || '/'}`
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue
    headers[name] = Array.isArray(value) ? value.join(', ') : value
  }
  let body: Buffer | undefined
  if (req.method !== 'GET' && req.method !== 'HEAD') body = await readBody(req)
  let upstream: Response
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body,
      redirect: 'manual',
      ...(body ? { duplex: 'half' } as Record<string, unknown> : {}),
    })
  } catch (err) {
    console.error(`[gitea] proxy to ${target} failed: ${(err as Error).message}`)
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'gitea unreachable', status: 'bad-gateway' }))
    return
  }
  const outHeaders: Record<string, string | string[]> = {}
  upstream.headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower)) return
    // Set-Cookie is handled below; it must never be comma-joined.
    if (lower === 'set-cookie') return
    outHeaders[name] = value
  })
  // Gitea's login/signup return several Set-Cookie headers (session,
  // i_like_gitea, lang, redirect_to). Headers.forEach collapses repeated
  // headers into one comma-joined string, which produces a single
  // malformed Set-Cookie and the session cookie is never stored, so no
  // login ever persists. getSetCookie() returns them as an array; Node
  // sends an array value as separate header lines.
  const setCookies = upstream.headers.getSetCookie()
  if (setCookies.length > 0) outHeaders['set-cookie'] = setCookies
  const contentType = upstream.headers.get('content-type') || ''
  if (contentType.includes('text/html')) {
    // Buffer HTML so the bridge can be injected before </head>.
    const raw = await upstream.text()
    const html = injectPageScripts(raw)
    delete outHeaders['content-length']
    // The inlined loader is blocked by Gitea's CSP (script-src 'self',
    // no 'unsafe-inline'), so add 'unsafe-inline' to script-src only,
    // leaving every other directive untouched. Only for pages we
    // actually injected into.
    const csp = outHeaders['content-security-policy']
    const m = csp?.match(/script-src[^;]*/)
    if (m && !m[0].includes("'unsafe-inline'")) {
      outHeaders['content-security-policy'] = csp.replace(/script-src[^;]*/, (d) => `${d} 'unsafe-inline'`)
    }
    res.writeHead(upstream.status, outHeaders)
    res.end(html)
    return
  }
  res.writeHead(upstream.status, outHeaders)
  if (upstream.body) {
    Readable.fromWeb(upstream.body as never).pipe(res)
  } else {
    res.end()
  }
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost')
  if (url.pathname === '/__bridge.js') {
    if (BRIDGE_JS === null) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'bridge not found in package' }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
    res.end(BRIDGE_JS)
    return
  }
  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        status: giteaReady ? 'ok' : giteaBinaryOk ? 'starting' : 'binary-missing',
        app: 'gitea',
        gitea: giteaReady ? 'up' : giteaBinaryOk ? 'starting' : 'binary-missing',
      }),
    )
    return
  }
  if (url.pathname === '/' && !giteaReady) {
    await waitForGiteaBriefly()
    if (giteaReady) {
      await proxyToGitea(req, res)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(statusPage())
    return
  }
  await proxyToGitea(req, res)
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(`[gitea] backend error: ${(err as Error).message}`)
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'backend error' }))
  })
})

// listen() is turned into an AF_UNIX socket by acdev's preload.
server.listen(PORT, () => console.log(`[gitea] backend listening on ${PORT}`))

giteaStarting = startGitea().catch((err) => console.error(`[gitea] startup error: ${(err as Error).message}`))

function shutdown(): void {
  try {
    server.close()
  } catch {
    // Already closed.
  }
  if (giteaChild && !giteaChild.killed) {
    giteaChild.kill('SIGTERM')
    setTimeout(() => {
      try {
        giteaChild?.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }, 2000)
  }
  setTimeout(() => process.exit(0), 2500).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
