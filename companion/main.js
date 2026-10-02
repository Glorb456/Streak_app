// Streak Companion: a thin native shell around the real app.
//
// The heavy lifting — API, database, notes, sync engine — is the same Docker
// stack every Streak node runs; this process only (1) installs/updates that
// stack from GitHub, (2) starts and stops it, (3) shows the web app in a
// native window, and (4) puts status + controls in the tray. Keeping the
// companion this thin is deliberate: the app is developed fast, and every
// feature lands in the stack (one `git pull` away) rather than needing a new
// companion release.
//
// It runs on Windows (Docker Desktop) and Linux (Docker Engine; built and
// tested for Ubuntu / Debian / Linux Mint). Everything below is shared; the
// few platform-specific bits are marked and live in the "platform" section.
//
// A node runs as one of three roles, picked on first launch: standalone (the
// whole chain is this one computer — app on 127.0.0.1 only, no sync, no
// Google proxy), backup (syncs with a host) or host. Settings → Change role
// moves between them later; turning a node that holds data into a backup asks
// whether to merge that data into the host's or replace it.
//
// Logging in happens inside the window exactly like in a browser: the first
// visit to the Funnel URL bounces through Google, and Electron keeps the
// oauth2-proxy cookie in its own session. The local stack at localhost:3000
// needs no login at all (same as visiting it on the LAN).
const {
  app, BrowserWindow, Tray, Menu, dialog, ipcMain, shell, nativeImage,
} = require('electron')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const stack = require('./stack')

// Default only — Settings can point a node at a fork or a different branch.
const REPO_URL = 'https://github.com/Glorb456/Streak_app.git'
const LOCAL_URL = 'http://localhost:3000'

const IS_LINUX = process.platform === 'linux'
const IS_WINDOWS = process.platform === 'win32'

// `--hidden`: bring the stack up and sit in the tray without opening the
// window. The Linux login autostart entry uses it; handy for a headless-ish
// backup box that just needs the stack running.
const START_HIDDEN = process.argv.includes('--hidden')

const configPath = () => path.join(app.getPath('userData'), 'config.json')

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(configPath(), 'utf8')) } catch { return {} }
}
function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true })
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2))
}

// ------------------------------------------------------------- platform

// Where the stack gets cloned unless Settings says otherwise.
const defaultRepoDir = () =>
  IS_WINDOWS ? 'C:\\Streak' : path.join(os.homedir(), 'Streak')

// Linux only: XDG autostart. Windows users get the same effect from Docker
// Desktop's own "start at sign-in" (the stack has restart: unless-stopped)
// and the companion's Start Menu shortcut, so this is not offered there.
const autostartPath = () =>
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
    'autostart', 'streak-companion.desktop')

// The command that relaunches *this* build of the companion: the AppImage
// itself, the installed binary (.deb), or `electron .` when run from source.
function launchCommand() {
  if (process.env.APPIMAGE) return `"${process.env.APPIMAGE}"`
  if (app.isPackaged) return `"${process.execPath}"`
  return `"${process.execPath}" "${app.getAppPath()}"`
}

function getAutostart() {
  if (!IS_LINUX) return false
  return fs.existsSync(autostartPath())
}

function setAutostart(enabled) {
  if (!IS_LINUX) return false
  const file = autostartPath()
  if (!enabled) { try { fs.unlinkSync(file) } catch { } return false }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Streak Companion',
    'Comment=Keeps this machine\'s Streak backup running',
    `Exec=${launchCommand()} --hidden`,
    'Icon=streak-companion',
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n'))
  return true
}

// The stack itself — git, docker compose, .env, role changes, update checks —
// lives in stack.js (no Electron there, so it can be tested with plain node).
const { dockerCompose } = stack

async function checkForUpdates() {
  const c = loadConfig()
  const r = await stack.installOrUpdate(c, () => { }, saveConfig)
  dialog.showMessageBox({ message: r.message })
  refreshTray()
}

// ------------------------------------------------------------------ UI

let tray = null
let win = null
let setupWin = null

function openApp() {
  const cfg = loadConfig()
  const url = cfg.installed ? LOCAL_URL : (cfg.upstream || LOCAL_URL)
  if (win && !win.isDestroyed()) { win.show(); win.focus(); return }
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    title: 'Streak',
    icon: path.join(__dirname, 'assets', 'streak.png'),
    autoHideMenuBar: true,
  })
  win.loadURL(url)
  // The failover chain lives in the web app itself; if the local stack is
  // somehow dead the page's own chain-walk redirects, so the shell needs no
  // failover logic of its own.
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    // Google's login must stay inside the window (cookie jar); anything else
    // (external links in notes) goes to the default browser.
    if (/accounts\.google\.com|oauth2/.test(u)) return { action: 'allow' }
    shell.openExternal(u)
    return { action: 'deny' }
  })
}

function openSetup() {
  if (setupWin && !setupWin.isDestroyed()) { setupWin.show(); setupWin.focus(); return }
  setupWin = new BrowserWindow({
    width: 720,
    height: 860,
    title: 'Streak Companion — Settings',
    icon: path.join(__dirname, 'assets', 'streak.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  })
  setupWin.loadFile('setup.html')
}

// The same controls as the tray menu. Windows always has a tray; on Linux
// GNOME hides tray icons unless the AppIndicator extension is on (Ubuntu
// ships it enabled, stock Debian GNOME doesn't), so the window's menu bar
// (Alt shows it) is the guaranteed way to reach Settings.
function controlItems() {
  // A standalone node has nothing to sync with, so no "Sync now".
  const standalone = loadConfig().role === 'standalone'
  return [
    { label: 'Open Streak', click: openApp },
    { label: 'Settings…', click: openSetup },
    { type: 'separator' },
    ...(standalone ? [] : [{
      label: 'Sync now',
      click: async () => {
        try { await fetch(`${stack.LOCAL_API}/api/sync/now`, { method: 'POST' }) } catch { }
      },
    }]),
    { label: 'Check for updates (git pull + rebuild)', click: checkForUpdates },
    { type: 'separator' },
    {
      label: 'Start stack',
      click: async () => { await dockerCompose(loadConfig(), ['up', '-d']); refreshTray() },
    },
    {
      label: 'Stop stack',
      click: async () => { await dockerCompose(loadConfig(), ['down']); refreshTray() },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]
}

function installAppMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Companion', submenu: controlItems() },
    { label: 'View', submenu: [
      { role: 'reload' }, { role: 'togglefullscreen' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
    ] },
  ]))
}

async function refreshTray() {
  if (!tray) return
  const cfg = loadConfig()
  const status = await stack.stackStatus(cfg)
  const role = cfg.installed && cfg.role ? ` (${cfg.role})` : ''
  tray.setToolTip(`Streak Companion${role} — ${status}`)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Stack${role}: ${status}`, enabled: false },
    { type: 'separator' },
    ...controlItems(),
  ]))
}

// ----------------------------------------------------------------- ipc

ipcMain.handle('config:get', () => ({
  ...loadConfig(),
  defaultRepoUrl: REPO_URL,
  defaultRepoDir: defaultRepoDir(),
  platform: process.platform,
  autostart: getAutostart(),
  version: app.getVersion(),
  roles: stack.ROLES,
}))
ipcMain.handle('config:save', (_e, cfg) => {
  // The role of an installed node only changes through role:change below,
  // which asks what to do with the data first.
  const current = loadConfig()
  const next = { ...current, ...cfg }
  if (current.installed) next.role = current.role
  saveConfig(next)
  return true
})
ipcMain.handle('autostart:set', (_e, enabled) => {
  try { return { ok: true, enabled: setAutostart(!!enabled) } } catch (err) { return { ok: false, message: String(err) } }
})
ipcMain.handle('tools:check', () => stack.haveTools())
ipcMain.handle('stack:status', () => stack.stackStatus(loadConfig()))
ipcMain.handle('stack:install', async (e) => {
  const cfg = loadConfig()
  const log = (m) => e.sender.send('log', m)
  const r = await stack.installOrUpdate(cfg, log, saveConfig)
  refreshTray()
  return r
})
ipcMain.handle('stack:start', async () => { const r = await dockerCompose(loadConfig(), ['up', '-d']); refreshTray(); return r })
ipcMain.handle('stack:stop', async () => { const r = await dockerCompose(loadConfig(), ['down']); refreshTray(); return r })
ipcMain.handle('token:generate', () => crypto.randomBytes(32).toString('hex'))
ipcMain.handle('host:test', async (_e, { upstream, token }) => {
  const url = stack.normalizeUrl(upstream)
  if (!/^https?:\/\//i.test(url)) return { ok: false, message: 'The host URL must start with http:// or https://' }
  if (!String(token || '').trim()) return { ok: false, message: "Enter the host's sync token." }
  return stack.testHost(url, String(token).trim())
})

const ROLE_CHANGE_TEXT = {
  host: {
    message: 'Make this computer a host?',
    detail: 'Other machines will be able to open Streak here on port 3000 — across your network and your tailnet — '
      + 'with no login on that path (only a Funnel URL asks for Google). Backups connect to it with the sync token. '
      + 'The data on this computer stays as it is.',
    button: 'Make it a host',
  },
  standalone: {
    message: 'Make this computer standalone?',
    detail: 'It stops syncing, and only this computer can open Streak (127.0.0.1:3000); the Google login proxy is turned off. '
      + 'The data here stays as it is now. Machines that synced with this one will no longer reach it.',
    button: 'Make it standalone',
  },
}

ipcMain.handle('role:change', async (e, req) => {
  const cfg = loadConfig()
  const log = (m) => e.sender.send('log', m)
  const parent = BrowserWindow.fromWebContents(e.sender)
  const from = cfg.role || 'backup'
  const to = req?.role
  if (!cfg.installed) return { ok: false, message: 'Install the stack first.' }
  if (!stack.ROLES[to]) return { ok: false, message: 'Pick a role.' }
  if (to === from) return { ok: false, message: `This computer already runs as ${to}.` }
  let result

  if (to === 'backup') {
    const upstream = stack.normalizeUrl(req.upstream)
    const token = String(req.token || '').trim()
    if (!/^https?:\/\//i.test(upstream)) return { ok: false, message: 'The host URL must start with http:// or https://' }
    if (!token) return { ok: false, message: "Enter the host's sync token." }
    log(`Checking ${upstream}…`)
    const test = await stack.testHost(upstream, token)
    if (!test.ok) return test
    log('The host answered and accepted the token.')

    const backups = path.join(cfg.repoDir, 'local-backups')
    const choice = await dialog.showMessageBox(parent, {
      type: 'question',
      message: `Connect this computer to ${upstream}?`,
      detail: 'This computer already has its own Streak data. What should happen to it?\n\n'
        + 'Merge — keep it and combine it with the host\'s. Tasks and notes from this computer are added to the host '
        + '(and so reach every device that uses it). Where both have a category, daily task or setting of the same name, '
        + 'the host\'s version is kept; example rows nobody used are dropped. A notes page that exists on both sides is kept twice.\n\n'
        + 'Replace — erase this computer\'s tasks and notes and download the host\'s instead.\n\n'
        + `Either way, a copy of this computer's current data is saved to ${backups} first.`,
      buttons: ['Merge', 'Replace', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
    })
    if (choice.response === 2) return { ok: false, message: 'Cancelled — nothing was changed.' }
    const mode = choice.response === 1 ? 'replace' : 'merge'
    if (mode === 'replace') {
      const sure = await dialog.showMessageBox(parent, {
        type: 'warning',
        message: 'Erase this computer\'s Streak data?',
        detail: 'Its tasks, daily tasks, settings and notes are deleted and replaced with the host\'s. '
          + `The copy saved under ${backups} is the only way back.`,
        buttons: ['Erase and connect', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      })
      if (sure.response !== 0) return { ok: false, message: 'Cancelled — nothing was changed.' }
    }
    result = await stack.connectToHost(cfg, { upstream, token, mode }, log, saveConfig)
  } else {
    const changes = { role: to }
    if (to === 'host') {
      changes.token = String(req.token || '').trim()
      if (!changes.token) return { ok: false, message: 'A host needs a sync token — press Generate, then give the same token to your backups.' }
    }
    const text = ROLE_CHANGE_TEXT[to]
    const sure = await dialog.showMessageBox(parent, {
      type: 'question', message: text.message, detail: text.detail,
      buttons: [text.button, 'Cancel'], defaultId: 0, cancelId: 1,
    })
    if (sure.response !== 0) return { ok: false, message: 'Cancelled — nothing was changed.' }
    result = await stack.setRole(cfg, changes, log, saveConfig)
  }
  refreshTray()
  installAppMenu()
  return result
})

ipcMain.handle('update:check', async () => {
  const cfg = loadConfig()
  const [code, companion] = await Promise.all([
    stack.checkForUpdate(cfg),
    stack.checkCompanionRelease(cfg.repoUrl || REPO_URL, app.getVersion()),
  ])
  return { ...code, companion }
})
ipcMain.handle('update:apply', async (e) => {
  const log = (m) => e.sender.send('log', m)
  const r = await stack.installOrUpdate(loadConfig(), log, saveConfig)
  refreshTray()
  return r
})
// Only release pages: the renderer never gets a general "open any URL".
ipcMain.handle('open:release', (_e, url) => {
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\//.test(String(url))) shell.openExternal(url)
})
ipcMain.handle('mirror:install', async (e, { envText, emailsText }) => {
  const cfg = loadConfig()
  const log = (m) => e.sender.send('log', m)
  if (!cfg.installed) return { ok: false, message: 'Install the main stack first.' }
  stack.writeMirrorFiles(cfg, envText, emailsText)
  log('Building + starting the buddy mirror stack…')
  const r = await dockerCompose(cfg, [
    '-f', 'docker-compose.mirror.yml', '--env-file', '.env.mirror', 'up', '-d', '--build',
  ])
  return r.ok ? { ok: true, message: 'Mirror stack is up on port 3100.' }
    : { ok: false, message: `mirror compose failed:\n${r.stderr}` }
})
ipcMain.handle('open:app', () => openApp())
ipcMain.handle('pick:dir', async () => {
  const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
  return r.canceled ? null : r.filePaths[0]
})

// -------------------------------------------------------------- startup

// One companion per machine: a second launch (Start Menu / app grid / the
// autostart entry while it's already running) just raises the window instead
// of adding a second tray icon and a second update timer.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const cfg = loadConfig()
    if (cfg.installed) openApp(); else openSetup()
  })

  app.whenReady().then(async () => {
    installAppMenu()
    // Tray creation can fail on a bare Linux session with no status-notifier
    // host; the app menu covers that, so don't let it take the app down.
    try {
      tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png')))
      await refreshTray()
      setInterval(refreshTray, 60_000)
    } catch (err) {
      console.error('tray unavailable:', err)
    }

    const cfg = loadConfig()
    if (!cfg.installed) openSetup()
    else {
      // Bring the stack up (no-op if already running) and open the app.
      dockerCompose(cfg, ['up', '-d']).then(refreshTray)
      if (!START_HIDDEN) openApp()
    }

    // Daily auto-update: git pull + rebuild, only when it actually changed.
    setInterval(async () => {
      const c = loadConfig()
      if (!c.installed || c.autoUpdate === false) return
      await stack.run('git', ['fetch'], { cwd: c.repoDir })
      const behind = await stack.run('git', ['rev-list', '--count', 'HEAD..@{u}'], { cwd: c.repoDir })
      if (behind.ok && parseInt(behind.stdout.trim(), 10) > 0) {
        await stack.installOrUpdate(c, () => { }, saveConfig)
        refreshTray()
      }
    }, 24 * 3600 * 1000)
  })
}

// Tray app: closing windows must not quit; the stack keeps serving other
// devices (that is the whole point of a backup node).
app.on('window-all-closed', (e) => e?.preventDefault?.())
