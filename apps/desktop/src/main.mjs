// Electron 桌面壳：加载页 → 启动 dsh Host → 就绪后打开 loopback Web UI 主窗口；退出时清理 Host。
// 安全边界：加载页只通过 preload 暴露 host:start / host:stop；主窗口不挂 preload、不开启 nodeIntegration，
// 只加载 http://127.0.0.1:<port> 的 dsh Web UI。业务全部在 dsh Host。

import { app, BrowserWindow, Menu, ipcMain, shell } from 'electron'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { redact, resolveRuntime, startHost } from './dsh-host.mjs'

const moduleDir = path.dirname(fileURLToPath(import.meta.url))
const appRoot = path.resolve(moduleDir, '..')

// 测试/受限宿主环境：把 Chromium/Electron 用户数据目录放到可写位置（正常用户无需设置）。
const userDataOverride = process.env.DSH_PERSON_USER_DATA?.trim()
if (userDataOverride) {
  app.setPath('userData', path.resolve(userDataOverride))
}

let loadingWindow = null
let mainWindow = null
let hostHandle = null
let starting = false
let quitting = false

function appLog(message) {
  try {
    const file = process.env.DSH_PERSON_LOG?.trim() || path.join(app.getPath('userData'), 'desktop.log')
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `[${new Date().toISOString()}] ${redact(message)}\n`)
  } catch { /* 日志失败不影响主流程 */ }
}

function stopHost() {
  const handle = hostHandle
  hostHandle = null
  if (handle !== null && handle !== undefined) {
    try { handle.stop() } catch (error) { appLog(`停止 Host 失败：${error?.message ?? error}`) }
  }
}

function focusExisting() {
  const target = mainWindow !== null && !mainWindow.isDestroyed() ? mainWindow : loadingWindow
  if (target === null || target === undefined || target.isDestroyed()) return
  if (target.isMinimized()) target.restore()
  target.show()
  target.focus()
}

function createLoadingWindow() {
  loadingWindow = new BrowserWindow({
    width: 520,
    height: 380,
    resizable: false,
    maximizable: false,
    minimizable: false,
    show: false,
    title: '个人工作台',
    backgroundColor: '#f5f6f8',
    icon: existsSync(path.join(appRoot, 'build', 'icon.ico')) ? path.join(appRoot, 'build', 'icon.ico') : undefined,
    webPreferences: {
      preload: path.join(moduleDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  })
  loadingWindow.once('ready-to-show', () => loadingWindow?.show())
  loadingWindow.on('closed', () => { loadingWindow = null })
  loadingWindow.loadFile(path.join(moduleDir, 'loading', 'index.html')).catch((error) => {
    appLog(`加载启动页失败：${error?.message ?? error}`)
  })
}

function createMainWindow(url) {
  let origin = ''
  try { origin = new URL(url).origin } catch { origin = '' }
  const window = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1000,
    minHeight: 680,
    show: false,
    title: '个人工作台',
    backgroundColor: '#ffffff',
    icon: existsSync(path.join(appRoot, 'build', 'icon.ico')) ? path.join(appRoot, 'build', 'icon.ico') : undefined,
    webPreferences: {
      // 主窗口加载 loopback 页面：不挂 preload、不开启 Node，页面无法调用任何 Electron API。
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      devTools: !app.isPackaged,
    },
  })
  window.setMenuBarVisibility(false)
  window.once('ready-to-show', () => window.show())
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target)) shell.openExternal(target).catch(() => {})
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, target) => {
    try {
      if (new URL(target).origin !== origin) event.preventDefault()
    } catch {
      event.preventDefault()
    }
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    appLog(`主窗口渲染进程退出：${JSON.stringify(details)}`)
  })
  window.on('closed', () => {
    mainWindow = null
    stopHost()
    app.quit()
  })
  mainWindow = window
  window.loadURL(url).then(() => {
    appLog('主窗口已加载 loopback URL')
  }).catch((error) => {
    appLog(`主窗口加载失败：${error?.message ?? error}`)
  })
  return window
}

async function startHostFlow() {
  if (mainWindow !== null && !mainWindow.isDestroyed()) return
  if (starting) return
  starting = true
  try {
    stopHost()
    appLog('host:start 准备 profile')
    const runtime = resolveRuntime({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath })
    appLog(`host:start 运行时 node=${runtime.node} cli=${runtime.dshBin} packaged=${runtime.packaged}`)
    const handle = await startHost(runtime, {
      onLog: (line) => appLog(`[host] ${line}`),
    })
    if (quitting) {
      handle.stop()
      return
    }
    hostHandle = handle
    appLog('host:start Host 就绪')
    handle.child.once('exit', (code, signal) => {
      appLog(`Host 已退出（code=${code}, signal=${signal}）`)
      if (hostHandle === handle) hostHandle = null
    })
    createMainWindow(handle.url)
    appLog('host:start 主窗口已创建')
    if (loadingWindow !== null && !loadingWindow.isDestroyed()) loadingWindow.close()
  } catch (error) {
    stopHost()
    appLog(`host:start 失败：${error?.message ?? error}`)
    throw error
  } finally {
    starting = false
  }
}

function registerIpc() {
  ipcMain.handle('host:start', async () => {
    try {
      await startHostFlow()
      return { ok: true }
    } catch (error) {
      return { ok: false, error: redact(String(error?.message ?? error)) }
    }
  })
  ipcMain.handle('host:stop', () => {
    stopHost()
    return { ok: true }
  })
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => { focusExisting() })
  app.on('before-quit', () => {
    quitting = true
    stopHost()
  })
  app.on('window-all-closed', () => { app.quit() })

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null)
    registerIpc()
    createLoadingWindow()
    appLog(`应用启动（Electron ${process.versions.electron}，Node ${process.versions.node}，packaged=${app.isPackaged}）`)
  }).catch((error) => {
    appLog(`应用启动失败：${error?.message ?? error}`)
    app.quit()
  })
}
