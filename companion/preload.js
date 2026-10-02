const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('companion', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (cfg) => ipcRenderer.invoke('config:save', cfg),
  setAutostart: (enabled) => ipcRenderer.invoke('autostart:set', enabled),
  checkTools: () => ipcRenderer.invoke('tools:check'),
  stackStatus: () => ipcRenderer.invoke('stack:status'),
  install: () => ipcRenderer.invoke('stack:install'),
  start: () => ipcRenderer.invoke('stack:start'),
  stop: () => ipcRenderer.invoke('stack:stop'),
  installMirror: (payload) => ipcRenderer.invoke('mirror:install', payload),
  generateToken: () => ipcRenderer.invoke('token:generate'),
  testHost: (payload) => ipcRenderer.invoke('host:test', payload),
  changeRole: (payload) => ipcRenderer.invoke('role:change', payload),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  applyUpdate: () => ipcRenderer.invoke('update:apply'),
  openRelease: (url) => ipcRenderer.invoke('open:release', url),
  openApp: () => ipcRenderer.invoke('open:app'),
  pickDir: () => ipcRenderer.invoke('pick:dir'),
  onLog: (fn) => ipcRenderer.on('log', (_e, m) => fn(m)),
})
