// Everything the companion does to the stack: git, docker compose, the .env it
// writes, role changes, the safety copy taken before one, and update checks.
//
// No Electron in here on purpose — main.js owns windows, dialogs and the
// tray, and this module can be run (and tested, see test/) with plain node.
const { execFile, spawn } = require('child_process')
const fs = require('fs')
const path = require('path')

const IS_WINDOWS = process.platform === 'win32'

// What a standalone node publishes instead of every interface. main.js opens
// the window at localhost:3000 either way.
const STANDALONE_PUBLISH = '127.0.0.1:3000'
// Main-process requests to the local stack. 127.0.0.1 rather than localhost:
// a standalone node listens on IPv4 loopback only, and "localhost" can
// resolve to ::1 first.
const LOCAL_API = 'http://127.0.0.1:3000'

const ROLES = {
  standalone: 'Standalone — only this computer, no sync, no Google login',
  backup: 'Backup — syncs with a host every ~30 s, serves when the host is down',
  host: 'Host — the main machine other nodes sync with',
}

// ------------------------------------------------------------- processes

// maxBuffer: execFile kills the child once its output passes the limit (1 MB
// by default), and a first `up --build` prints every npm/pip/vite line.
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err ? err.code : 0, stdout: stdout || '', stderr: stderr || '' }))
  })
}

const dockerCompose = (cfg, args, extra = {}) =>
  run('docker', ['compose', ...args], { cwd: cfg.repoDir, ...extra })

// Like run(), but stdout goes straight to a file: a database dump can be far
// bigger than execFile's buffer.
function runToFile(cmd, args, file, opts = {}) {
  return new Promise((resolve) => {
    let settled = false
    const settle = (r) => { if (!settled) { settled = true; resolve(r) } }
    const out = fs.createWriteStream(file)
    const p = spawn(cmd, args, { windowsHide: true, ...opts })
    let stderr = ''
    let code = null
    let finished = false
    const done = () => { if (code !== null && finished) settle({ ok: code === 0, code, stderr }) }
    p.stdout.pipe(out)
    p.stderr.on('data', (d) => { stderr += d })
    out.on('finish', () => { finished = true; done() })
    p.on('error', (err) => settle({ ok: false, code: -1, stderr: String(err) }))
    p.on('close', (c) => { code = c === null ? -1 : c; done() })
  })
}

const firstLine = (s) => String(s || '').trim().split('\n')[0]

// Beyond "is the binary there": on Linux the usual first-run failures are a
// stopped daemon, a user who isn't in the `docker` group, or a distro
// `docker.io` package without the compose v2 plugin. Each gets its own
// message so Settings can say exactly what to fix.
async function haveTools() {
  const git = await run('git', ['--version'])
  const docker = await run('docker', ['--version'])
  const out = { git: git.ok, docker: docker.ok, dockerReady: false, dockerProblem: '' }
  if (!docker.ok) {
    out.dockerProblem = IS_WINDOWS
      ? 'not installed — install Docker Desktop'
      : 'not installed — see the Linux setup steps in the README'
    return out
  }
  const info = await run('docker', ['info', '--format', '{{.ServerVersion}}'])
  if (!info.ok) {
    const err = info.stderr
    if (/permission denied/i.test(err)) {
      out.dockerProblem = 'permission denied — run `sudo usermod -aG docker $USER`, then log out and back in'
    } else if (/cannot connect|is the docker daemon running|pipe/i.test(err)) {
      out.dockerProblem = IS_WINDOWS
        ? 'Docker Desktop is not running — start it'
        : 'daemon not running — run `sudo systemctl enable --now docker`'
    } else {
      out.dockerProblem = `not reachable: ${firstLine(err)}`
    }
    return out
  }
  const compose = await run('docker', ['compose', 'version'])
  if (!compose.ok) {
    out.dockerProblem = IS_WINDOWS
      ? 'docker compose is missing — reinstall Docker Desktop'
      : 'the compose plugin is missing — install docker-compose-plugin (Docker repo) or docker-compose-v2 (Ubuntu 24.04+)'
    return out
  }
  out.dockerReady = true
  return out
}

// ------------------------------------------------------------------ .env

// The stack reads its role from .env — the same file a hand-managed node
// uses, so nothing about a companion-managed machine is special. Every
// variable here has a default in docker-compose.yml that reproduces the
// behaviour from before it existed; see EDITS.md "Companion update path".
function envLines(cfg, { hasOAuth = false } = {}) {
  const standalone = cfg.role === 'standalone'
  const synced = !standalone
  return [
    '# Written by Streak Companion (Settings edits will overwrite this file).',
    standalone ? '# Standalone: app on 127.0.0.1:3000 only; no sync, no Google login.' : '',
    synced && cfg.role ? `SYNC_ROLE=${cfg.role}` : '',
    synced && cfg.token ? `SYNC_TOKEN=${cfg.token}` : '',
    cfg.role === 'backup' && cfg.upstream ? `SYNC_UPSTREAM=${cfg.upstream}` : '',
    synced && cfg.interval ? `SYNC_INTERVAL=${cfg.interval}` : '',
    synced && cfg.redirectUrl ? `OAUTH_REDIRECT_URL=${cfg.redirectUrl}` : '',
    standalone ? `FRONTEND_PUBLISH=${STANDALONE_PUBLISH}` : '',
    // No proxy without its config: it could only crash-loop. A host/backup
    // gets it back on the next install/update once .env.oauth exists.
    standalone || !hasOAuth ? 'OAUTH_PROXY_REPLICAS=0' : '',
  ].filter(Boolean)
}

function writeEnv(cfg) {
  const hasOAuth = fs.existsSync(path.join(cfg.repoDir, '.env.oauth'))
  fs.writeFileSync(path.join(cfg.repoDir, '.env'), envLines(cfg, { hasOAuth }).join('\n') + '\n')
}

function writeMirrorFiles(cfg, envText, emailsText) {
  fs.writeFileSync(path.join(cfg.repoDir, '.env.mirror'), envText)
  fs.writeFileSync(path.join(cfg.repoDir, 'mirror-emails.txt'), emailsText)
}

const normalizeUrl = (u) => String(u || '').trim().replace(/\/+$/, '')

// --------------------------------------------------------------- install

async function installOrUpdate(cfg, log, save) {
  if (!cfg.repoDir) return { ok: false, message: 'Set an install folder first.' }
  const exists = fs.existsSync(path.join(cfg.repoDir, 'docker-compose.yml'))
  if (!exists) {
    log(`Cloning ${cfg.repoUrl} into ${cfg.repoDir}…`)
    fs.mkdirSync(cfg.repoDir, { recursive: true })
    const r = await run('git', ['clone', cfg.repoUrl, cfg.repoDir])
    if (!r.ok) return { ok: false, message: `git clone failed:\n${r.stderr}` }
  } else {
    log('Pulling latest from GitHub…')
    const r = await run('git', ['pull', '--ff-only'], { cwd: cfg.repoDir })
    if (!r.ok) return { ok: false, message: `git pull failed:\n${r.stderr}` }
    if (/Already up to date/i.test(r.stdout) && cfg.installed) {
      log('Already up to date.')
    }
  }
  writeEnv(cfg)
  log('Building + starting the stack (first time can take a few minutes)…')
  const up = await dockerCompose(cfg, ['up', '-d', '--build'])
  if (!up.ok) return { ok: false, message: `docker compose up failed:\n${up.stderr}` }
  cfg.installed = true
  save(cfg)
  log('Stack is up.')
  return { ok: true, message: 'Stack is up.' }
}

async function stackStatus(cfg) {
  if (!cfg.repoDir || !fs.existsSync(cfg.repoDir)) return 'not installed'
  const r = await dockerCompose(cfg, ['ps', '--format', 'json'])
  if (!r.ok) return 'docker unavailable'
  // Older compose prints one JSON array, newer one object per line.
  let rows = []
  const text = r.stdout.trim()
  try {
    rows = text.startsWith('[') ? JSON.parse(text) : text.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch { rows = [] }
  const running = rows.filter((c) => c.State === 'running')
  if (running.length === 0) return 'stopped'
  return `running (${running.length} containers)`
}

// ---------------------------------------------------------- role changes

// Sanity-check a host before anything local changes: reachable, really a
// Streak host, sync enabled, token accepted. Asks for changes since tomorrow,
// so the answer is empty and cheap whatever the host holds.
async function testHost(upstream, token) {
  const since = new Date(Date.now() + 86400e3).toISOString()
  let r
  try {
    r = await fetch(`${upstream}/api/sync/peer/export?since=${encodeURIComponent(since)}`, {
      headers: { 'X-Sync-Token': token },
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    })
  } catch (err) {
    // fetch wraps the real reason (ECONNREFUSED, ENOTFOUND, a timeout) in
    // `cause`, sometimes one level deeper when both IPv4 and IPv6 were tried.
    const c = err?.cause
    const why = c?.code || c?.errors?.[0]?.code || c?.message
      || (err?.name === 'TimeoutError' ? 'timed out' : err?.message) || String(err)
    return { ok: false, message: `Can't reach ${upstream} (${why}). Use the host's Tailscale IP with :3000, or its Funnel URL, and check the host is running.` }
  }
  if (r.status === 401) return { ok: false, message: "The host rejected the sync token — it must be the same as the host's SYNC_TOKEN." }
  if (r.status === 403) return { ok: false, message: 'That host has sync turned off (no SYNC_TOKEN set on it). Set one there first.' }
  if (!r.ok) return { ok: false, message: `The host answered HTTP ${r.status}. Is that the address of a Streak host?` }
  try {
    const body = await r.json()
    if (!body || !body.tables || !body.now) throw new Error('shape')
  } catch {
    return { ok: false, message: "That address answered, but not like a Streak host's sync API." }
  }
  return { ok: true }
}

async function projectName(cfg) {
  const r = await dockerCompose(cfg, ['config', '--format', 'json'])
  if (r.ok) {
    try { return JSON.parse(r.stdout).name || 'streak_app' } catch { }
  }
  return 'streak_app'
}

const RESTORE_HOWTO = `A copy of this computer's Streak data, taken by Streak Companion before a role change.

  streak.sql  — the task database (pg_dump --clean)
  notebook/   — every Streak Notes file, as it was

To put it back, from the install folder:

  1. Stop syncing first (Companion Settings → Change role → Standalone),
     or the restored data merges with the host on the next cycle.
  2. Database:
       Linux:       docker compose exec -T db psql -U streak -d streak < local-backups/<this folder>/streak.sql
       PowerShell:  Get-Content local-backups\\<this folder>\\streak.sql | docker compose exec -T db psql -U streak -d streak
  3. Notes: copy the files in notebook/ back into notes/notebook/.
`

// The undo for a role change: dump the database and copy the notebook into
// <install folder>/local-backups/<timestamp>/ (gitignored, so it never gets
// in the way of `git pull`).
async function backupLocalData(cfg, log) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
  const dir = path.join(cfg.repoDir, 'local-backups', stamp)
  fs.mkdirSync(dir, { recursive: true })
  log('Saving a copy of this computer\'s data first…')
  const up = await dockerCompose(cfg, ['up', '-d', '--wait', 'db'])
  if (!up.ok) throw new Error(`could not start the database to back it up:\n${up.stderr}`)
  const dump = await runToFile('docker',
    ['compose', 'exec', '-T', 'db', 'pg_dump', '-U', 'streak', '-d', 'streak', '--clean', '--if-exists'],
    path.join(dir, 'streak.sql'), { cwd: cfg.repoDir })
  if (!dump.ok) throw new Error(`database backup failed:\n${dump.stderr}`)
  const notebook = path.join(cfg.repoDir, 'notes', 'notebook')
  if (fs.existsSync(notebook)) {
    fs.cpSync(notebook, path.join(dir, 'notebook'), { recursive: true, preserveTimestamps: true })
  }
  fs.writeFileSync(path.join(dir, 'README.txt'), RESTORE_HOWTO)
  log(`Saved to ${dir}`)
  return dir
}

// Empty the notebook (keeping the tracked .gitkeep). Files written by the
// notes container belong to its uid; if this account can't remove them, a
// one-off container running as root does it instead.
async function clearNotebook(cfg) {
  const notebook = path.join(cfg.repoDir, 'notes', 'notebook')
  if (!fs.existsSync(notebook)) return
  try {
    for (const name of fs.readdirSync(notebook)) {
      if (name === '.gitkeep') continue
      fs.rmSync(path.join(notebook, name), { recursive: true, force: true })
    }
  } catch (err) {
    const r = await dockerCompose(cfg, ['run', '--rm', '--no-deps', '--user', '0:0', 'notes-backend',
      'find', '/notebook', '-mindepth', '1', '!', '-name', '.gitkeep', '-delete'])
    if (!r.ok) throw new Error(`could not clear notes (${err.code || err.message}):\n${r.stderr}`)
  }
}

// "Replace": leave exactly what a fresh backup install starts from — an empty
// database (a backup skips the seed) and an empty notebook — so the first
// sync downloads the host's data and nothing else.
async function wipeLocalData(cfg, log) {
  const project = await projectName(cfg)
  log('Stopping the stack…')
  const down = await dockerCompose(cfg, ['down'])
  if (!down.ok) throw new Error(`docker compose down failed:\n${down.stderr}`)
  log('Erasing local notes…')
  await clearNotebook(cfg)
  log('Erasing the local database…')
  const rm = await run('docker', ['volume', 'rm', `${project}_streak_pgdata`])
  if (!rm.ok && !/no such volume/i.test(rm.stderr)) {
    throw new Error(`could not remove the database volume:\n${rm.stderr}`)
  }
}

// Follow the first sync cycles after a connect so Settings can say how it
// went. The engine syncs once at start-up, then every 30 s.
async function waitForFirstSync(log, { timeoutMs = 120000, fetchImpl = fetch } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const r = await fetchImpl(`${LOCAL_API}/api/sync/status`, { signal: AbortSignal.timeout(5000) })
      if (r.ok) {
        const s = await r.json()
        if (s.last_ok) {
          const f = s.first_sync
          if (f && (f.adopted || f.dropped || f.settings)) {
            log(`First sync done: ${f.adopted} matched to the host's rows, ${f.dropped} unused example rows dropped, ${f.settings} settings taken from the host.`)
          } else {
            log('First sync done.')
          }
          return { ok: true, status: s }
        }
        if (s.last_error && s.last_error !== lastError) {
          lastError = s.last_error
          log(`Sync not through yet: ${s.last_error} (it retries every 30 s)`)
        }
      }
    } catch { /* stack still starting */ }
    await new Promise((res) => setTimeout(res, 3000))
  }
  log('No completed sync yet — it keeps retrying in the background; the sync menu inside Streak shows its state.')
  return { ok: false }
}

// Standalone or host -> backup of `upstream`. `mode` is the user's answer to
// what happens to the data already here: 'merge' keeps it and the backend's
// first sync folds it into the host's (sync.py adopt_host_identities),
// 'replace' erases it first. A safety copy is taken either way.
async function connectToHost(cfg, { upstream, token, mode }, log, save) {
  let backupDir
  try {
    backupDir = await backupLocalData(cfg, log)
  } catch (err) {
    return { ok: false, message: `Nothing was changed: ${err.message}` }
  }
  const next = { ...cfg, role: 'backup', upstream, token }
  try {
    if (mode === 'replace') await wipeLocalData(cfg, log)
  } catch (err) {
    log('Restarting the stack as it was…')
    writeEnv(cfg)
    await dockerCompose(cfg, ['up', '-d'])
    return { ok: false, message: `Replace stopped part-way: ${err.message}\nYour data was saved to ${backupDir}.` }
  }
  writeEnv(next)
  save(next)
  log(mode === 'replace' ? 'Starting as an empty backup…' : 'Starting as a backup (your data stays)…')
  const up = await dockerCompose(next, ['up', '-d', '--build'])
  if (!up.ok) {
    return { ok: false, message: `docker compose up failed:\n${up.stderr}\nThe role is saved as backup; fix the problem and press Install / Update & Start. Your data was saved to ${backupDir}.` }
  }
  log(`Now a backup of ${upstream}. Waiting for the first sync…`)
  await waitForFirstSync(log)
  return { ok: true, message: `This computer is now a backup of ${upstream}.`, backupDir }
}

// Role changes that leave the data where it is: anything -> standalone, or
// standalone/backup -> host. Only the .env (port, sync, proxy) changes.
async function setRole(cfg, changes, log, save) {
  const next = { ...cfg, ...changes }
  writeEnv(next)
  log(`Restarting as ${next.role}…`)
  const up = await dockerCompose(next, ['up', '-d'])
  if (!up.ok) {
    writeEnv(cfg)
    return { ok: false, message: `docker compose up failed, role not changed:\n${up.stderr}` }
  }
  save(next)
  return { ok: true, message: `This computer is now ${next.role === 'host' ? 'a host' : 'standalone'}.` }
}

// --------------------------------------------------------------- updates

function parseCommits(text) {
  return String(text || '').split('\n').filter(Boolean).map((line) => {
    const [hash, date, ...rest] = line.split('\t')
    return { hash, date, subject: rest.join('\t') }
  })
}

// What `git pull` would bring in, without changing anything: fetch, then
// compare HEAD with its upstream branch.
async function checkForUpdate(cfg) {
  const cwd = cfg.repoDir
  if (!cwd || !fs.existsSync(path.join(cwd, '.git'))) {
    return { ok: false, message: 'Not installed yet — nothing to update.' }
  }
  const git = (...args) => run('git', args, { cwd })
  const fmt = '--format=%h%x09%cs%x09%s'
  const current = parseCommits((await git('log', '-1', fmt)).stdout)[0] || null
  const fetched = await git('fetch', '--quiet')
  if (!fetched.ok) {
    return { ok: false, current, message: `Couldn't reach GitHub: ${firstLine(fetched.stderr)}` }
  }
  const branch = await git('rev-parse', '--abbrev-ref', '@{u}')
  if (!branch.ok) {
    return { ok: false, current, message: 'This checkout has no upstream branch to update from.' }
  }
  const count = async (range) => parseInt((await git('rev-list', '--count', range)).stdout.trim(), 10) || 0
  const behind = await count('HEAD..@{u}')
  const ahead = await count('@{u}..HEAD')
  const incoming = behind ? parseCommits((await git('log', fmt, '-n', '30', 'HEAD..@{u}')).stdout) : []
  const dirty = (await git('status', '--porcelain', '--untracked-files=no')).stdout
    .split('\n').filter(Boolean).length
  return { ok: true, current, branch: branch.stdout.trim(), behind, ahead, incoming, dirty }
}

function parseGitHubRepo(url) {
  const m = /github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(url || '').trim())
  return m ? { owner: m[1], repo: m[2] } : null
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0)
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

// Companion releases are the `companion-v*` tags (see the release workflow);
// other releases in the repo are ignored.
function newestCompanionRelease(releases) {
  let best = null
  for (const r of Array.isArray(releases) ? releases : []) {
    if (!r || r.draft || r.prerelease) continue
    const m = /^companion-v(\d+(?:\.\d+)*)$/.exec(r.tag_name || '')
    if (!m) continue
    if (!best || compareVersions(m[1], best.version) > 0) best = { version: m[1], url: r.html_url }
  }
  return best
}

// The companion shell itself only changes with a new installer, so this just
// says whether one exists; the download is the user's call.
async function checkCompanionRelease(repoUrl, currentVersion, { fetchImpl = fetch } = {}) {
  const gh = parseGitHubRepo(repoUrl)
  if (!gh) return { checked: false, message: 'repository is not on GitHub' }
  try {
    const r = await fetchImpl(`https://api.github.com/repos/${gh.owner}/${gh.repo}/releases?per_page=30`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'streak-companion' },
      signal: AbortSignal.timeout(10000),
    })
    if (!r.ok) return { checked: false, message: `GitHub answered HTTP ${r.status}` }
    const latest = newestCompanionRelease(await r.json())
    return { checked: true, latest, newer: !!latest && compareVersions(latest.version, currentVersion) > 0 }
  } catch (err) {
    return { checked: false, message: err?.message || String(err) }
  }
}

module.exports = {
  IS_WINDOWS, LOCAL_API, ROLES, STANDALONE_PUBLISH,
  run, dockerCompose, runToFile, haveTools,
  envLines, writeEnv, writeMirrorFiles, normalizeUrl,
  installOrUpdate, stackStatus,
  testHost, projectName, backupLocalData, clearNotebook, wipeLocalData,
  waitForFirstSync, connectToHost, setRole,
  parseCommits, checkForUpdate, parseGitHubRepo, compareVersions,
  newestCompanionRelease, checkCompanionRelease,
}
