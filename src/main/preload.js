'use strict'
const { contextBridge, ipcRenderer } = require('electron')

/**
 * 渲染进程与主进程之间唯一的通道。
 * 只暴露具名方法，渲染进程拿不到任何 Node 能力。
 */
contextBridge.exposeInMainWorld('autoed', {
  probe: () => ipcRenderer.invoke('env:probe'),
  buildPlan: (payload) => ipcRenderer.invoke('plan:build', payload),
  exportPlan: (plan) => ipcRenderer.invoke('plan:export', plan),
  startInstall: (payload) => ipcRenderer.invoke('install:start', payload),

  // 路径与诊断
  validatePath: (path) => ipcRenderer.invoke('path:validate', { path }),
  pickPath: (title) => ipcRenderer.invoke('path:pick', { title }),
  getStatus: (installRoot) => ipcRenderer.invoke('status:get', { installRoot }),
  migrate: (payload) => ipcRenderer.invoke('migrate:start', payload),
  uninstall: (payload) => ipcRenderer.invoke('uninstall:start', payload),

  // 手动安装（VS Code）
  openManualUrl: (url) => ipcRenderer.invoke('manual:open', { url }),
  // 打开外部链接（主进程有域名白名单）
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', { url }),
  importManual: (payload) => ipcRenderer.invoke('manual:import', payload),

  // 可直装软件
  appCatalog: () => ipcRenderer.invoke('apps:catalog'),
  appVersions: (appId) => ipcRenderer.invoke('apps:versions', { appId }),
  installApp: (payload) => ipcRenderer.invoke('apps:install', payload),
  onAppProgress: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('apps:progress', handler)
    return () => ipcRenderer.removeListener('apps:progress', handler)
  },

  // 本地设置（是否已读注意事项）
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),

  // 界面语言词典
  getI18n: () => ipcRenderer.invoke('i18n:get'),

  // 内置命令行 / 监控
  consoleList: () => ipcRenderer.invoke('console:list'),
  consoleRun: (payload) => ipcRenderer.invoke('console:run', payload),
  consoleKill: () => ipcRenderer.invoke('console:kill'),
  consoleClear: () => ipcRenderer.invoke('console:clear'),
  onConsoleLines: (callback) => {
    const handler = (_event, batch) => callback(batch)
    ipcRenderer.on('console:lines', handler)
    return () => ipcRenderer.removeListener('console:lines', handler)
  },
  monitorSample: () => ipcRenderer.invoke('monitor:sample'),
  // 依赖体检
  depsPythons: () => ipcRenderer.invoke('deps:pythons'),
  depsJetbrains: () => ipcRenderer.invoke('deps:jetbrains'),
  depsPickFolder: () => ipcRenderer.invoke('deps:pickFolder'),
  depsPickPython: () => ipcRenderer.invoke('deps:pickPython'),
  depsTestNotify: (payload) => ipcRenderer.invoke('deps:testNotify', payload),
  depsInstallConsole: (payload) => ipcRenderer.invoke('deps:installConsole', payload),
  depsLastMissing: () => ipcRenderer.invoke('deps:lastMissing'),
  daemonStatus: () => ipcRenderer.invoke('daemon:status'),
  daemonStart: () => ipcRenderer.invoke('daemon:start'),
  daemonStop: () => ipcRenderer.invoke('daemon:stop'),
  autostartGet: () => ipcRenderer.invoke('autostart:get'),
  autostartSet: (enabled) => ipcRenderer.invoke('autostart:set', { enabled }),
  depsLastPrompt: () => ipcRenderer.invoke('deps:lastPrompt'),
  onDepsPrompt: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('deps:prompt', handler)
    return () => ipcRenderer.removeListener('deps:prompt', handler)
  },
  onDepsAutoinstall: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('deps:autoinstall', handler)
    return () => ipcRenderer.removeListener('deps:autoinstall', handler)
  },
  onDepsInstalled: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('deps:installed', handler)
    return () => ipcRenderer.removeListener('deps:installed', handler)
  },
  onDepsMissing: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('deps:missing', handler)
    return () => ipcRenderer.removeListener('deps:missing', handler)
  },
  onDepsFocus: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('deps:focus', handler)
    return () => ipcRenderer.removeListener('deps:focus', handler)
  },
  depsScan: (payload) => ipcRenderer.invoke('deps:scan', payload),
  depsInstall: (payload) => ipcRenderer.invoke('deps:install', payload),
  depsWatch: (payload) => ipcRenderer.invoke('deps:watch', payload),
  depsWatched: () => ipcRenderer.invoke('deps:watched'),
  onDepsChanged: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('deps:changed', handler)
    return () => ipcRenderer.removeListener('deps:changed', handler)
  },

  // 任务表
  tasksList: () => ipcRenderer.invoke('tasks:list'),
  tasksClear: () => ipcRenderer.invoke('tasks:clear'),
  onTasksUpdate: (callback) => {
    const handler = (_event, list) => callback(list)
    ipcRenderer.on('tasks:update', handler)
    return () => ipcRenderer.removeListener('tasks:update', handler)
  },
  // 模型库
  modelsCatalog: (installRoot) => ipcRenderer.invoke('models:catalog', { installRoot }),
  modelsInstall: (payload) => ipcRenderer.invoke('models:install', payload),
  modelsImport: (payload) => ipcRenderer.invoke('models:import', payload),
  modelsRemove: (payload) => ipcRenderer.invoke('models:remove', payload),
  modelsOpenPage: (id) => ipcRenderer.invoke('models:openPage', { id }),
  modelsReveal: (payload) => ipcRenderer.invoke('models:reveal', payload),
  onModelsProgress: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('models:progress', handler)
    return () => ipcRenderer.removeListener('models:progress', handler)
  },

  // 面板独立窗口与跨窗口同步
  detachPanel: (payload) => ipcRenderer.invoke('panel:detach', payload),
  syncGet: () => ipcRenderer.invoke('sync:get'),
  syncSet: (patch) => ipcRenderer.send('sync:set', patch),
  onSyncChanged: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('sync:changed', handler)
    return () => ipcRenderer.removeListener('sync:changed', handler)
  },
  reinstall: (payload) => ipcRenderer.invoke('diag:reinstall', payload),
  prioritize: (payload) => ipcRenderer.invoke('diag:prioritize', payload),
  resolution: (installRoot) => ipcRenderer.invoke('diag:resolution', { installRoot }),
  fixResolution: (payload) => ipcRenderer.invoke('diag:fixResolution', payload),
  syncAction: (action) => ipcRenderer.send('sync:action', action),
  onSyncAction: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('sync:action', handler)
    return () => ipcRenderer.removeListener('sync:action', handler)
  },

  // 高级：网络 / 日志 / 环境锁
  advancedState: () => ipcRenderer.invoke('advanced:state'),
  setProxy: (proxy) => ipcRenderer.invoke('advanced:setProxy', { proxy }),
  exportLog: () => ipcRenderer.invoke('advanced:exportLog'),
  parseLog: () => ipcRenderer.invoke('advanced:parseLog'),
  exportLock: (installRoot) => ipcRenderer.invoke('advanced:exportLock', { installRoot }),
  readLock: (path) => ipcRenderer.invoke('advanced:readLock', { path }),
  planFromLock: (payload) => ipcRenderer.invoke('advanced:planFromLock', payload),

  // 自动更新
  updateState: () => ipcRenderer.invoke('update:state'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateState: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('update:state', handler)
    return () => ipcRenderer.removeListener('update:state', handler)
  },

  onInstallProgress: (callback) => {
    const handler = (_event, data) => callback(data)
    ipcRenderer.on('install:progress', handler)
    return () => ipcRenderer.removeListener('install:progress', handler)
  },
  notifyReady: () => ipcRenderer.send('ui:ready')
})
