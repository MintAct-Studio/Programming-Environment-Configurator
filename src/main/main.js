'use strict'
const { app, BrowserWindow, ipcMain, dialog, shell, session, Notification, screen } = require('electron')
const { autoUpdater } = require('electron-updater')
const path = require('node:path')
const fs = require('node:fs/promises')
const fss = require('node:fs')
const os = require('node:os')
const { spawn } = require('node:child_process')

const { probePermission } = require('../core/permission')
const { probeHardware } = require('../core/hardware')
const { installPlan, importManualComponent } = require('../core/installer')
const { buildPlan, getScenarios, getComponent } = require('../core/recommend')
const { migrateComponent, buildStatusReport } = require('../core/migrate')
const { uninstallComponent, planUninstall } = require('../core/uninstall')
const { validateTarget, probeWritable } = require('../core/validate')
const { catalog: appCatalog, listVersions: listAppVersions, installApp } = require('../core/apps')
const {
  catalog: modelsCatalog,
  install: modelsInstall,
  importLocal: modelsImport,
  remove: modelsRemove,
  pathOf: modelsPathOf
} = require('../core/models')
const http = require('../core/http')
const logger = require('../core/logger')
const lockfile = require('../core/lockfile')
const tasks = require('../core/tasks')
const consoleCore = require('../core/console')
const monitor = require('../core/monitor')
const deps = require('../core/deps')
const { parse: parseLog } = require('../core/logparse')
const { loadState } = require('../core/state')
const { pickInstallRoot } = require('../core/drive')

// Windows 上系统通知靠 AppUserModelId 归属到应用，必须在建窗口前设好
app.setAppUserModelId('org.modelenv.app')

// 系统通知里的按钮靠自定义协议回调进来
try {
  if (!app.isPackaged) {
    app.setAsDefaultProtocolClient('modelenv', process.execPath, [path.resolve(app.getAppPath())])
  } else {
    app.setAsDefaultProtocolClient('modelenv')
  }
} catch {
  /* 注册失败不影响主流程 */
}
const { verify: watermarkVerify } = require('../core/watermark')

/**
 * 显示名。exe 名、appId、%APPDATA%\autoed、默认环境目录都保持 AutoED 不变——
 * 改这些会让老用户的设置、PATH 记录、已装组件全部失联。
 */
const DISPLAY_NAME = {
  zh: '模型环境控制器',
  en: 'Model Environment Controller',
  ja: 'モデル環境コントローラー',
  ko: '모델 환경 컨트롤러',
  ru: 'Контроллер окружений моделей',
  fr: "Contrôleur d'environnements de modèles"
}

/** 支持的界面语言（默认英语） */
const DEFAULT_LOCALE = 'en'
const SUPPORTED_LOCALES = ['en', 'zh', 'ja', 'ru', 'ko', 'fr']

/** 最近一次探测结果：主进程缓存，避免每改一次选项就重新查一遍系统 */
let envCache = null
let mainWindow = null

/** 界面完成首次渲染的信号（截图/自动化用），由 preload 的 notifyReady 触发 */
let markUiReady
const uiReady = new Promise((resolve) => { markUiReady = resolve })

/** 同一时间只允许一个安装任务 */
let installRunning = false

/** 跨窗口共享的状态快照（主窗口负责写入，其它窗口只读） */
const syncState = {
  selection: [],
  installRoot: pickInstallRoot(),
  plan: null,
  status: null
}

/** 启动画面窗口（截图模式下不创建） */
let splashWindow = null

function setSplashStage(stage) {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.executeJavaScript(`window.splash.setStage(${JSON.stringify(stage)})`).catch(() => {})
  }
}

async function createSplash() {
  // 启动画面要「盖住整个 app 窗口」：与主窗口同尺寸、同位置，
  // 淡出后露出下面已经渲染好的主界面。
  const bounds =
    mainWindow && !mainWindow.isDestroyed()
      ? mainWindow.getBounds()
      : null

  // 每句轮换：把上次用过的下标和一个随机种子交给渲染进程，保证不连着重复
  const settings = await readSettings().catch(() => ({}))
  const query = { seed: String(Math.floor(Math.random() * 1e6)) }
  if (Number.isFinite(settings.lastSplashIndex)) query.last = String(settings.lastSplashIndex)

  const forced = process.argv.find((a) => a.startsWith('--splash-quote='))
  if (forced) query.index = forced.slice('--splash-quote='.length)

  splashWindow = new BrowserWindow({
    ...(bounds ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } : { width: 1120, height: 800 }),
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#00000000',
    title: 'AutoED',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  })

  splashWindow.loadFile(path.join(__dirname, '../renderer/splash.html'), { query })
  splashWindow.once('ready-to-show', async () => {
    if (!splashWindow || splashWindow.isDestroyed()) return
    splashWindow.show()
    // 记住这一句，下次换别的
    try {
      const idx = await splashWindow.webContents.executeJavaScript('window.splash.getIndex()')
      if (Number.isFinite(idx)) {
        const next = { ...(await readSettings()), lastSplashIndex: idx }
        await writeSettings(next)
      }
    } catch {
      /* 取不到就算了，不影响启动 */
    }
  })
}

function closeSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close()
  splashWindow = null
}

/* ---------- 自动更新（方案 A：NSIS + electron-updater，手动触发下载） ---------- */

let updateState = { status: 'idle', version: '', percent: 0, error: '', currentVersion: '' }

function broadcastUpdate(patch = {}) {
  updateState = { ...updateState, ...patch }
  mainWindow?.webContents.send('update:state', updateState)
}

function setupUpdater() {
  updateState.currentVersion = app.getVersion()

  // 开发用：--force-update=0.1.1 直接伪造"有更新"状态，用于验证界面
  const forced = process.argv.find((a) => a.startsWith('--force-update='))
  if (forced) {
    broadcastUpdate({ status: 'available', version: forced.slice('--force-update='.length) })
    return
  }

  // 便携版没法替换运行中的自身，electron-updater 不支持这种形态
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    updateState.status = 'unsupported'
    return
  }
  // 开发模式没有 app-update.yml，直接跳过
  if (!app.isPackaged) {
    updateState.status = 'dev'
    return
  }

  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false

  autoUpdater.on('checking-for-update', () => broadcastUpdate({ status: 'checking' }))
  autoUpdater.on('update-available', (info) =>
    broadcastUpdate({ status: 'available', version: info.version, notes: info.releaseNotes || '' })
  )
  autoUpdater.on('update-not-available', () => broadcastUpdate({ status: 'none' }))
  autoUpdater.on('download-progress', (p) => broadcastUpdate({ status: 'downloading', percent: Math.round(p.percent) }))
  autoUpdater.on('update-downloaded', (info) => broadcastUpdate({ status: 'ready', version: info.version, percent: 100 }))
  autoUpdater.on('error', (err) => broadcastUpdate({ status: 'error', error: String(err?.message || err) }))

  // 每次启动检查一次；延后几秒，避免和硬件探测抢资源
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch((err) => broadcastUpdate({ status: 'error', error: String(err?.message || err) }))
  }, 6000)
}

/* ---------- 本地设置（记录"注意事项是否已读"这类状态） ---------- */

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json')

/**
 * 从旧版 AutoED 迁移设置。
 * 0.11.0 起 productName 改为 ModelEnv，userData 目录随之从 %APPDATA%\autoed
 * 变成 %APPDATA%\modelenv。新目录里没有设置时，把旧的一份搬过来，
 * 这样安装目录、语言、教程状态都不会丢。
 */
async function migrateLegacySettings() {
  try {
    const next = settingsPath()
    const exists = await fs.stat(next).then(() => true).catch(() => false)
    if (exists) return

    const legacyDir = path.join(path.dirname(app.getPath('userData')), 'autoed')
    const legacy = path.join(legacyDir, 'settings.json')
    const raw = await fs.readFile(legacy, 'utf8').catch(() => null)
    if (!raw) return

    await fs.mkdir(path.dirname(next), { recursive: true })
    await fs.writeFile(next, raw, 'utf8')
    logger.info('migrate', `设置已从 ${legacy} 迁移到 ${next}`)
  } catch (err) {
    logger.warn('migrate', `设置迁移失败：${err.message}`)
  }
}

async function readSettings() {
  try {
    const raw = await fs.readFile(settingsPath(), 'utf8')
    // 外部工具（记事本、PowerShell 的 UTF8 编码）可能会写入 BOM，
    // 直接 JSON.parse 会抛错并让所有设置退回默认值，这里先去掉
    return JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    return {}
  }
}

async function writeSettings(next) {
  await fs.mkdir(path.dirname(settingsPath()), { recursive: true })
  await fs.writeFile(settingsPath(), JSON.stringify(next, null, 2), 'utf8')
}

/** 窗口标题按界面语言取显示名 */
async function appWindowTitle() {
  try {
    const s = await readSettings()
    const lang = SUPPORTED_LOCALES.includes(s.locale) ? s.locale : DEFAULT_LOCALE
    return DISPLAY_NAME[lang] || DISPLAY_NAME[DEFAULT_LOCALE]
  } catch {
    return DISPLAY_NAME[DEFAULT_LOCALE]
  }
}

/**
 * 应用代理设置。
 * 两边都要设：session 影响渲染进程与 net.fetch，http 模块让 Node 侧的请求也跟上。
 */
async function applyProxySettings(rules) {
  const proxy = String(rules || '').trim()
  http.setProxy(proxy)
  try {
    if (proxy) {
      await session.defaultSession.setProxy({ proxyRules: proxy })
      logger.info('net', `代理已设置：${proxy}`)
    } else {
      await session.defaultSession.setProxy({ mode: 'system' })
      logger.info('net', '代理：跟随系统')
    }
  } catch (err) {
    logger.error('net', `代理设置失败：${err.message}`)
  }
  return proxy
}

/* ---------- 面板独立窗口 ---------- */

const PANEL_TITLES = {
  hw: '设备信息',
  scenarios: '你要做什么',
  plan: '推荐方案',
  support: '助力发电',
  diag: '诊断'
}

const panelWindows = new Map()

/** 广播给所有窗口（主窗口 + 已拖出的面板窗口） */
function broadcast(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload)
  }
}

function createPanelWindow(panel, pos) {
  const key = String(panel || '')
  if (!PANEL_TITLES[key]) return null

  const existing = panelWindows.get(key)
  if (existing && !existing.isDestroyed()) {
    existing.focus()
    return existing
  }

  const wide = key === 'diag' || key === 'plan'
  const win = new BrowserWindow({
    width: wide ? 900 : 720,
    height: wide ? 740 : 660,
    minWidth: 480,
    minHeight: 360,
    x: pos?.x,
    y: pos?.y,
    backgroundColor: '#0d1017',
    show: false,
    title: `AutoED · ${PANEL_TITLES[key]}`,
    autoHideMenuBar: true,
    icon: path.join(__dirname, '../../assets/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  win.loadFile(path.join(__dirname, '../renderer/index.html'), { query: { detached: key } })
  if (process.argv.includes('--debug-renderer')) {
    win.webContents.on('console-message', (_e, level, message, line, source) => {
      console.log(`[renderer:${key}] ${message} (${source}:${line})`)
    })
    win.webContents.on('did-fail-load', (_e, code, desc) => {
      console.log(`[renderer:${key}] did-fail-load ${code} ${desc}`)
    })
  }
  win.once('ready-to-show', () => {
    // 按窗口实际尺寸贴到工作区右下角，避免 DPI 换算把窗口推出屏幕
    try {
      const area = screen.getPrimaryDisplay().workArea
      const b = win.getBounds()
      win.setBounds({
        x: Math.round(area.x + area.width - b.width - 14),
        y: Math.round(area.y + area.height - b.height - 14),
        width: b.width,
        height: b.height
      })
    } catch {
      /* 定位失败就用默认位置 */
    }
    win.show()
  })
  win.on('closed', () => panelWindows.delete(key))
  panelWindows.set(key, win)
  logger.info('ui', `打开独立窗口：${PANEL_TITLES[key]}`)
  return win
}

/**
 * 水印校验失败时的锁定窗口：只有一个退出按钮，主界面完全不创建。
 */
/**
 * 开机自启。
 * Windows 下用登录项（HKCU，不需要管理员）；打包后指向 ModelEnv.exe，
 * 开发时指向 electron.exe 并带上项目路径。
 */
async function applyAutostart(enabled) {
  try {
    if (process.platform !== 'win32') return { ok: false, reason: 'unsupported' }
    if (enabled) {
      await installWatchTask()
      // 登录项负责"登录后立刻跑"，计划任务负责"死了 5 分钟内拉回"；
      // 守护进程自身幂等，多启动一次会自己退出，不会重复提醒
      try {
        app.setLoginItemSettings({
          openAtLogin: true,
          path: process.execPath,
          args: app.isPackaged ? ['--watch-daemon'] : [path.resolve(app.getAppPath()), '--watch-daemon']
        })
      } catch {
        /* ignore */
      }
    } else {
      await removeWatchTask()
      try {
        app.setLoginItemSettings({ openAtLogin: false })
      } catch {
        /* ignore */
      }
    }
    const exists = await watchTaskExists()
    logger.info('autostart', `后台监视自启 ${enabled ? '开启' : '关闭'}（计划任务 ${exists ? '存在' : '不存在'}）`)
    return { ok: true, enabled: exists }
  } catch (err) {
    logger.warn('autostart', `设置失败：${err.message}`)
    return { ok: false, reason: err.message }
  }
}
/**
 * 发一条 Windows 系统通知（右下角横幅 + 通知中心）。
 * 用户点横幅时把主窗口拉到前台，并打开对应的依赖面板。
 */
function systemNotify({ title, body, onClick }) {
  try {
    if (!Notification.isSupported()) {
      logger.warn('notify', '系统不支持通知')
      return { ok: false, reason: 'unsupported' }
    }
    const n = new Notification({
      title,
      body,
      silent: false,
      timeoutType: 'default'
    })
    n.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
        mainWindow.focus()
      }
      if (typeof onClick === 'function') onClick()
    })
    n.show()
    logger.info('notify', `已发送系统通知：${title}`)
    return { ok: true }
  } catch (err) {
    logger.warn('notify', `通知失败：${err.message}`)
    return { ok: false, reason: err.message }
  }
}
function createLockWindow(reason) {
  const win = new BrowserWindow({
    width: 700,
    height: 500,
    frame: false,
    resizable: false,
    center: true,
    backgroundColor: '#0b0f17',
    title: '模型环境控制器',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  })
  win.setMenuBarVisibility(false)
  win.loadFile(path.join(__dirname, '../renderer/locked.html'), { query: { reason: String(reason || '未知原因') } })
  win.on('closed', () => app.quit())

  // 开发用：--screenshot=<路径> 时把锁定窗口截下来再退出
  const shotArg = process.argv.find((a) => a.startsWith('--screenshot='))
  if (shotArg) {
    const target = shotArg.slice('--screenshot='.length)
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1200))
      try {
        const image = await win.webContents.capturePage()
        await fs.writeFile(target, image.toPNG())
        console.log(`lock screenshot saved: ${target}`)
      } catch (err) {
        console.error('lock screenshot failed', err)
      }
      app.quit()
    })
  }
}

function createWindow() {
  const shotMode = process.argv.some((a) => a.startsWith('--screenshot='))

  mainWindow = new BrowserWindow({
    width: 1120,
    height: 800,
    minWidth: 920,
    minHeight: 640,
    backgroundColor: '#0d1017',
    show: false,
    title: DISPLAY_NAME[DEFAULT_LOCALE],
    autoHideMenuBar: true,
    icon: path.join(__dirname, '../../assets/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // 安全基线：渲染进程拿不到 Node，所有系统操作只能通过 preload 暴露的白名单接口
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  mainWindow.once('ready-to-show', () => {
    // 截图模式立刻显示；正常启动时等界面渲染完（期间由启动画面顶着）
    if (shotMode) {      mainWindow.show()
    } else {
      let shown = false
      const reveal = () => {
        if (shown || !mainWindow || mainWindow.isDestroyed()) return
        shown = true
        // 先让主界面在下面亮出来，再让启动画面的黑幕淡出，形成"黑幕化开、露出主页"的效果
        mainWindow.show()
        if (splashWindow && !splashWindow.isDestroyed()) {
          splashWindow.webContents.executeJavaScript('window.splash.fadeOut()').catch(() => {})
          setTimeout(closeSplash, 640) // 略大于 0.55s 的淡出时长
        } else {
          closeSplash()
        }
      }
      uiReady.then(reveal)
      setTimeout(reveal, 25000) // 界面异常时兜底，绝不把用户永久卡在启动画面
    }
  })
  // 标题按界面语言取显示名（createWindow 是同步的，这里异步补一次）
  appWindowTitle().then((t) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(t)
  })

  // --demo=ai,cpp 会在界面加载后自动勾选这些方向，方便截图与演示
  const demoArg = process.argv.find((a) => a.startsWith('--demo='))
  const query = {}
  if (demoArg) query.demo = demoArg.slice('--demo='.length)
  if (process.argv.includes('--auto-install')) query.install = '1'
  if (process.argv.includes('--show-locations')) query.locations = '1'
  if (process.argv.includes('--show-diag')) query.diag = '1'
  if (process.argv.includes('--show-software')) query.software = '1'
  if (process.argv.includes('--show-models')) query.models = '1'
  if (process.argv.includes('--show-deps')) query.deps = '1'
  if (process.argv.includes('--show-console')) query.console = '1'
  if (process.argv.includes('--toast-demo')) query.toastdemo = '1'
  const conCmdArg = process.argv.find((a) => a.startsWith('--console-cmd='))
  if (conCmdArg) query.concmd = conCmdArg.slice('--console-cmd='.length)
  const depsFolderArg = process.argv.find((a) => a.startsWith('--deps-folder='))
  if (depsFolderArg) query.depsfolder = depsFolderArg.slice('--deps-folder='.length)
  if (process.argv.includes('--show-advanced')) query.advanced = '1'
  const lockArg = process.argv.find((a) => a.startsWith('--demo-lock='))
  if (lockArg) query.lock = lockArg.slice('--demo-lock='.length)
  // 开发用：--install-one=ninja 只装一个小组件，用于截取真实安装进度
  const installOneArg = process.argv.find((a) => a.startsWith('--install-one='))
  if (installOneArg) query.installone = installOneArg.slice('--install-one='.length)
  if (process.argv.includes('--show-tutorial')) query.tutorial = '1'
  if (process.argv.includes('--no-tutorial')) query.tutorial = '0'
  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'), Object.keys(query).length ? { query } : undefined)

  // 开发用：--screenshot=<路径> 会在页面渲染完成后截图并退出，
  // 用于在无人工介入的情况下验证界面。生产构建下不会触发。
  const shotArg = process.argv.find((a) => a.startsWith('--screenshot='))
  if (shotArg) {
    const target = shotArg.slice('--screenshot='.length)
    mainWindow.webContents.once('did-finish-load', async () => {
      // 等界面真正渲染完（硬件探测耗时波动，不能用固定延时）
      // 兜底超时给到 30 分钟：--auto-install 模式下要等整轮安装结束
      await Promise.race([uiReady, new Promise((r) => setTimeout(r, 30 * 60 * 1000))])
      await new Promise((r) => setTimeout(r, 800))

      // 轮询等界面真正渲染出内容（硬件卡片与场景按钮），避免抓到首帧骨架屏
      for (let i = 0; i < 40; i++) {
        const ready = await mainWindow.webContents
          .executeJavaScript("!!document.querySelector('.hw-card__value') && document.querySelectorAll('.scenario').length > 0")
          .catch(() => false)
        if (ready) break
        await new Promise((r) => setTimeout(r, 250))
      }
      // --wait-update：等更新检查有结果再截图（验证更新功能时用）
      if (process.argv.includes('--wait-update')) {
        for (let i = 0; i < 60; i++) {
          if (['available', 'ready', 'none', 'error', 'unsupported', 'dev'].includes(updateState.status)) break
          await new Promise((r) => setTimeout(r, 500))
        }
        await new Promise((r) => setTimeout(r, 600))
      }

      // --scroll=bottom：截图前滚到页面底部，用于展示方案表
      if (process.argv.includes('--scroll=bottom')) {
        await mainWindow.webContents.executeJavaScript(
          "document.querySelector('main').scrollTop = document.querySelector('main').scrollHeight"
        )
        await new Promise((r) => setTimeout(r, 700))
      }
      // 强制重绘后再截图，避免抓到窗口首帧（安装版上尤其明显）
      mainWindow.webContents.invalidate?.()
      // --shot-scroll=<选择器>：把指定元素滚到可视区再截（验证长面板/长列表时用）
      const shotScroll = process.argv.find((a) => a.startsWith('--shot-scroll='))
      if (shotScroll) {
        const sel = shotScroll.slice('--shot-scroll='.length)
        await mainWindow.webContents
          .executeJavaScript(
            `(() => {
              const n = document.querySelector(${JSON.stringify(sel)})
              if (!n) return false
              // 元素本身可能是滚动容器（如弹层 body），先把它滚到底
              if (n.scrollHeight > n.clientHeight) n.scrollTop = n.scrollHeight
              n.scrollIntoView({ block: 'end' })
              return true
            })()`
          )
          .catch(() => {})
        await new Promise((r) => setTimeout(r, 500))
      }
      // --shot-delay=<ms>：截图前额外等待，用来抓"安装进行中"这类过程画面
      const delayArg = process.argv.find((a) => a.startsWith('--shot-delay='))
      const extraDelay = delayArg ? Math.max(0, Number(delayArg.slice('--shot-delay='.length)) || 0) : 0
      await new Promise((r) => setTimeout(r, 1200 + extraDelay))

      // --dump-text=<file>：把页面上仍是中文的可见文本导出来，用来检查翻译覆盖率
      const dumpArg = process.argv.find((a) => a.startsWith('--dump-text='))
      if (dumpArg) {
        try {
          const script = `(() => {
            const seen = new Set()
            const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
            let n
            while ((n = w.nextNode())) {
              const t = (n.nodeValue || '').trim()
              if (!t || !/[\\u4e00-\\u9fff]/.test(t)) continue
              const el = n.parentElement
              if (!el || el.offsetParent === null) continue
              seen.add(t)
            }
            return [...seen]
          })()`
          const left = await mainWindow.webContents.executeJavaScript(script)
          await fs.writeFile(dumpArg.slice('--dump-text='.length), JSON.stringify(left, null, 2), 'utf8')
          console.log(`chinese-left: ${left.length}`)
        } catch (err) {
          console.error('dump-text failed', err)
        }
      }

      try {
        const image = await mainWindow.webContents.capturePage()
        await fs.writeFile(target, image.toPNG())
        console.log(`screenshot saved: ${target}`)
      } catch (err) {
        console.error('screenshot failed', err)
      }
      app.quit()
    })
  }

  // 外链一律交给系统浏览器，不在应用内打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
}



/* ---------------- 计划任务式自启（崩溃自动拉回） ---------------- */

const WATCH_TASK = 'ModelEnvWatch'

/**
 * 用计划任务代替登录项：
 *  - 登录时启动
 *  - 之后每 5 分钟检查一次，进程不在了就拉起来
 *  - 已在运行时忽略新实例（IgnoreNew）
 * 全部在当前用户下完成，不需要管理员。
 */
function installWatchTask() {
  return new Promise((resolve) => {
    try {
      const args = app.isPackaged ? '--watch-daemon' : `"${path.resolve(app.getAppPath())}" --watch-daemon`
      const tr = `"${process.execPath}" ${args}`

      // 复制一份到任务计划目录，避免依赖当前会话路径
      const child = spawn('schtasks', ['/Create', '/TN', WATCH_TASK, '/TR', tr, '/SC', 'MINUTE', '/MO', '5', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      })
      child.on('exit', (code) => {
        logger.info('autostart', `计划任务安装 ${code === 0 ? '成功' : '失败(' + code + ')'}`)
        resolve({ ok: code === 0 })
      })
      child.on('error', () => resolve({ ok: false }))
    } catch (err) {
      logger.warn('autostart', `计划任务安装失败：${err.message}`)
      resolve({ ok: false })
    }
  })
}
function removeWatchTask() {
  return new Promise((resolve) => {
    const child = spawn('schtasks', ['/Delete', '/TN', WATCH_TASK, '/F'], { windowsHide: true, stdio: 'ignore' })
    child.on('exit', () => {
      logger.info('autostart', '计划任务已移除')
      resolve({ ok: true })
    })
    child.on('error', () => resolve({ ok: false }))
  })
}

/** 查询计划任务是否存在 */
function watchTaskExists() {
  return new Promise((resolve) => {
    const child = spawn('schtasks', ['/Query', '/TN', WATCH_TASK], { windowsHide: true, stdio: 'ignore' })
    child.on('exit', (code) => resolve(code === 0))
    child.on('error', () => resolve(false))
  })
}
/* ---------------- 常驻监视守护进程（无界面） ---------------- */

const DAEMON_PID = path.join(os.tmpdir(), 'modelenv-daemon.pid')
// 启动时缓存，退出钩子里不能再异步读设置（进程会先退出）
let autostartEnabled = true


/** 桌面右下角的小提示窗口（系统通知不可用时的兜底） */
function showMiniPrompt({ title, body }) {
  try {
    const win = new BrowserWindow({
      width: 400,
      height: 176,
      frame: false,
      transparent: true,
      resizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'scan-preload.js'),
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    win.setAlwaysOnTop(true, 'screen-saver')
    win.loadFile(path.join(__dirname, '../renderer/scan.html'), { query: { title, text: body } })
    win.once('ready-to-show', () => {
      try {
        const area = screen.getPrimaryDisplay().workArea
        const b = win.getBounds()
        win.setBounds({
          x: Math.round(area.x + area.width - b.width - 14),
          y: Math.round(area.y + area.height - b.height - 14),
          width: b.width,
          height: b.height
        })
      } catch {
        /* 定位失败用默认位置 */
      }
      win.show()
      setTimeout(() => {
        if (!win.isDestroyed()) win.close()
      }, 20000)
    })
    ipcMain.handle('scan:decide', async (_event, payload = {}) => {
      const action = payload.action
      if (action === 'install') {
        launchFullAppWithInstall(null)
      }
      if (!win.isDestroyed()) win.close()
      return { ok: true }
    })
  } catch (err) {
    logger.warn('daemon', `小窗口显示失败：${err.message}`)
  }
}

/** 守护进程在跑就返回 true，不在就拉起来 */
function daemonAlive() {
  try {
    const pid = Number((fss.readFileSync(DAEMON_PID, 'utf8').split('\n')[0] || '').trim()) || 0
    if (!pid) return 0
    process.kill(pid, 0)
    return pid
  } catch {
    return 0
  }
}

function ensureDaemon() {
  if (process.argv.includes('--watch-daemon')) return true
  if (daemonAlive()) return true
  spawnDaemon()
  return false
}
/** 停掉可能在跑的守护进程（仅用于手动停止/测试） */
function stopDaemon() {
  try {
    const raw = fss.readFileSync(DAEMON_PID, 'utf8').trim()
    const pid = Number(raw)
    if (!pid || pid === process.pid) return
    // 只杀自家进程，防止 PID 被系统回收后误杀
    const child = spawn('taskkill', ['/pid', String(pid), '/f'], { windowsHide: true, stdio: 'ignore' })
    child.on('error', () => {})
    logger.info('daemon', `已停止常驻监视进程 pid=${pid}`)
  } catch {
    /* 没有守护进程 */
  } finally {
    try {
      fss.unlinkSync(DAEMON_PID)
    } catch {
      /* ignore */
    }
  }
}

/** 拉起常驻监视（主程序退出时调用） */
function spawnDaemon() {
  try {
    const args = app.isPackaged
      ? ['--watch-daemon']
      : [path.resolve(app.getAppPath()), '--watch-daemon']
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
    logger.info('daemon', '已拉起常驻监视进程')
  } catch (err) {
    logger.warn('daemon', `拉起守护进程失败：${err.message}`)
  }
}

/**
 * 守护进程主体：常驻、无界面、盯着所有已配置目录。
 * 一旦某个目录里出现新的缺失依赖，就弹系统通知（带安装按钮）。
 */
async function runWatchDaemon() {
  // 守护模式跑在 logger.init 之前，这里自己先初始化一次，否则一条日志都留不下
  logger.init(path.join(pickInstallRoot(), '.autoed', 'logs'))

  // 已有存活实例就退出（计划任务每 5 分钟会调一次，必须幂等）
  const runningPid = daemonAlive()
  if (runningPid && runningPid !== process.pid) {
    logger.info('daemon', `已有守护进程 ${runningPid} 在运行，本实例退出`)
    app.quit()
    return
  }

  // 守护进程必须"活着"：任何未捕获异常都只记录，不退出
  process.on('uncaughtException', (err) => {
    logger.error('daemon', `未捕获异常（已忽略）：${(err && err.stack) || err}`)
  })
  process.on('unhandledRejection', (err) => {
    logger.error('daemon', `未处理的 Promise 拒绝（已忽略）：${(err && err.stack) || err}`)
  })
  fss.writeFileSync(DAEMON_PID, `${process.pid}\n${new Date().toISOString()}\n`, 'utf8')
  logger.info('daemon', `守护进程启动 pid=${process.pid}`)
  app.on('will-quit', () => {
    try {
      fss.unlinkSync(DAEMON_PID)
    } catch {
      /* ignore */
    }
  })

  const settings = await readSettings()
  const explicit = Array.isArray(settings.watchedFolders) ? settings.watchedFolders : []
  const watchGlobal = settings.watchGlobal !== false
  if (!explicit.length && !watchGlobal) {
    logger.info('daemon', '既没有监视目录也没开全局监视，退出')
    app.quit()
    return
  }

  logger.info('daemon', `常驻监视启动（显式 ${explicit.length} 个 · 全局 ${watchGlobal ? '开' : '关'}）`) 

  const active = new Map() // folder -> record
  let initialNotified = 0

  const notifyIfMissing = async (rec) => {
    let result = null
    try {
      result = await deps.scan({
        folder: rec.folder,
        installRoot: rec.installRoot || pickInstallRoot(),
        pythonExe: rec.pythonExe || null
      })
    } catch (err) {
      logger.warn('daemon', `扫描 ${rec.folder} 失败：${err.message}`)
      return
    }

    const missing = result.missingPython || []
    const cmakeMissing = (result.cmake && result.cmake.missing) || []
    if (!missing.length && !cmakeMissing.length) {
      rec.lastKey = ''
      return
    }

    const key = [
      ...missing.map((m) => `pkg:${m.package}`),
      ...cmakeMissing.map((m) => `cmake:${m.name}`)
    ]
      .sort()
      .join('|')
    const now = Date.now()
    if (key === rec.lastKey && now - rec.lastNotifyAt < 60000) return
    rec.lastKey = key
    rec.lastNotifyAt = now

    const s = await readSettings()
    if (s.notifyMissingDeps === false) return

    const names = [...missing.map((m) => m.package), ...cmakeMissing.map((m) => m.name)]
    const total = names.length
    const body = names.slice(0, 4).join('、') + (names.length > 4 ? ' 等' : '')

    // 待安装清单：通知按钮点进来时读
    try {
      fss.writeFileSync(
        DEPS_PAYLOAD,
        JSON.stringify({
          folder: rec.folder,
          pythonExe: rec.pythonExe,
          installRoot: rec.installRoot,
          packages: missing.map((m) => m.package),
          result
        }),
        'utf8'
      )
    } catch {
      /* ignore */
    }

    logger.info('daemon', `发现缺失（${rec.folder}）：${names.join(', ')}`)
    const ok = await showToastWithButtons({
      title: `检测到 ${total} 个依赖未安装`,
      body,
      lang: s.locale
    })
    if (!ok) {
      logger.warn('daemon', '系统通知不可用，改用桌面小窗口')
      showMiniPrompt({ title: `检测到 ${total} 个依赖未安装`, body })
    }
  }

  const attach = (w) => {
    if (active.has(w.folder)) return
    const rec = {
      folder: w.folder,
      pythonExe: w.pythonExe || '',
      installRoot: w.installRoot || pickInstallRoot(),
      lastKey: '',
      lastNotifyAt: 0,
      stop: null
    }
    try {
      rec.stop = deps.watchFolder(w.folder, () => {
        notifyIfMissing(rec)
      })
      active.set(w.folder, rec)

      // 开机时已存在的缺失：靠事件监听抓不到，主动扫一次
      if (typeof initialNotified === 'number' && initialNotified < 3) {
        initialNotified += 1
        setTimeout(() => {
          notifyIfMissing(rec)
        }, 800 + initialNotified * 1200)
      }
    } catch (err) {
      logger.warn('daemon', `监视 ${w.folder} 失败：${err.message}`)
    }
  }

  explicit.forEach(attach)

  const selfRoot = path.resolve(app.getAppPath()).toLowerCase()
  const isSelf = (p) => path.resolve(p).toLowerCase().startsWith(selfRoot)

  /** 全局发现：自动找到项目并挂上监视 */
  const syncGlobal = async () => {
    const s = await readSettings()
    if (s.watchGlobal === false) return
    let list = []
    try {
      const root = (await readSettings()).lastInstallRoot || pickInstallRoot()
      list = await deps.discoverProjects({
        maxDepth: 4,
        maxProjects: 30,
        budgetMs: 8000,
        excludePaths: [root, app.getAppPath()]
      })
    } catch (err) {
      logger.warn('daemon', `全局发现失败：${err.message}`)
      return
    }
    const next = list.filter((p) => !isSelf(p.folder))
    for (const p of next) {
      if (active.has(p.folder)) continue
      attach({ folder: p.folder, pythonExe: p.pythonExe || s.depsPythonExe || '', installRoot: s.lastInstallRoot })
      logger.info('daemon', `自动纳入监视：${p.folder}`)
    }
    // 项目被删掉的，解绑
    for (const [folder, rec] of active) {
      if (explicit.some((w) => w.folder === folder)) continue
      if (!fss.existsSync(folder)) {
        rec.stop()
        active.delete(folder)
      }
    }
  }

  await syncGlobal()
  setInterval(syncGlobal, 45000)

  // 每 10 分钟重建一次监听：休眠唤醒后 Windows 的递归监听偶尔会静默失效
  setInterval(() => {
    const configs = [...active.values()].map((r) => ({
      folder: r.folder,
      pythonExe: r.pythonExe,
      installRoot: r.installRoot
    }))
    for (const [, rec] of active) {
      try {
        if (rec.stop) rec.stop()
      } catch {
        /* ignore */
      }
    }
    active.clear()
    configs.forEach(attach)
    logger.info('daemon', `已重建 ${configs.length} 个目录监听`)
  }, 10 * 60 * 1000)

  // 显式列表变化时对齐（用户手动加的目录）
  setInterval(async () => {
    const s2 = await readSettings()
    const next = Array.isArray(s2.watchedFolders) ? s2.watchedFolders : []
    for (const w of next) attach(w)
  }, 20000)

  // 常驻：不退出
}

/* ---------------- 开机扫描模块（无主界面） ---------------- */

const DEPS_PAYLOAD = path.join(os.tmpdir(), 'modelenv-deps.json')

/**
 * 拉起本体并安装依赖：待装内容写进临时文件，再把完整程序叫起来。
 */
function launchFullAppWithInstall(payload) {
  try {
    fss.writeFileSync(DEPS_PAYLOAD, JSON.stringify(payload || {}), 'utf8')
    const args = app.isPackaged
      ? [`--install-deps=${DEPS_PAYLOAD}`]
      : [path.resolve(app.getAppPath()), `--install-deps=${DEPS_PAYLOAD}`]
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' })
    child.unref()
    logger.info('scan', '已拉起主程序执行安装')
    return true
  } catch (err) {
    logger.error('scan', `拉起主程序失败：${err.message}`)
    return false
  }
}

/** WinRT 系统通知（带「安装依赖项 / 不安装」两个按钮） */
function showToastWithButtons({ title, body, lang }) {
  const isZh = String(lang || '').startsWith('zh')
  const installLabel = isZh ? '安装依赖项' : 'Install dependencies'
  const skipLabel = isZh ? '不安装' : 'Not now'
  const esc = (t) => String(t).replace(/[<&>"]/g, '')
  const xml = `<toast scenario="reminder">
  <visual><binding template="ToastText02">
    <text id="1">${esc(title)}</text>
    <text id="2">${esc(body)}</text>
  </binding></visual>
  <actions>
    <action content="${installLabel}" arguments="modelenv://install" activationType="protocol"/>
    <action content="${skipLabel}" arguments="modelenv://skip" activationType="protocol"/>
  </actions>
</toast>`

  const ps = `
$ErrorActionPreference = 'Stop'
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType=WindowsRuntime] | Out-Null
  $xml = @'
${xml}
'@
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml($xml)
  $toast = New-Object Windows.UI.Notifications.ToastNotification $doc
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('org.modelenv.app').Show($toast)
} catch { }
`
  return new Promise((resolve) => {
    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { windowsHide: true, stdio: 'ignore' }
      )
      child.on('error', () => resolve(false))
      child.on('exit', (code) => {
        logger.info('scan', `系统通知已发出（exit=${code}）`)
        resolve(code === 0)
      })
      setTimeout(() => resolve(true), 4000)
    } catch (err) {
      logger.warn('scan', `系统通知失败：${err.message}`)
      resolve(false)
    }
  })
}

/**
 * 开机入口：只扫描，不建主界面。
 * 有缺失就弹一个桌面右下角的小提示（外加系统通知），
 * 用户点「安装依赖项」才拉起完整程序。
 */
async function runScanOnlyMode() {
  const s = await readSettings()
  const folders = Array.isArray(s.watchedFolders) ? s.watchedFolders : []
  if (!folders.length) {
    app.quit()
    return
  }

  logger.info('scan', `开机扫描模块启动（${folders.length} 个目录）`)

  const hits = []
  for (const w of folders) {
    try {
      const r = await deps.scan({
        folder: w.folder,
        installRoot: w.installRoot || pickInstallRoot(),
        pythonExe: w.pythonExe || null
      })
      const py = (r.missingPython || []).length
      const cm = r.cmake && r.cmake.missing ? r.cmake.missing.length : 0
      if (py || cm) {
        hits.push({ folder: w.folder, pythonExe: w.pythonExe, installRoot: w.installRoot, result: r, py, cm })
      }
    } catch (err) {
      logger.warn('scan', `扫描 ${w.folder} 失败：${err.message}`)
    }
  }

  if (!hits.length) {
    logger.info('scan', '没有缺失，直接退出')
    app.quit()
    return
  }

  const totalPy = hits.reduce((n, h) => n + h.py, 0)
  const totalCm = hits.reduce((n, h) => n + h.cm, 0)
  const packages = [...new Set(hits.flatMap((h) => (h.result.missingPython || []).map((m) => m.package)))]
  const names = [
    ...hits.flatMap((h) => (h.result.missingPython || []).map((m) => m.package)),
    ...hits.flatMap((h) => (h.result.cmake && h.result.cmake.missing ? h.result.cmake.missing.map((m) => m.name) : []))
  ]

  const title = `检测到 ${totalPy + totalCm} 个依赖未安装`
  const body = names.slice(0, 4).join('、') + (names.length > 4 ? ' 等' : '')

  const installPayload = {
    folder: hits[0].folder,
    pythonExe: hits[0].pythonExe,
    installRoot: hits[0].installRoot,
    packages,
    result: hits[0].result
  }

  // 待安装内容落盘：通知按钮点进来时读它
  try {
    fss.writeFileSync(DEPS_PAYLOAD, JSON.stringify(installPayload), 'utf8')
  } catch (err) {
    logger.warn('scan', `写入待安装清单失败：${err.message}`)
  }

  const toastOk = await showToastWithButtons({ title, body, lang: s.locale })

  // 通知发出去了就退出——按钮会通过 modelenv:// 重新拉起程序
  if (toastOk) {
    logger.info('scan', '通知已弹出，扫描模块退出')
    app.quit()
    return
  }

  const win = new BrowserWindow({
    width: 400,
    height: 176,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'scan-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  win.setAlwaysOnTop(true, 'screen-saver')

  win.loadFile(path.join(__dirname, '../renderer/scan.html'), {
    query: { title, text: body, lang: s.locale || 'zh' }
  })
  win.once('ready-to-show', () => {
    // 按窗口实际尺寸贴到工作区右下角，避免 DPI 换算把窗口推出屏幕
    try {
      const area = screen.getPrimaryDisplay().workArea
      const b = win.getBounds()
      win.setBounds({
        x: Math.round(area.x + area.width - b.width - 14),
        y: Math.round(area.y + area.height - b.height - 14),
        width: b.width,
        height: b.height
      })
    } catch {
      /* 定位失败就用默认位置 */
    }
    win.show()
  })

  let decided = false
  ipcMain.handle('scan:decide', async (_event, payload = {}) => {
    if (decided) return { ok: true }
    decided = true
    const action = payload.action
    logger.info('scan', `用户选择：${action}`)

    if (action === 'install') {
      launchFullAppWithInstall(installPayload)
    } else {
      // 记住这次拒绝；下次正常打开程序时还会再问一遍
      await writeSettings({
        ...(await readSettings()),
        depsDismissedAt: new Date().toISOString(),
        depsDismissedKey: names.slice(0, 6).join(',')
      })
    }
    setTimeout(() => app.quit(), 150)
    return { ok: true }
  })

  // 十分钟没人理就自己退，别一直挂在桌面上
  setTimeout(
    () => {
      if (!decided) {
        logger.info('scan', '提示超时，自动关闭')
        app.quit()
      }
    },
    10 * 60 * 1000
  )
}

app.whenReady().then(async () => {
  ipcMain.on('ui:ready', () => markUiReady())

  // 系统通知的按钮通过自定义协议回来
  const protoUrl = process.argv.find((a) => a.startsWith('modelenv://'))
  if (protoUrl && protoUrl.includes('skip')) {
    await writeSettings({
      ...(await readSettings()),
      depsDismissedAt: new Date().toISOString()
    })
    logger.info('scan', '用户在通知里选择不安装')
    app.quit()
    return
  }

  // 常驻监视模式：无界面，开机后一直盯着项目目录
  if (process.argv.includes('--watch-daemon')) {
    await runWatchDaemon()
    return
  }

  // 老的一次性扫描模式（保留给手动调试）
  if (process.argv.includes('--scan-only')) {
    await runScanOnlyMode()
    return
  }

  // 主程序启动时不要停掉守护进程：它要从开机一直活到关机。
  // 主程序这边只保证它活着，不抢它的活。
  ensureDaemon()

  // 更名后 userData 目录变了，先把旧版设置搬过来
  await migrateLegacySettings()

  // 日志与代理：尽早初始化，这样后面的任何失败都有记录
  logger.init(path.join(pickInstallRoot(), '.autoed', 'logs'))
  logger.info('app', `ModelEnv ${app.getVersion()} 启动（${process.platform} ${process.arch}）`)
  readSettings()
    .then(async (s) => {
      // 用户可能把环境装到了别的盘，日志跟着走
      if (s.lastInstallRoot) logger.init(path.join(s.lastInstallRoot, '.autoed', 'logs'))
      await applyProxySettings(s.proxy)
    })
    .catch(() => {})

  // 未捕获异常也写进日志，否则用户导出日志时什么都看不到
  process.on('uncaughtException', (err) => logger.error('crash', err.stack || err.message))
  process.on('unhandledRejection', (err) => logger.error('crash', (err && err.stack) || String(err)))

  // ---- 本地设置 ----
  ipcMain.handle('settings:get', async () => ({
    ...(await readSettings()),
    version: app.getVersion(),
    // 首次启动时界面要显示一个合理的默认安装目录（按盘符探测得出，不写死 D:）
    defaultInstallRoot: pickInstallRoot()
  }))
  // 界面语言：默认英语，可切中文/日语/俄语/韩语/法语
  ipcMain.handle('i18n:get', async () => {
    const s = await readSettings()
    const lang = SUPPORTED_LOCALES.includes(s.locale) ? s.locale : DEFAULT_LOCALE
    const load = async (code) => {
      try {
        return JSON.parse(await fs.readFile(path.join(__dirname, '..', 'i18n', `${code}.json`), 'utf8'))
      } catch (err) {
        logger.warn('i18n', `词典读取失败（${code}）：${err.message}`)
        return null
      }
    }

    // 中文就是源码原文，不需要词典
    if (lang === 'zh') return { lang, dict: {} }

    const dict = await load(lang)
    // 某个语言没翻到的条目，退回英语，而不是显示中文
    const fallback = lang === 'en' ? null : await load('en')
    return { lang, dict: dict || {}, fallback }
  })

  ipcMain.handle('settings:set', async (_event, patch = {}) => {
    const next = { ...(await readSettings()), ...patch }
    await writeSettings(next)
    return next
  })

  ipcMain.handle('env:probe', async () => {
    setSplashStage('probe')
    const [permission, hardware] = await Promise.all([probePermission(), probeHardware()])
    envCache = { permission, hardware }
    setSplashStage('plan')
    return { permission, hardware, scenarios: getScenarios() }
  })

  ipcMain.handle('plan:build', async (_event, payload = {}) => {
    if (!envCache) {
      const [permission, hardware] = await Promise.all([probePermission(), probeHardware()])
      envCache = { permission, hardware }
    }
    return buildPlan({
      scenarioIds: payload.scenarioIds || [],
      installRoot: payload.installRoot || undefined,
      overrides: payload.overrides || {},
      versions: payload.versions || {},
      permission: envCache.permission,
      hardware: envCache.hardware
    })
  })

  ipcMain.handle('plan:export', async (_event, plan) => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出方案',
      defaultPath: path.join(app.getPath('documents'), 'autoed-plan.json'),
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (canceled || !filePath) return { saved: false }
    await fs.writeFile(filePath, JSON.stringify(plan, null, 2), 'utf8')
    return { saved: true, filePath }
  })

  // ---- 自动更新 ----

  ipcMain.handle('update:state', () => updateState)

  ipcMain.handle('update:check', async () => {
    if (updateState.status === 'unsupported' || updateState.status === 'dev') return updateState
    try {
      await autoUpdater.checkForUpdates()
    } catch (err) {
      broadcastUpdate({ status: 'error', error: String(err?.message || err) })
    }
    return updateState
  })

  ipcMain.handle('update:download', async () => {
    if (updateState.status !== 'available') return updateState
    try {
      await autoUpdater.downloadUpdate()
    } catch (err) {
      broadcastUpdate({ status: 'error', error: String(err?.message || err) })
    }
    return updateState
  })

  ipcMain.handle('update:install', async () => {
    if (updateState.status !== 'ready') return { ok: false, error: '更新尚未下载完成' }
    // 安装任务进行中不重启，避免把装了一半的环境留在磁盘上
    if (installRunning) return { ok: false, error: '正在安装组件，完成后再重启更新' }
    setImmediate(() => autoUpdater.quitAndInstall(false, true))
    return { ok: true }
  })

  // ---- 路径校验 / 诊断 / 迁移 ----

  ipcMain.handle('path:validate', async (_event, payload = {}) => {
    const check = validateTarget(payload.path)
    if (!check.ok) return check
    const probe = await probeWritable(payload.path)
    return probe.ok ? check : { ok: false, error: probe.error }
  })

  ipcMain.handle('path:pick', async (_event, payload = {}) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: payload.title || '选择目录',
      properties: ['openDirectory', 'createDirectory']
    })
    return { canceled, path: canceled ? '' : filePaths[0] }
  })

  ipcMain.handle('status:get', async (_event, payload = {}) => {
    const root = String(payload.installRoot || '').trim()
    if (!root) return { installRoot: '', components: [], totalMB: 0 }
    return buildStatusReport({ installRoot: root })
  })

  // ---- 手动安装组件（VS Code）：只提供下载入口与导入 ----

  ipcMain.handle('manual:open', async (_event, payload = {}) => {
    const url = String(payload.url || '')
    if (!/^https:\/\//.test(url)) return { ok: false, error: '只允许打开 https 链接' }
    await shell.openExternal(url)
    return { ok: true }
  })

  // 助力发电等「官方外链」：只放行白名单域名，其余一律拒绝
  const EXTERNAL_ALLOW = ['afdian.com', 'www.afdian.com']

  ipcMain.handle('app:openExternal', async (_event, payload = {}) => {
    let u
    try {
      u = new URL(String(payload.url || ''))
    } catch {
      return { ok: false, error: '链接格式不正确' }
    }
    if (u.protocol !== 'https:') return { ok: false, error: '只允许 https 链接' }
    if (!EXTERNAL_ALLOW.includes(u.hostname)) return { ok: false, error: '该域名不在白名单内' }
    await shell.openExternal(u.toString())
    return { ok: true }
  })

  // ---- 可直装软件：目录 / 版本列表 / 安装 ----
  ipcMain.handle('apps:catalog', async () => appCatalog())
  ipcMain.handle('apps:versions', async (_event, payload = {}) => {
    try {
      const list = await listAppVersions(String(payload.appId || ''), { limit: 8 })
      return { ok: true, versions: list }
    } catch (err) {
      return { ok: false, error: err.message || '获取版本列表失败' }
    }
  })

  ipcMain.handle('apps:install', async (_event, payload = {}) => {
    if (installRunning) return { ok: false, error: '已有安装任务在进行' }
    const installRoot = String(payload.installRoot || '').trim()
    if (!installRoot) return { ok: false, error: '缺少安装目录' }

    installRunning = true
    try {
      // 进度节流：只在整数百分比或阶段变化时推给界面，避免大文件刷出上千条 IPC
      let lastPct = -1
      let lastPhase = ''
      const result = await installApp({
        appId: String(payload.appId || ''),
        version: String(payload.version || ''),
        installRoot,
        onProgress: (p) => {
          const pct = Math.round(Number(p.percent) || 0)
          if (p.phase === lastPhase && pct === lastPct) return
          lastPhase = p.phase
          lastPct = pct
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('apps:progress', { appId: payload.appId, ...p })
          }
        }
      })
      return result
    } catch (err) {
      logger.error('apps', `安装 ${payload.appId} 失败：${err.message}`)
      return { ok: false, error: err.message || '安装失败' }
    } finally {
      installRunning = false
    }
  })

  // ---- 内置命令行 / 监控 ----
  ipcMain.handle('console:list', async () => consoleCore.list())
  ipcMain.handle('console:run', async (_event, payload = {}) => {
    try {
      const root = String(payload.cwd || '').trim() || pickInstallRoot()
      const res = consoleCore.run({ command: String(payload.command || ''), cwd: root })
      logger.info('console', `执行命令：${res.command}（cwd=${res.cwd}）`)
      return res
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })
  ipcMain.handle('console:kill', async () => consoleCore.kill())
  ipcMain.handle('console:clear', async () => consoleCore.clear())

  ipcMain.handle('monitor:sample', async () => {
    const s = await readSettings()
    const root = s.lastInstallRoot || pickInstallRoot()
    try {
      return { ok: true, ...(await monitor.sample(root)), installRoot: root, logFile: logger.file() }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  consoleCore.onBatch((batch) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('console:lines', batch)
    }
  })

  // 界面可能还没就绪，先存一份最近一次缺失，等界面起来自己来拿
  let lastMissingPayload = null
  let lastPromptPayload = null
  ipcMain.handle('deps:lastPrompt', async () => lastPromptPayload)
  ipcMain.handle('deps:lastMissing', async () => lastMissingPayload)

  // ---- 守护进程状态 ----
  ipcMain.handle('daemon:status', async () => {
    let pid = 0
    let startedAt = ''
    try {
      const raw = fss.readFileSync(DAEMON_PID, 'utf8').split('\n')
      pid = Number((raw[0] || '').trim()) || 0
      startedAt = (raw[1] || '').trim()
    } catch {
      pid = 0
    }
    let alive = false
    if (pid) {
      try {
        process.kill(pid, 0)
        alive = true
      } catch {
        alive = false
      }
    }
    const s = await readSettings()
    return {
      ok: true,
      running: alive,
      pid: alive ? pid : 0,
      startedAt: alive ? startedAt : '',
      watchGlobal: s.watchGlobal !== false
    }
  })

  ipcMain.handle('daemon:start', async () => {
    // 已经在跑就不重复启动
    let pid = 0
    try {
      pid = Number(fss.readFileSync(DAEMON_PID, 'utf8').trim()) || 0
    } catch {
      pid = 0
    }
    if (pid) {
      try {
        process.kill(pid, 0)
        return { ok: true, already: true }
      } catch {
        /* 已退出，继续启动 */
      }
    }
    spawnDaemon()
    await new Promise((r) => setTimeout(r, 1200))
    return { ok: true }
  })

  ipcMain.handle('daemon:stop', async () => {
    stopDaemon()
    return { ok: true }
  })

  // ---- 开机自启 ----
  ipcMain.handle('autostart:get', async () => {
    try {
      return { ok: true, enabled: await watchTaskExists() }
    } catch (err) {
      return { ok: false, reason: err.message, enabled: false }
    }
  })
  ipcMain.handle('autostart:set', async (_event, payload = {}) => {
    const res = await applyAutostart(Boolean(payload.enabled))
    await writeSettings({ ...(await readSettings()), autostart: Boolean(payload.enabled) })
    return res
  })

  // ---- 依赖体检 ----
  const watched = new Map() // folder -> stop fn

  ipcMain.handle('deps:jetbrains', async () => {
    try {
      return { ok: true, list: await deps.jetbrainsProjects() }
    } catch (err) {
      return { ok: false, error: err.message, list: [] }
    }
  })

  ipcMain.handle('deps:pythons', async () => {
    const root = String((await readSettings()).lastInstallRoot || '').trim() || pickInstallRoot()
    try {
      return { ok: true, list: await deps.listPythons(root) }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('deps:pickPython', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Python 解释器（项目里的 venv 也可以）',
      properties: ['openFile'],
      filters: [{ name: 'Python', extensions: ['exe'] }]
    })
    if (canceled || !filePaths.length) return { ok: false, canceled: true }
    return { ok: true, path: filePaths[0] }
  })

  ipcMain.handle('deps:pickFolder', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择项目目录',
      properties: ['openDirectory']
    })
    if (canceled || !filePaths.length) return { ok: false, canceled: true }
    return { ok: true, folder: filePaths[0] }
  })

  ipcMain.handle('deps:scan', async (_event, payload = {}) => {
    const installRoot = String(payload.installRoot || '').trim() || pickInstallRoot()
    try {
      const result = await deps.scan({
        folder: String(payload.folder || ''),
        installRoot,
        pythonExe: payload.pythonExe || null
      })
      return { ok: true, result }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('deps:install', async (_event, payload = {}) => {
    if (installRunning) return { ok: false, error: '已有任务在进行' }
    const packages = Array.isArray(payload.packages) ? payload.packages.filter(Boolean) : []
    if (!packages.length) return { ok: false, error: '没有要安装的包' }

    installRunning = true
    const taskId = tasks.create({ kind: 'deps', title: `安装依赖（${packages.length}）` })
    try {
      const res = await deps.installPackages({
        pythonExe: String(payload.pythonExe || ''),
        packages,
        onProgress: (p) => tasks.update(taskId, { percent: p.percent, message: p.message })
      })
      tasks.finish(taskId, 'done', '依赖安装完成')
      return { ok: true, ...res }
    } catch (err) {
      tasks.finish(taskId, 'failed', err.message)
      return { ok: false, error: err.message }
    } finally {
      installRunning = false
      tasks.prune()
    }
  })

  // 通知文案（跟随界面语言；没收录的语言用英文）
  const NOTIFY_TEXT = {
    zh: { title: (n) => `检测到 ${n} 个依赖未安装`, body: (l) => `${l}　·　点击查看并安装`, action: '去安装' },
    en: { title: (n) => `${n} missing ${n === 1 ? 'dependency' : 'dependencies'}`, body: (l) => `${l} - click to install`, action: 'Install' },
    ja: { title: (n) => `${n} 件の依存関係が未インストール`, body: (l) => `${l}　·　クリックして確認`, action: 'インストール' },
    ko: { title: (n) => `${n}개의 의존성이 설치되지 않음`, body: (l) => `${l} · 클릭하여 확인`, action: '설치' },
    ru: { title: (n) => `Не установлено зависимостей: ${n}`, body: (l) => `${l} — нажмите, чтобы установить`, action: 'Установить' },
    fr: { title: (n) => `${n} dependances manquantes`, body: (l) => `${l} — cliquez pour installer`, action: 'Installer' }
  }

  ipcMain.handle('deps:watch', async (_event, payload = {}) => {
    const folder = String(payload.folder || '').trim()
    if (!folder) return { ok: false, error: '缺少目录' }
    try {
      const persist = async (list) => {
        await writeSettings({ ...(await readSettings()), watchedFolders: list })
      }

      if (payload.enable === false) {
        const rec = watched.get(folder)
        if (rec) { rec.stop(); watched.delete(folder) }
        const s = await readSettings()
        await persist((s.watchedFolders || []).filter((w) => w.folder !== folder))
        return { ok: true, watched: [...watched.keys()] }
      }
      // 主程序不再自己开 watcher：交给常驻守护进程，避免双份通知
      ensureDaemon()
      const cur = (await readSettings()).watchedFolders || []
      if (!cur.some((w) => w.folder === folder)) {
        await persist([...cur, { folder, pythonExe: String(payload.pythonExe || ''), installRoot: String(payload.installRoot || '') }])
      }
      return { ok: true, watched: [folder] }

      if (!watched.has(folder)) {
        const rec = {
          pythonExe: String(payload.pythonExe || ''),
          installRoot: String(payload.installRoot || '') || pickInstallRoot(),
          lastKey: '',
          lastNotifyAt: 0,
          stop: null
        }
        rec.stop = deps.watchFolder(folder, async (evt) => {
          // 主进程自己扫一遍：界面没开也能发系统通知
          let result = null
          try {
            result = await deps.scan({
              folder: rec.installRoot ? folder : folder,
              installRoot: rec.installRoot,
              pythonExe: rec.pythonExe || null
            })
          } catch (err) {
            logger.warn('deps', `监视扫描失败：${err.message}`)
          }
          if (!result) return

          for (const w of BrowserWindow.getAllWindows()) {
            if (!w.isDestroyed()) w.webContents.send('deps:changed', { ...evt, result })
          }

          const missing = result.missingPython || []
          const cmakeMissing = (result.cmake && result.cmake.missing) || []
          if (!missing.length && !cmakeMissing.length) {
            rec.lastKey = ''
            return
          }

          // 同一批缺失只提醒一次；内容变了或者隔了 30 秒才再提醒
          const key = [
            ...missing.map((m) => `pkg:${m.package}`),
            ...cmakeMissing.map((m) => `cmake:${m.name}`)
          ]
            .sort()
            .join('|')
          const now = Date.now()
          const changed = key !== rec.lastKey
          const cooled = now - rec.lastNotifyAt > 30000
          if (!changed && !cooled) return

          const s = await readSettings()
          if (s.notifyMissingDeps === false) return

          rec.lastKey = key
          rec.lastNotifyAt = now

          const lang = NOTIFY_TEXT[s.locale] ? s.locale : 'en'
          const t = NOTIFY_TEXT[lang]
          const pyNames = missing.map((m) => m.package)
          const cmNames = cmakeMissing.map((m) => m.name)
          const total = pyNames.length + cmNames.length
          const shown = [...pyNames, ...cmNames].slice(0, 3).join('、')
          const names = shown + (total > 3 ? ` 等 ${total} 个` : '')

          const titleText = t.title(total)
          const bodyText = t.body(names)

          // 原生通知：安装版有快捷方式才能显示
          systemNotify({
            title: titleText,
            body: bodyText,
            onClick: () => {
              for (const w of BrowserWindow.getAllWindows()) {
                if (!w.isDestroyed()) w.webContents.send('deps:focus', { folder, result })
              }
            }
          })

          // 应用内横幅：开发运行、通知被系统关闭时也能看见
          for (const w of BrowserWindow.getAllWindows()) {
            if (!w.isDestroyed()) {
              lastMissingPayload = {
                title: titleText,
                body: bodyText,
                folder,
                count: total,
                packages: pyNames,
                cmakePackages: cmNames,
                pythonExe: rec.pythonExe,
                installRoot: rec.installRoot,
                at: Date.now()
              }
              w.webContents.send('deps:missing', lastMissingPayload)
            }
          }
        })
        watched.set(folder, rec)
        const s = await readSettings()
        const list = (s.watchedFolders || []).filter((w) => w.folder !== folder)
        list.push({ folder, pythonExe: rec.pythonExe, installRoot: rec.installRoot })
        await persist(list)
      } else {
        // 重新启用时更新解释器
        const rec = watched.get(folder)
        if (payload.pythonExe) rec.pythonExe = String(payload.pythonExe)
        if (payload.installRoot) rec.installRoot = String(payload.installRoot)
      }
      return { ok: true, watched: [...watched.keys()] }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  // 通过内置控制台执行 pip，安装过程实时显示在控制台页面
  ipcMain.handle('deps:installConsole', async (_event, payload = {}) => {
    const pythonExe = String(payload.pythonExe || '')
    const packages = Array.isArray(payload.packages) ? payload.packages.filter(Boolean) : []
    const installRoot = String(payload.installRoot || '').trim() || pickInstallRoot()
    if (!pythonExe) return { ok: false, error: '没找到 Python 解释器' }
    if (!packages.length) return { ok: false, error: '没有要安装的包' }
    if (consoleCore.isRunning()) return { ok: false, error: '控制台有命令在运行' }

    const taskId = tasks.create({ kind: 'deps', title: `安装依赖（${packages.length}）` })
    tasks.update(taskId, { percent: 10, message: packages.join(' ') })

    const quoted = packages.map((p) => `"${p}"`).join(' ')
    const command = `"${pythonExe}" -m pip install --disable-pip-version-check ${quoted}`
    consoleCore.note(`安装依赖：${packages.join(', ')}`)

    const off = consoleCore.onDone(({ code }) => {
      off()
      tasks.finish(taskId, code === 0 ? 'done' : 'failed', code === 0 ? '依赖安装完成' : `pip 退出码 ${code}`)
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send('deps:installed', { code, packages })
      }
    })

    try {
      consoleCore.run({ command, cwd: installRoot })
      return { ok: true, taskId, command }
    } catch (err) {
      tasks.finish(taskId, 'failed', err.message)
      return { ok: false, error: err.message }
    }
  })

  /**
   * 开机扫描：把上次监视的目录全查一遍。
   * 有缺失就弹一个带「立即安装 / 稍后」的对话框，用户点安装才动手。
   */
  async function startupDependencyScan() {
    const s = await readSettings()
    // 每次启动都查一遍：手动添加的目录 + 全局发现的目录
    const folders = Array.isArray(s.watchedFolders) ? [...s.watchedFolders] : []
    if (s.watchGlobal !== false) {
      try {
        const root = s.lastInstallRoot || pickInstallRoot()
        const discovered = await deps.discoverProjects({
          maxDepth: 4,
          maxProjects: 12,
          budgetMs: 6000,
          excludePaths: [root, app.getAppPath()]
        })
        for (const p of discovered) {
          if (folders.some((w) => w.folder === p.folder)) continue
          // 没有自己的 venv、也没有依赖清单的项目，用默认解释器查会大面积误报，跳过
          if (!p.pythonExe && !p.hasManifest) continue
          folders.push({ folder: p.folder, pythonExe: p.pythonExe || '', installRoot: root })
        }
      } catch (err) {
        logger.warn('deps', `启动扫描发现项目失败：${err.message}`)
      }
    }
    if (!folders.length) return

    logger.info('deps', `启动扫描 ${folders.length} 个目录`)

    const hits = []
    for (const w of folders) {
      try {
        const r = await deps.scan({
          folder: w.folder,
          installRoot: w.installRoot || pickInstallRoot(),
          pythonExe: w.pythonExe || null
        })
        const py = (r.missingPython || []).length
        const cm = (r.cmake && r.cmake.missing ? r.cmake.missing : []).length
        if (py || cm) {
          hits.push({ folder: w.folder, pythonExe: w.pythonExe, installRoot: w.installRoot, result: r, py, cm })
        }
      } catch (err) {
        logger.warn('deps', `扫描 ${w.folder} 失败：${err.message}`)
      }
    }
    if (!hits.length) return

    // 恢复监视
    for (const w of folders) {
      if (watched.has(w.folder)) continue
      try {
        const rec = { pythonExe: w.pythonExe || '', installRoot: w.installRoot || pickInstallRoot(), lastKey: '', lastNotifyAt: 0 }
        rec.stop = deps.watchFolder(w.folder, () => {})
        watched.set(w.folder, rec)
      } catch {
        /* 目录可能已被删除 */
      }
    }

    const totalPy = hits.reduce((n, h) => n + h.py, 0)
    const totalCm = hits.reduce((n, h) => n + h.cm, 0)
    const total = totalPy + totalCm

    // 逐目录列出：Python 包和 CMake 包分开写，用户一眼能看出哪些能自动装
    const detail = hits
      .map((h) => {
        const lines = [`· ${h.folder}`]
        if (h.py) lines.push(`  Python：${h.result.missingPython.map((m) => m.package).join('、')}`)
        if (h.cm) lines.push(`  CMake ：${h.result.cmake.missing.map((m) => m.name).join('、')}`)
        return lines.join('\n')
      })
      .join('\n')

    const canInstall = totalPy > 0
    const sumLine = [
      totalPy ? `Python ${totalPy} 个` : '',
      totalCm ? `CMake ${totalCm} 个` : ''
    ].filter(Boolean).join('　·　')

    const first = hits[0]
    // 只有一个项目时可以直接装；多个项目时不能混着装（不同 venv 会装错地方）
    const multi = hits.length > 1
    const packages = multi ? [] : [...new Set((first.result.missingPython || []).map((m) => m.package))]

    // 用应用内弹窗而不是系统对话框：样式统一、能截图验证、不会被系统拦住
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
      lastPromptPayload = {
        total,
        totalPy,
        totalCm,
        sumLine,
        detail,
        canInstall,
        folder: first.folder,
        pythonExe: first.pythonExe,
        installRoot: first.installRoot,
        packages,
        result: first.result,
        at: Date.now()
      }
      lastPromptPayload.multi = multi
      mainWindow.webContents.send('deps:prompt', lastPromptPayload)
      logger.info('deps', `已弹出依赖提示（Python ${totalPy} / CMake ${totalCm}）`)
    }
  }
  // 开发/自测用：立刻发一条通知，检查系统是否放行
  ipcMain.handle('deps:testNotify', async (_event, payload = {}) => {
    const s = await readSettings()
    const lang = NOTIFY_TEXT[s.locale] ? s.locale : 'en'
    const t = NOTIFY_TEXT[lang]
    const n = Number(payload.count) || 2
    return systemNotify({
      title: t.title(n),
      body: t.body(String(payload.names || 'pygame、pillow')),
      onClick: () => {
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed()) w.webContents.send('deps:focus', { folder: payload.folder || '' })
        }
      }
    })
  })

  ipcMain.handle('deps:watched', async () => ({ ok: true, list: [...watched.keys()] }))

  // 开发用：--test-notify 启动后立刻发一条系统通知
  if (process.argv.includes('--test-notify')) {
    setTimeout(() => {
      const s0 = {}
      systemNotify({ title: '检测到 2 个依赖未安装', body: 'pygame、pillow　·　点击查看并安装' })
      lastMissingPayload = {
        title: '检测到 2 个依赖未安装',
        body: 'pygame、pillow　·　点击查看并安装',
        folder: 'D:\AutoED\film\_deptest',
        count: 2,
        packages: ['pygame', 'pillow'],
        pythonExe: 'D:\AutoED\film\_deptest\venv\Scripts\python.exe',
        installRoot: pickInstallRoot(),
        at: Date.now()
      }
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send('deps:missing', lastMissingPayload)
      }
    }, 2500)
  }

  // 开发用：--task-demo 造两条任务，用来检查边栏渲染
  if (process.argv.includes('--task-demo')) {
    const a = tasks.create({ kind: 'install', title: '安装 3 个组件' })
    tasks.update(a, { percent: 46, message: '下载 uv 0.13.7（46%）' })
    const b = tasks.create({ kind: 'model', title: '下载模型 YOLOv8n' })
    tasks.update(b, { percent: 100, message: '模型就绪' })
    tasks.finish(b, 'done', '模型就绪')
  }

  // ---- 任务表（右侧边栏读这个）----
  ipcMain.handle('tasks:list', async () => tasks.list())
  ipcMain.handle('tasks:clear', async () => {
    tasks.clearFinished()
    return tasks.list()
  })
  tasks.onChange((list) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('tasks:update', list)
    }
  })

  // ---- 模型库 ----
  ipcMain.handle('models:catalog', async (_event, payload = {}) => {
    const installRoot = String(payload.installRoot || '').trim() || pickInstallRoot()
    try {
      return { ok: true, ...(await modelsCatalog(installRoot)) }
    } catch (err) {
      return { ok: false, error: err.message || '读取模型清单失败' }
    }
  })

  ipcMain.handle('models:install', async (_event, payload = {}) => {
    const id = String(payload.id || '')
    const installRoot = String(payload.installRoot || '').trim() || pickInstallRoot()
    if (installRunning) return { ok: false, error: '已有下载任务在进行' }

    installRunning = true
    const taskId = tasks.create({ kind: 'model', title: `下载模型 ${id}` })
    try {
      let lastPct = -1
      const rec = await modelsInstall({
        id,
        installRoot,
        onProgress: (p) => {
          const pct = Math.round(Number(p.percent) || 0)
          if (pct === lastPct) return
          lastPct = pct
          tasks.update(taskId, { percent: pct, message: p.message || '' })
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('models:progress', { id, ...p })
          }
        }
      })
      tasks.finish(taskId, 'done', '模型就绪')
      return { ok: true, record: rec }
    } catch (err) {
      logger.error('models', `下载 ${id} 失败：${err.message}`)
      tasks.finish(taskId, 'failed', err.message)
      return { ok: false, error: err.message || '下载失败' }
    } finally {
      installRunning = false
      tasks.prune()
    }
  })

  // 官方只给网页下载的模型：选一个已经下好的目录/文件，登记进来
  ipcMain.handle('models:import', async (_event, payload = {}) => {
    const id = String(payload.id || '')
    const installRoot = String(payload.installRoot || '').trim() || pickInstallRoot()
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择已下载的模型目录或文件',
      properties: ['openFile', 'openDirectory']
    })
    if (canceled || !filePaths.length) return { ok: false, canceled: true }
    try {
      const rec = await modelsImport({ id, installRoot, sourcePath: filePaths[0] })
      return { ok: true, record: rec }
    } catch (err) {
      return { ok: false, error: err.message || '登记失败' }
    }
  })

  ipcMain.handle('models:remove', async (_event, payload = {}) => {
    const id = String(payload.id || '')
    const installRoot = String(payload.installRoot || '').trim() || pickInstallRoot()
    try {
      return { ok: true, ...(await modelsRemove({ id, installRoot })) }
    } catch (err) {
      return { ok: false, error: err.message || '删除失败' }
    }
  })

  ipcMain.handle('models:openPage', async (_event, payload = {}) => {
    const model = (await modelsCatalog(pickInstallRoot())).models.find((m) => m.id === payload.id)
    if (!model) return { ok: false, error: '未知模型' }
    const url = model.page || model.url
    if (!url) return { ok: false, error: '这个模型没有官方页面' }
    await shell.openExternal(url)
    return { ok: true }
  })

  ipcMain.handle('models:reveal', async (_event, payload = {}) => {
    const installRoot = String(payload.installRoot || '').trim() || pickInstallRoot()
    const p = await modelsPathOf({ id: String(payload.id || ''), installRoot })
    if (!p) return { ok: false, error: '还没下载这个模型' }
    shell.showItemInFolder(p)
    return { ok: true }
  })

  // ---- 面板独立窗口 ----
  ipcMain.handle('panel:detach', async (_event, payload = {}) => {
    const panel = String(payload.panel || '')
    if (!PANEL_TITLES[panel]) return { ok: false, error: '未知的栏目' }

    // 拖出时：只有松手位置在主窗口之外才开新窗口，避免误触
    if (typeof payload.x === 'number' && typeof payload.y === 'number' && mainWindow && !mainWindow.isDestroyed()) {
      const b = mainWindow.getBounds()
      const inside = payload.x >= b.x && payload.x <= b.x + b.width && payload.y >= b.y && payload.y <= b.y + b.height
      if (inside) return { ok: false, ignored: true }
    }

    const win = createPanelWindow(panel, { x: payload.x ? payload.x - 120 : undefined, y: payload.y ? payload.y - 40 : undefined })
    return { ok: Boolean(win) }
  })

  // ---- 跨窗口状态同步（主窗口是唯一的数据所有者，其它窗口只读）----
  ipcMain.handle('sync:get', async () => ({
    selection: syncState.selection,
    installRoot: syncState.installRoot,
    plan: syncState.plan,
    status: syncState.status
  }))

  ipcMain.on('sync:set', (_event, patch = {}) => {
    if (Array.isArray(patch.selection)) syncState.selection = patch.selection
    if (typeof patch.installRoot === 'string') syncState.installRoot = patch.installRoot
    if ('plan' in patch) syncState.plan = patch.plan
    if ('status' in patch) syncState.status = patch.status
    broadcast('sync:changed', {
      selection: syncState.selection,
      installRoot: syncState.installRoot,
      plan: syncState.plan,
      status: syncState.status
    })
  })

  // 独立窗口发起的操作（如改选方向）：统一交给主窗口处理，避免双份状态
  ipcMain.on('sync:action', (_event, action = {}) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sync:action', action)
  })

  // ---- 重装单个组件 ----
  ipcMain.handle('diag:reinstall', async (_event, payload = {}) => {
    if (installRunning) return { ok: false, error: '已有安装任务在进行中' }
    const installRoot = String(payload.installRoot || '').trim()
    const id = String(payload.id || '').trim()
    if (!installRoot || !id) return { ok: false, error: '缺少参数' }

    const state = await loadState(installRoot).catch(() => ({}))
    const rec = state[id]
    if (!rec) return { ok: false, error: '没有找到这个组件的安装记录' }

    const comp = getComponent(id)
    // 用现有记录还原成「一条锁」，复用同一条生成计划与安装链路
    let plan
    try {
      const built = lockfile.planFromLock(
        {
          installRoot,
          components: [
            {
              id,
              name: comp?.name || id,
              version: rec.version,
              relativePath: rec.path ? path.relative(installRoot, rec.path) : null
            }
          ]
        },
        [id],
        installRoot,
        (cid) => getComponent(cid)
      )
      plan = built.plan
    } catch (err) {
      return { ok: false, error: err.message }
    }
    if (!plan.components.length) {
      return { ok: false, error: comp?.manualInstall ? '该组件需要手动下载，无法自动重装' : '无法生成重装计划' }
    }

    installRunning = true
    logger.info('install', `重装 ${id}（${rec.version || '未知版本'}）`)
    try {
      const result = await installPlan({
        plan,
        installRoot,
        cacheDir: path.join(installRoot, '.autoed', 'cache'),
        emit: (event) => broadcast('install:progress', event)
      })
      return { ok: true, result }
    } catch (err) {
      logger.error('install', `重装 ${id} 失败：${err.message}`)
      return { ok: false, error: err.message }
    } finally {
      installRunning = false
    }
  })

  // ---- 命令解析自检：装的东西真的会用上吗 ----
  // 按组件 id 推导它应该提供的命令；兼容旧 id（python-3.12 这类）
  function commandForComponent(id) {
    if (id === 'python' || id.startsWith('python-')) return 'python'
    if (id === 'node-lts' || id.startsWith('node')) return 'node'
    if (id === 'git-min') return 'git'
    if (id === 'w64devkit') return 'gcc'
    if (['cmake', 'ninja', 'uv', 'fnm'].includes(id)) return id
    return null
  }

  ipcMain.handle('diag:resolution', async (_event, payload = {}) => {
    const installRoot = String(payload.installRoot || '').trim()
    if (!installRoot) return { ok: false, error: '缺少安装目录' }
    const state = await loadState(installRoot).catch(() => ({}))
    const { resolveCommand } = require('../core/paths')

    const rows = []
    const seen = new Set()
    for (const [id, rec] of Object.entries(state)) {
      const cmd = commandForComponent(id)
      if (!cmd || !rec?.binDir || seen.has(cmd)) continue
      seen.add(cmd)

      const hit = await resolveCommand(cmd).catch(() => null)
      const actualDir = hit ? path.dirname(hit.file) : null
      rows.push({
        id,
        command: cmd,
        expected: rec.binDir,
        actual: hit ? hit.file : null,
        ok: Boolean(actualDir && actualDir.toLowerCase() === rec.binDir.toLowerCase()),
        fromMachine: Boolean(hit && hit.fromMachine)
      })
    }
    return { ok: true, rows }
  })

  ipcMain.handle('diag:fixResolution', async (_event, payload = {}) => {
    const installRoot = String(payload.installRoot || '').trim()
    const id = String(payload.id || '').trim()
    const state = await loadState(installRoot).catch(() => ({}))
    const rec = state[id]
    if (!rec || !rec.binDir) return { ok: false, error: '没有这个组件的安装记录' }

    const cmd = commandForComponent(id)
    if (!cmd) return { ok: false, error: '该组件没有可自检的命令' }

    try {
      const { ensureCommandFirst } = require('../core/paths')
      const res = await ensureCommandFirst(cmd, rec.binDir)
      logger.info('path', `修正命令解析：${cmd} → ${res.after || res.before || '未知'}（${res.ok ? '成功' : '失败'}）`)
      return { ok: res.ok, ...res }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  // ---- 切换 Python 默认版本（把某个版本的 bin 提到 PATH 最前）----
  ipcMain.handle('diag:prioritize', async (_event, payload = {}) => {
    const installRoot = String(payload.installRoot || '').trim()
    const id = String(payload.id || '').trim()
    const version = String(payload.version || '').trim()
    if (!installRoot || !id) return { ok: false, error: '缺少参数' }

    const state = await loadState(installRoot).catch(() => ({}))
    const rec = state[id]
    if (!rec) return { ok: false, error: '没有找到这个组件的安装记录' }

    const variant = version && rec.variants ? rec.variants[version] : null
    const binDir = variant?.binDir || rec.binDir
    if (!binDir) return { ok: false, error: '这个版本没有 PATH 目录' }

    try {
      const { prioritizeUserPath } = require('../core/paths')
      const res = await prioritizeUserPath(binDir)
      logger.info('python', `切换默认版本：${id} ${version || ''} → ${binDir}（${res.changed ? '已调整' : '本来就是第一个'}）`)

      // 状态里把"当前版本"改成选中的那个
      if (variant) {
        const next = { ...state, [id]: { ...rec, path: variant.path, binDir: variant.binDir, version: variant.version } }
        await require('../core/state').saveState(installRoot, next)
      }
      return { ok: true, changed: res.changed, binDir, warning: res.warning || null }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  // ---- 高级：网络 / 日志 / 环境锁 ----
  ipcMain.handle('advanced:state', async () => {
    const s = await readSettings()
    return {
      proxy: s.proxy || '',
      logFile: logger.file(),
      version: app.getVersion(),
      platform: `${process.platform} ${process.arch}`,
      electron: process.versions.electron
    }
  })

  ipcMain.handle('advanced:setProxy', async (_event, payload = {}) => {
    const rules = String(payload.proxy || '').trim()
    if (rules && !/^[a-z]+:\/\/[^\s]+$/i.test(rules) && !/^[^\s:]+:\d+$/.test(rules)) {
      return { ok: false, error: '代理格式应为 http://127.0.0.1:7890，留空表示不使用' }
    }
    const next = { ...(await readSettings()), proxy: rules }
    await writeSettings(next)
    await applyProxySettings(rules)
    return { ok: true, proxy: rules }
  })

  // 一键导出：环境快照 + 已装组件 + 全部日志，打包成一个 txt 方便发给别人
  ipcMain.handle('advanced:exportLog', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出日志',
      defaultPath: path.join(app.getPath('documents'), `autoed-log-${Date.now()}.txt`),
      filters: [{ name: '文本日志', extensions: ['txt', 'log'] }]
    })
    if (canceled || !filePath) return { ok: false, canceled: true }

    const s = await readSettings()
    const root = s.lastInstallRoot || pickInstallRoot()
    const state = await loadState(root).catch(() => ({}))
    const hw = envCache?.hardware
    const lines = [
      `AutoED ${app.getVersion()}`,
      `导出时间：${new Date().toISOString()}`,
      `平台：${process.platform} ${process.arch}　Electron ${process.versions.electron}　Node ${process.versions.node}`,
      `代理：${s.proxy || '未设置（跟随系统）'}`,
      `安装根目录：${root}`,
      hw
        ? `硬件：${hw.cpu?.name || '?'} / ${hw.ram?.totalGB ?? '?'} GB / ${hw.nvidia?.name || '无独显'}${hw.vramGB ? ` ${hw.vramGB} GB` : ''}`
        : '硬件：未探测',
      '',
      '--- 已安装组件 ---',
      ...Object.entries(state).map(
        ([id, v]) => `${id}\t${v.version || '-'}\t${v.path || '-'}\t${v.installedAt || ''}`
      ),
      '',
      '--- 日志 ---',
      logger.text() || '(无)',
      ''
    ]
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, lines.join('\n'), 'utf8')
    return { ok: true, filePath }
  })

  // 解析一份日志：把报错翻译成「是什么问题、怎么办」
  ipcMain.handle('advanced:parseLog', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: '选择要解析的日志文件',
      properties: ['openFile'],
      filters: [{ name: '日志', extensions: ['log', 'txt', 'json'] }]
    })
    if (canceled || !filePaths?.length) return { ok: false, canceled: true }
    try {
      const text = await fs.readFile(filePaths[0], 'utf8')
      const result = parseLog(text)
      return { ...result, file: filePaths[0] }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  // 导出环境锁
  ipcMain.handle('advanced:exportLock', async (_event, payload = {}) => {
    const root = String(payload.installRoot || '').trim() || pickInstallRoot()
    const state = await loadState(root).catch(() => ({}))
    const installed = Object.entries(state).map(([id, v]) => ({
      id,
      name: getComponent(id)?.name || id,
      version: v.version,
      channel: getComponent(id)?.channel,
      targetPath: v.path,
      binDir: v.binDir,
      pathAdded: Boolean(v.binDir)
    }))
    if (!installed.length) return { ok: false, error: '还没有安装任何组件，无内容可导出' }

    const lock = lockfile.buildLock({
      components: installed,
      hardware: envCache?.hardware,
      appVersion: app.getVersion(),
      installRoot: root
    })

    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出环境锁',
      defaultPath: path.join(app.getPath('documents'), lockfile.LOCK_NAME),
      filters: [{ name: 'AutoED 环境锁', extensions: ['json'] }]
    })
    if (canceled || !filePath) return { ok: false, canceled: true }

    await fs.writeFile(filePath, JSON.stringify(lock, null, 2), 'utf8')
    logger.info('lock', `导出环境锁：${filePath}（${installed.length} 个组件）`)
    return { ok: true, filePath, count: installed.length }
  })

  // 读入环境锁并与当前环境比对
  ipcMain.handle('advanced:readLock', async (_event, payload = {}) => {
    let file = String(payload.path || '').trim()
    if (!file) {
      const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
        title: '选择环境锁文件',
        properties: ['openFile'],
        filters: [{ name: 'AutoED 环境锁', extensions: ['json'] }]
      })
      if (canceled || !filePaths?.length) return { ok: false, canceled: true }
      file = filePaths[0]
    }
    try {
      const lock = await lockfile.readLock(file)
      const root = lock.installRoot || pickInstallRoot()
      const state = await loadState(root).catch(() => ({}))
      const rows = lockfile.diffLock(lock, state)
      logger.info('lock', `读取环境锁：${file}，${rows.length} 项`)
      return { ok: true, file, lock, rows, installRoot: root }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  /**
   * 按锁生成可安装的计划（只包含用户勾选的组件）。
   * 生成后由界面交给既有的 install:start，进度面板、回滚、日志都复用同一条链路。
   */
  ipcMain.handle('advanced:planFromLock', async (_event, payload = {}) => {
    try {
      const { plan } = lockfile.planFromLock(
        payload.lock,
        Array.isArray(payload.ids) ? payload.ids : [],
        payload.installRoot,
        (id) => getComponent(id)
      )
      if (!plan.components.length) {
        const why = plan.skipped.map((s) => `${s.name}：${s.reason}`).join('；')
        return { ok: false, error: why || '没有可重建的组件' }
      }
      return { ok: true, plan }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('manual:import', async (_event, payload = {}) => {
    const component = getComponent(String(payload.id || ''))
    if (!component?.manual) return { ok: false, error: '该组件不支持手动导入' }

    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: `选择 ${component.name} 解压后的目录`,
      properties: ['openDirectory']
    })
    if (canceled || !filePaths?.length) return { ok: false, canceled: true }

    try {
      return await importManualComponent({
        component,
        installRoot: String(payload.installRoot || ''),
        dir: filePaths[0]
      })
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('uninstall:start', async (_event, payload = {}) => {
    if (installRunning) return { ok: false, error: '安装进行中，稍后再卸载' }

    const installRoot = String(payload.installRoot || '')
    const id = String(payload.id || '')

    let info
    try {
      info = await planUninstall({ installRoot, id })
    } catch (err) {
      return { ok: false, error: err.message }
    }

    const component = getComponent(id)
    const name = component?.name || id
    const sizeText = info.sizeMB >= 1024 ? `${(info.sizeMB / 1024).toFixed(1)} GB` : `${info.sizeMB} MB`

    const detail = [
      `目录：${info.path}`,
      `占用：${sizeText}`,
      info.binDir ? `PATH 条目：${info.binDir}` : '',
      info.dependents.length ? `\n注意：${info.dependents.join('、')} 依赖它，卸载后这些组件可能失效。` : '',
      '\n此操作不可撤销。'
    ]
      .filter(Boolean)
      .join('\n')

    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['取消', '确认卸载'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: '卸载组件',
      message: `确定卸载「${name}」？`,
      detail
    })
    if (response !== 1) return { ok: false, canceled: true }

    try {
      const result = await uninstallComponent({ installRoot, id })
      return result
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('migrate:start', async (_event, payload = {}) => {    if (installRunning) return { ok: false, error: '安装进行中，稍后再迁移' }
    try {
      return await migrateComponent({
        installRoot: String(payload.installRoot || ''),
        id: String(payload.id || ''),
        toPath: String(payload.toPath || '')
      })
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('install:start', async (_event, payload = {}) => {
    if (installRunning) return { ok: false, error: '已有安装任务在进行中' }

    const installRoot = String(payload.installRoot || '')
    // 安装根目录必须是盘符绝对路径，且不能是盘根 / 系统目录
    if (!/^[A-Za-z]:\\/.test(installRoot) || /^[A-Za-z]:\\?$/.test(installRoot)) {
      return { ok: false, error: `安装目录必须是磁盘下的具体文件夹，例如 ${pickInstallRoot()}` }
    }
    if (/^[A-Za-z]:\\(Windows|Program Files|ProgramData)/i.test(installRoot)) {
      return { ok: false, error: '请选择用户可写的目录，不要装到系统目录' }
    }
    if (!Array.isArray(payload.plan?.components) || payload.plan.components.length === 0) {
      return { ok: false, error: '没有可安装的组件' }
    }

    // 逐个校验组件目标路径（界面已校验过，这里再兜一次，防止 IPC 被绕过）
    for (const component of payload.plan.components) {
      const check = validateTarget(component.targetPath)
      if (!check.ok) return { ok: false, error: `${component.name}：${check.error}` }
    }

    installRunning = true
    logger.info('install', `开始安装 ${payload.plan.components.length} 个组件 → ${installRoot}`)
    // 登记到任务表，右侧边栏能看到
    const taskId = tasks.create({
      kind: 'install',
      title: `安装 ${payload.plan.components.length} 个组件`,
      total: payload.plan.components.length
    })
    const doneIds = new Set()
    // 记住安装根目录，导出日志/环境锁时要用
    writeSettings({ ...(await readSettings()), lastInstallRoot: installRoot }).catch(() => {})
    try {
      const result = await installPlan({
        plan: payload.plan,
        installRoot,
        cacheDir: path.join(installRoot, '.autoed', 'cache'),
        emit: (event) => {
          if (event.phase === 'download' || event.phase === 'error') {
            logger.info('install', `${event.id || ''} ${event.phase} ${event.percent ?? ''} ${event.message || ''}`.trim())
          }
          // 汇总进度：已完成组件数 + 当前组件百分比
          const total = payload.plan.components.length
          if (event.phase === 'done' && event.id) doneIds.add(event.id)
          const pct = Math.min(100, Math.round(((doneIds.size + (Number(event.percent) || 0) / 100) / total) * 100))
          tasks.update(taskId, {
            percent: pct,
            message: event.message || (event.id ? `${event.id}` : '')
          })
          mainWindow?.webContents.send('install:progress', event)
        }
      })
      logger.info('install', `安装结束：成功 ${result?.results?.length ?? 0} 个`)
      const failed = (result?.results || []).some((r) => r && r.ok === false)
      tasks.finish(taskId, failed ? 'failed' : 'done', failed ? '部分组件失败' : '安装完成')
      return result
    } catch (err) {
      logger.error('install', err.message)
      tasks.finish(taskId, 'failed', err.message)
      return { ok: false, error: err.message }
    } finally {
      installRunning = false
      tasks.prune()
    }
  })

  // 开发用：--detached=<栏目> 直接以独立窗口启动（截图与调试用）
  const detachedArg = process.argv.find((a) => a.startsWith('--detached='))
  if (detachedArg) {
    const panel = detachedArg.slice('--detached='.length)
    const win = createPanelWindow(panel)
    const shot = process.argv.find((a) => a.startsWith('--screenshot='))
    if (win && shot) {
      const target = shot.slice('--screenshot='.length)
      win.webContents.once('did-finish-load', async () => {
        await new Promise((r) => setTimeout(r, 3200))
        if (process.argv.includes('--debug-renderer')) {
          const dump = await win.webContents
            .executeJavaScript(
              `JSON.stringify({
                search: location.search,
                panel: document.body.dataset.panel || null,
                stage: window.__stage || null,
                rows: document.querySelectorAll('.diag-row').length,
                rootVal: (document.querySelector('#installRoot') || {}).value || null
              })`
            )
            .catch((e) => 'dump failed: ' + e.message)
          console.log('[dump]', dump)
        }
        try {
          const img = await win.webContents.capturePage()
          await fs.writeFile(target, img.toPNG())
          console.log(`screenshot saved: ${target}`)
        } catch (err) {
          console.error('screenshot failed', err)
        }
        app.quit()
      })
    }
    return
  }

  // 开发用：--splash-shot=<路径> 只截启动画面（等动画收敛后截图）
  const splashShotArg = process.argv.find((a) => a.startsWith('--splash-shot='))
  if (splashShotArg) {
    const target = splashShotArg.slice('--splash-shot='.length)
    createSplash()
    setTimeout(async () => {
      try {
        const image = await splashWindow.webContents.capturePage()
        await fs.writeFile(target, image.toPNG())
        console.log(`splash screenshot saved: ${target}`)
      } catch (err) {
        console.error('splash screenshot failed', err)
      }
      app.quit()
    }, 3200)
    return
  }

  // 完整性校验：水印文件缺失或被改过，直接锁死，不建主窗口
  const wm = watermarkVerify()
  if (!wm.ok) {
    logger.error('watermark', `校验失败：${wm.reason}（${wm.path}）`)
    createLockWindow(wm.reason)
    return
  }
  logger.info('watermark', `水印校验通过（id=${wm.payload && wm.payload.id}）`)

  // 先建主窗口（隐藏），再建启动画面——启动画面要按主窗口的尺寸和位置铺上去
  createWindow()
  if (!process.argv.some((a) => a.startsWith('--screenshot='))) createSplash()
  setupUpdater()

  // 从系统通知的按钮或扫描模块拉起时，直接执行安装
  const installArg = process.argv.find((a) => a.startsWith('--install-deps='))
  const protoArg = process.argv.find((a) => a.startsWith('modelenv://'))
  if (installArg || (protoArg && protoArg.includes('install'))) {
    setTimeout(async () => {
      const file = installArg ? installArg.slice('--install-deps='.length) : DEPS_PAYLOAD
      const raw = await fs.readFile(file, 'utf8').catch(() => null)
      if (!raw) return
      let payload = null
      try {
        payload = JSON.parse(raw)
      } catch {
        return
      }
      if (!payload || !payload.packages || !payload.packages.length) return
      logger.info('deps', `从通知拉起安装：${payload.packages.join(', ')}`)
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show()
        mainWindow.focus()
        mainWindow.webContents.send('deps:autoinstall', payload)
      }
    }, 3000)
  }

  // 开机自启：保持注册表与实际设置一致，并做一次依赖扫描
  const bootSettings = await readSettings().catch(() => ({}))
  const autostartOn = bootSettings.autostart !== false
  autostartEnabled = autostartOn
  if (autostartOn) applyAutostart(true).catch(() => {})
  // 每次启动都做一次完整检查（不依赖自启开关）
  const shooting = process.argv.some((a) => a.startsWith('--screenshot='))
  if (!shooting || process.argv.includes('--scan-shot')) {
    setTimeout(() => {
      startupDependencyScan().catch((err) => logger.warn('deps', `启动扫描失败：${err.message}`))
    }, 3000)
  }

  // 主程序退出后，把常驻监视接回来（否则关掉窗口就没人盯着了）
  app.on('will-quit', () => {
    // 同步拉起：这里不能 await，否则进程先退出了
    if (autostartEnabled && !process.argv.includes('--watch-daemon')) ensureDaemon()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  app.quit()
})
