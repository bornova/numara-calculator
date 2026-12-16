import { app, BrowserWindow, ipcMain, nativeTheme, screen, session, shell } from 'electron'
import log from 'electron-log'
import * as path from 'node:path'

import { areBoundsEqual, isBoundsOnScreen, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, resolveWindowBounds } from './bounds.js'
import { config, DARK_COLOR, getThemeColor, isMac, isWin, LIGHT_COLOR, schema, TRANS_COLOR } from './config.js'

let win = null
let normalBounds = null
let isQuitting = false
let isOverlayTrans = false
let displayListenersBound = false
let dockShowPromise = null

const TITLEBAR_OVERLAY_HEIGHT = 38

const defaultSizeOptions = {
  defaultWidth: schema.appWidth.default,
  defaultHeight: schema.appHeight.default,
  minWidth: MIN_WINDOW_WIDTH,
  minHeight: MIN_WINDOW_HEIGHT
}

/**
 * Returns the active BrowserWindow instance if available and not destroyed.
 * @returns {BrowserWindow|null}
 */
export function getWindow() {
  return win && !win.isDestroyed() ? win : null
}

/**
 * Sends an IPC message to the active renderer window if it exists and is not destroyed.
 * @param {string} channel IPC channel name.
 * @param {...any} args Payload arguments.
 */
export function sendToWindow(channel, ...args) {
  const activeWin = getWindow()

  if (activeWin?.webContents) {
    activeWin.webContents.send(channel, ...args)
  }
}

/**
 * Hides the window when tray mode is enabled, or minimizes it otherwise.
 */
export function hideOrMinimizeWindow() {
  const activeWin = getWindow()

  if (!activeWin) return

  if (config.get('showTray')) {
    activeWin.hide()
  } else {
    activeWin.minimize()
  }
}

/**
 * Resolves a valid theme mode ('system', 'light', or 'dark').
 * @param {unknown} mode Candidate theme mode.
 * @returns {'system'|'light'|'dark'}
 */
function resolveThemeMode(mode) {
  return ['system', 'light', 'dark'].includes(mode) ? mode : 'system'
}

/**
 * Shows the macOS Dock icon if it is currently hidden.
 * @returns {Promise<void>|null}
 */
function showDockIfHidden() {
  if (!isMac || !app.dock || app.dock.isVisible()) {
    return null
  }

  if (!dockShowPromise) {
    dockShowPromise = Promise.resolve(app.dock.show()).finally(() => {
      dockShowPromise = null
    })
  }

  return dockShowPromise
}

/**
 * Hides the macOS Dock icon if it is currently visible.
 */
function hideDockIfVisible() {
  if (isMac && app.dock?.isVisible()) {
    app.dock.hide()
  }
}

/**
 * Opens the Electron main process log file in the system viewer.
 */
export function openMainLog() {
  shell.openPath(path.join(app.getPath('logs'), 'main.log'))
}

/**
 * Returns whether the application is currently in the process of quitting.
 * @returns {boolean}
 */
export function isAppQuitting() {
  return isQuitting
}

/**
 * Updates the application quitting flag.
 * @param {boolean} value Whether the app is quitting.
 */
export function setAppQuitting(value) {
  isQuitting = Boolean(value)
}

/**
 * Records the current unmaximized, unminimized, non-fullscreen window bounds.
 */
function updateNormalBounds() {
  const activeWin = getWindow()

  if (!activeWin || activeWin.isMaximized() || activeWin.isMinimized() || activeWin.isFullScreen()) return

  try {
    normalBounds = activeWin.getBounds()
  } catch {
    // Ignore
  }
}

/**
 * Ensures the active window (and tracked normalBounds) remains visible on a connected display.
 */
function ensureWindowOnScreen() {
  const activeWin = getWindow()

  if (!activeWin || activeWin.isFullScreen() || activeWin.isMinimized()) return

  const displays = screen.getAllDisplays()
  const primaryDisplay = screen.getPrimaryDisplay()

  if (activeWin.isMaximized()) {
    if (normalBounds) {
      normalBounds = resolveWindowBounds(normalBounds, displays, primaryDisplay, defaultSizeOptions)
    }

    if (!isBoundsOnScreen(activeWin.getBounds(), displays)) {
      activeWin.unmaximize()

      const targetBounds = resolveWindowBounds(
        normalBounds || activeWin.getBounds(),
        displays,
        primaryDisplay,
        defaultSizeOptions
      )

      if (Number.isFinite(targetBounds.x) && Number.isFinite(targetBounds.y)) {
        activeWin.setBounds(targetBounds)
        normalBounds = targetBounds
      }

      activeWin.maximize()
    }

    return
  }

  const currentBounds = activeWin.getBounds()
  const nextBounds = resolveWindowBounds(currentBounds, displays, primaryDisplay, defaultSizeOptions)

  if (Number.isFinite(nextBounds.x) && Number.isFinite(nextBounds.y) && !areBoundsEqual(currentBounds, nextBounds)) {
    activeWin.setBounds(nextBounds)
  }

  updateNormalBounds()
}

/**
 * Registers display change listeners once the Electron app is ready so monitor changes relocate off-screen windows.
 */
function bindDisplayListeners() {
  if (displayListenersBound) return

  displayListenersBound = true

  let displayTimer = null
  const scheduleEnsureOnScreen = () => {
    clearTimeout(displayTimer)
    displayTimer = setTimeout(() => {
      ensureWindowOnScreen()
    }, 150)
  }

  screen.on('display-added', scheduleEnsureOnScreen)
  screen.on('display-removed', scheduleEnsureOnScreen)
  screen.on('display-metrics-changed', scheduleEnsureOnScreen)
}

/**
 * Restores (if minimized), ensures on-screen bounds, shows, and focuses the main window.
 * @returns {BrowserWindow|null}
 */
export function showAndFocusWindow() {
  const activeWin = getWindow()

  if (!activeWin) {
    return null
  }

  if (activeWin.isMinimized()) {
    activeWin.restore()
  }

  ensureWindowOnScreen()

  if (isMac) {
    const dockPromise = showDockIfHidden()

    app.focus({ steal: true })
    activeWin.show()
    activeWin.focus()

    if (dockPromise) {
      dockPromise.then(
        () => {
          const currentWin = getWindow()

          if (currentWin && currentWin.isVisible()) {
            app.focus({ steal: true })
            currentWin.focus()
          }
        },
        () => {}
      )
    }
  } else {
    activeWin.show()
    activeWin.focus()
  }

  return activeWin
}

/**
 * Builds the native window controls overlay configuration.
 * @param {boolean} [isTrans=isOverlayTrans] Whether the title bar background is transparent.
 * @returns {{color: string, symbolColor: string, height: number}}
 */
function getTitleBarOverlayConfig(isTrans = isOverlayTrans) {
  return {
    color: isTrans ? TRANS_COLOR : getThemeColor(),
    symbolColor: isTrans || getThemeColor() === DARK_COLOR ? LIGHT_COLOR : DARK_COLOR,
    height: TITLEBAR_OVERLAY_HEIGHT
  }
}

/**
 * Sets the title bar overlay configuration based on the transparency state.
 * @param {boolean} [isTrans=false] Determines if the title bar should be transparent.
 */
function setTitleBarOverlay(isTrans = isOverlayTrans) {
  isOverlayTrans = Boolean(isTrans)

  const activeWin = getWindow()

  if (isMac || !activeWin) return

  try {
    activeWin.setTitleBarOverlay(getTitleBarOverlayConfig(isTrans))
  } catch {
    // Ignore on platforms/WMs without titleBarOverlay support
  }
}

/**
 * Reset window size to default.
 * @param {number} [appWrapperWidth=schema.appWidth.default] Target width of the app wrapper.
 * @param {number} [appWrapperHeight=schema.appHeight.default] Target height of the app wrapper.
 * @param {number} [pageListWidth=0] Current width of the docked page list.
 */
export function resetSize(
  appWrapperWidth = schema.appWidth.default,
  appWrapperHeight = schema.appHeight.default,
  pageListWidth = 0
) {
  const activeWin = getWindow()

  if (!activeWin) return

  if (activeWin.isFullScreen()) {
    activeWin.setFullScreen(false)
  }

  if (activeWin.isMaximized()) {
    activeWin.unmaximize()
  }

  const [minWidth, minHeight] = activeWin.getMinimumSize()
  const width = Math.round(Number(appWrapperWidth) || schema.appWidth.default)
  const height = Math.round(Number(appWrapperHeight) || schema.appHeight.default)
  const pageList = Math.max(0, Math.round(Number(pageListWidth) || 0))

  activeWin.setContentSize(Math.max(minWidth, width + pageList), Math.max(minHeight, height))
  ensureWindowOnScreen()
}

/**
 * Create the main application window.
 * @param {object} [options]
 * @param {function} [options.onWindowCreated] Callback invoked after window creation (e.g. to update tray state).
 */
export function createAppWindow({ onWindowCreated, onWindowClosed } = {}) {
  bindDisplayListeners()
  nativeTheme.themeSource = resolveThemeMode(config.get('theme'))

  const initialBounds = resolveWindowBounds(
    {
      position: config.get('position'),
      width: config.get('appWidth'),
      height: config.get('appHeight')
    },
    screen.getAllDisplays(),
    screen.getPrimaryDisplay(),
    defaultSizeOptions
  )
  const hasInitialPos = Number.isFinite(initialBounds.x) && Number.isFinite(initialBounds.y)
  const linuxIconPath = path.join(app.getAppPath(), 'build/assets/icon.png')

  win = new BrowserWindow({
    ...(hasInitialPos ? { x: initialBounds.x, y: initialBounds.y } : {}),
    ...(isMac || isWin ? {} : { icon: linuxIconPath }),
    backgroundColor: getThemeColor(),
    frame: false,
    height: initialBounds.height,
    width: initialBounds.width,
    minHeight: MIN_WINDOW_HEIGHT,
    minWidth: MIN_WINDOW_WIDTH,
    show: false,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    titleBarOverlay: isMac ? false : getTitleBarOverlayConfig(),
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      spellcheck: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  if (hasInitialPos && !areBoundsEqual(win.getBounds(), initialBounds)) {
    win.setBounds(initialBounds)
  }

  let initialLoadComplete = false
  let initialWindowRevealed = false
  let showFallbackTimer = null
  normalBounds = win.getBounds()

  const revealInitialWindow = () => {
    if (initialWindowRevealed) return

    initialWindowRevealed = true
    clearTimeout(showFallbackTimer)
    showFallbackTimer = null
    ipcMain.removeListener('renderer-ready', revealInitialWindow)

    const activeWin = getWindow()

    if (!activeWin) return

    ensureWindowOnScreen()

    if (config.get('fullSize') && !isMac) activeWin.maximize()
    if (!app.isPackaged && !process.argv.includes('--hidden')) activeWin.webContents.openDevTools()

    const showTray = config.get('showTray')
    const wasOpenedAtLogin =
      ((isMac || isWin) && app.getLoginItemSettings({ args: ['--hidden'] }).wasOpenedAtLogin) ||
      process.argv.includes('--hidden')
    const startHidden = showTray && wasOpenedAtLogin

    if (!startHidden) {
      activeWin.show()
    } else {
      hideDockIfVisible()
    }
  }

  ipcMain.once('renderer-ready', revealInitialWindow)

  win.loadFile('build/index.html')

  win.on('resize', updateNormalBounds)
  win.on('move', updateNormalBounds)
  win.on('restore', ensureWindowOnScreen)
  win.on('unmaximize', ensureWindowOnScreen)

  win.webContents.on('did-finish-load', () => {
    setTitleBarOverlay(isOverlayTrans)

    if (initialLoadComplete) return

    initialLoadComplete = true

    if (!initialWindowRevealed) {
      showFallbackTimer = setTimeout(revealInitialWindow, 1500)
    }
  })

  win.webContents.on('will-navigate', (event) => {
    event.preventDefault()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsedUrl = new URL(url)

      if (['http:', 'https:'].includes(parsedUrl.protocol)) {
        shell.openExternal(url)
      }
    } catch {
      // Ignore invalid URLs
    }
    return { action: 'deny' }
  })

  if (app.isPackaged) {
    win.webContents.on('before-input-event', (event, input) => {
      if (
        input.type === 'keyDown' &&
        (input.key === 'F5' || ((input.control || input.meta) && !input.alt && input.key.toLowerCase() === 'r'))
      ) {
        event.preventDefault()
      }
    })
  }

  win.on('close', (e) => {
    const isMax = win.isMaximized()
    const isMin = win.isMinimized()
    const isFull = win.isFullScreen()

    if (!isMin) {
      config.set('fullSize', isMax)
    }

    if (!isMax && !isMin && !isFull) {
      updateNormalBounds()
    }

    if (normalBounds) {
      if (isBoundsOnScreen(normalBounds, screen.getAllDisplays())) {
        config.set('position', [Math.round(normalBounds.x) || 0, Math.round(normalBounds.y) || 0])
      }

      if (normalBounds.width >= MIN_WINDOW_WIDTH && normalBounds.height >= MIN_WINDOW_HEIGHT) {
        config.set('appWidth', Math.round(normalBounds.width))
        config.set('appHeight', Math.round(normalBounds.height))
      }
    }

    if (config.get('showTray') && !isQuitting) {
      e.preventDefault()
      win.hide()
    }
  })

  if (isMac) {
    win.on('show', showDockIfHidden)

    win.on('hide', () => {
      if (config.get('showTray')) {
        hideDockIfVisible()
      }
    })
  }

  win.on('closed', () => {
    clearTimeout(showFallbackTimer)
    showFallbackTimer = null
    ipcMain.removeListener('renderer-ready', revealInitialWindow)
    win = null
    normalBounds = null
    onWindowClosed?.()
  })

  if (typeof onWindowCreated === 'function') {
    onWindowCreated()
  }
}

/**
 * Registers IPC handlers and native theme listeners for window management.
 * @param {object} [options]
 * @param {function} [options.onTrayChanged] Callback invoked when the showTray setting is updated.
 */
export function setupWindowHandlers({ onTrayChanged, onBeforeReset } = {}) {
  nativeTheme.on('updated', () => {
    const activeWin = getWindow()

    if (activeWin?.webContents) {
      activeWin.setBackgroundColor(getThemeColor())
      sendToWindow('themeUpdate', nativeTheme.shouldUseDarkColors)
      setTitleBarOverlay(isOverlayTrans)
    }
  })

  ipcMain.handle('isDark', () => nativeTheme.shouldUseDarkColors)

  ipcMain.on('setTheme', (event, mode) => {
    const nextMode = resolveThemeMode(mode)

    if (config.get('theme') === nextMode && nativeTheme.themeSource === nextMode) return

    config.set('theme', nextMode)
    nativeTheme.themeSource = nextMode
    getWindow()?.setBackgroundColor(getThemeColor())
    setTitleBarOverlay(isOverlayTrans)
  })

  ipcMain.on('transControls', (event, isTrans) => setTitleBarOverlay(isTrans))

  ipcMain.on('setOnTop', (event, bool) => {
    const activeWin = getWindow()
    const nextOnTop = Boolean(bool)

    if (activeWin && activeWin.isAlwaysOnTop() !== nextOnTop) {
      activeWin.setAlwaysOnTop(nextOnTop)
    }
  })

  ipcMain.on('close-window', hideOrMinimizeWindow)

  ipcMain.on('setTray', (event, bool) => {
    const enabled = Boolean(bool)

    if (config.get('showTray') !== enabled) {
      config.set('showTray', enabled)
    }

    if (!enabled) {
      showDockIfHidden()
    }

    onTrayChanged?.()
  })

  ipcMain.on('setOpenAtLogin', (event, bool) => {
    if (!app.isPackaged || (!isMac && !isWin)) return

    const openAtLogin = Boolean(bool)

    if (app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin === openAtLogin) return

    app.setLoginItemSettings({
      openAtLogin,
      args: ['--hidden']
    })
  })

  ipcMain.handle('isMaximized', () => getWindow()?.isMaximized() ?? false)

  ipcMain.handle('resetSize', (event, appWrapperWidth, appWrapperHeight, pageListWidth) => {
    resetSize(appWrapperWidth, appWrapperHeight, pageListWidth)
  })

  ipcMain.on('resetApp', () => {
    onBeforeReset?.()

    session.defaultSession
      .clearStorageData()
      .catch((error) => log.error('Failed to clear session storage data on reset:', error))
      .finally(() => {
        config.clear()

        if (process.env.APPIMAGE) {
          app.relaunch({ execPath: process.env.APPIMAGE, args: [] })
        } else {
          app.relaunch({ args: [] })
        }

        app.exit()
      })
  })

  ipcMain.on('openDevTools', () => {
    getWindow()?.webContents?.openDevTools()
  })

  ipcMain.on('openLogs', openMainLog)
}
