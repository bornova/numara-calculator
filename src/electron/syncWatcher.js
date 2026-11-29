import { dialog, ipcMain } from 'electron'
import log from 'electron-log'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { config } from './config.js'
import { getWindow, sendToWindow } from './window.js'

let syncWatcher = null
let syncWatchTimeout = null
let watchedDirPath = null

const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'UNKNOWN'])

/**
 * Retries an async filesystem operation on transient Windows/OneDrive file-lock errors.
 * @template T
 * @param {() => Promise<T>} fn Async filesystem operation.
 * @param {number} [retries=3] Number of attempts.
 * @returns {Promise<T>}
 */
async function withFsRetry(fn, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (attempt === retries - 1 || !TRANSIENT_FS_CODES.has(error?.code)) {
        throw error
      }

      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
}

/**
 * Validates that a directory path is an existing local directory.
 * @param {string} dirPath Directory path to check.
 * @returns {boolean}
 */
export function isValidDirectory(dirPath) {
  try {
    return (
      typeof dirPath === 'string' &&
      dirPath.trim().length > 0 &&
      path.isAbsolute(dirPath) &&
      fs.existsSync(dirPath) &&
      fs.lstatSync(dirPath).isDirectory()
    )
  } catch {
    return false
  }
}

/**
 * Returns the authorized sync directory from main-process config if valid and matching any requested path.
 * @param {string} [requestedDirPath] Optional directory path provided by the renderer.
 * @returns {string|null} Resolved authorized directory path, or null if unauthorized/invalid.
 */
export function getAuthorizedSyncDir(requestedDirPath) {
  const storedDir = config.get('syncDir')

  if (!isValidDirectory(storedDir)) {
    return null
  }

  const resolvedStored = path.resolve(storedDir)

  if (requestedDirPath && path.resolve(String(requestedDirPath)) !== resolvedStored) {
    return null
  }

  return resolvedStored
}

/**
 * Ensures a target sync file path is not a symbolic link before writing, renaming, or deleting.
 * @param {string} filePath Target file path.
 * @returns {Promise<void>}
 */
async function assertNotSymlink(filePath) {
  try {
    const stat = await fs.promises.lstat(filePath)

    if (stat.isSymbolicLink()) {
      throw new Error('Symbolic links are not allowed in sync directory')
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error
    }
  }
}

/**
 * Validates and resolves a sync directory path, runs `fn(resolvedDir)`, and logs/rethrows any error.
 * @template T
 * @param {string} dirPath Sync directory path.
 * @param {string} label Action description for error logging.
 * @param {(resolvedDir: string) => Promise<T>} fn Operation to run with the resolved directory.
 * @returns {Promise<T>}
 */
async function withValidSyncDir(dirPath, label, fn) {
  try {
    const authorizedDir = getAuthorizedSyncDir(dirPath)

    if (!authorizedDir) {
      throw new Error('Unauthorized or invalid sync directory')
    }

    return await fn(authorizedDir)
  } catch (error) {
    log.error(`Error ${label}:`, error)
    throw error
  }
}

/**
 * Sanitizes a page filename and ensures it does not traverse directories.
 * @param {string} filename Raw page filename (without `.num`).
 * @returns {string} Safe basename without `.num`.
 */
function getSafeSyncBasename(filename) {
  const base = path.basename(String(filename || '').trim()).replace(/\.num$/i, '')

  if (!base || base === '.' || base === '..') {
    throw new Error('Invalid sync file name')
  }

  return base
}

/**
 * Stops any active file watcher and pending debounce timeout on the sync directory.
 */
export function stopSyncWatcher() {
  watchedDirPath = null

  if (syncWatchTimeout) {
    clearTimeout(syncWatchTimeout)
    syncWatchTimeout = null
  }

  if (syncWatcher) {
    syncWatcher.close()
    syncWatcher = null
  }
}

/**
 * Registers IPC handlers for local directory synchronization and file watching.
 */
export function setupSyncHandlers() {
  ipcMain.handle('checkSyncDirectory', async (event, dirPath) => Boolean(getAuthorizedSyncDir(dirPath)))

  ipcMain.handle('selectSyncDirectory', async () => {
    const win = getWindow()

    if (!win) return null

    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Select Local Sync Directory'
    })

    if (result.canceled || !result.filePaths[0]) {
      return null
    }

    const selected = path.resolve(result.filePaths[0])
    config.set('syncDir', selected)

    return selected
  })

  ipcMain.handle('readSyncDirectory', (event, dirPath) =>
    withValidSyncDir(dirPath, 'reading sync directory', async (resolvedDir) => {
      const entries = await fs.promises.readdir(resolvedDir, { withFileTypes: true })
      const numEntries = entries.filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.num'))

      const results = await Promise.all(
        numEntries.map(async (entry) => {
          const filePath = path.join(resolvedDir, entry.name)

          try {
            const content = await withFsRetry(() => fs.promises.readFile(filePath, 'utf8'))
            const name = entry.name.slice(0, -4)

            return { name, content }
          } catch (error) {
            if (error?.code === 'ENOENT') {
              return null
            }

            throw error
          }
        })
      )

      return results.filter(Boolean)
    })
  )

  ipcMain.handle('writeSyncFile', (event, dirPath, filename, content) =>
    withValidSyncDir(dirPath, 'writing sync file', async (resolvedDir) => {
      const base = getSafeSyncBasename(filename)
      const filePath = path.join(resolvedDir, base + '.num')

      await assertNotSymlink(filePath)
      await withFsRetry(() => fs.promises.writeFile(filePath, String(content ?? ''), 'utf8'))

      return true
    })
  )

  ipcMain.handle('deleteSyncFile', (event, dirPath, filename) =>
    withValidSyncDir(dirPath, 'deleting sync file', async (resolvedDir) => {
      const base = getSafeSyncBasename(filename)
      const filePath = path.join(resolvedDir, base + '.num')

      await assertNotSymlink(filePath)

      try {
        await withFsRetry(() => fs.promises.unlink(filePath))
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }

      return true
    })
  )

  ipcMain.handle('renameSyncFile', (event, dirPath, oldFilename, newFilename) =>
    withValidSyncDir(dirPath, 'renaming sync file', async (resolvedDir) => {
      const oldBase = getSafeSyncBasename(oldFilename)
      const newBase = getSafeSyncBasename(newFilename)
      const oldPath = path.join(resolvedDir, oldBase + '.num')
      const newPath = path.join(resolvedDir, newBase + '.num')

      const pathExists = async (targetPath) => {
        try {
          await fs.promises.access(targetPath)
          return true
        } catch {
          return false
        }
      }

      await assertNotSymlink(oldPath)
      await assertNotSymlink(newPath)

      if (await pathExists(newPath)) {
        const [oldStat, newStat] = await Promise.all([
          fs.promises.lstat(oldPath).catch(() => null),
          fs.promises.lstat(newPath).catch(() => null)
        ])
        const sameFile = Boolean(oldStat && newStat && oldStat.dev === newStat.dev && oldStat.ino === newStat.ino)

        if (!sameFile) {
          throw new Error(`Target sync file "${newBase}.num" already exists`)
        }
      }

      if (await pathExists(oldPath)) {
        await withFsRetry(() => fs.promises.rename(oldPath, newPath))
        return true
      }

      return false
    })
  )

  ipcMain.on('startWatchingSyncDir', (event, dirPath) => {
    const resolvedDir = getAuthorizedSyncDir(dirPath)

    if (!resolvedDir) {
      stopSyncWatcher()
      return
    }

    if (syncWatcher && watchedDirPath === resolvedDir && fs.existsSync(resolvedDir)) {
      return
    }

    stopSyncWatcher()
    watchedDirPath = resolvedDir

    const notifyIfDeleted = () => {
      if (!fs.existsSync(resolvedDir)) {
        stopSyncWatcher()
        sendToWindow('syncDirDeleted')

        return true
      }

      return false
    }

    try {
      syncWatcher = fs.watch(resolvedDir, (eventType, filename) => {
        if (notifyIfDeleted()) return

        if (!filename || filename.toLowerCase().endsWith('.num')) {
          if (syncWatchTimeout) {
            clearTimeout(syncWatchTimeout)
          }

          syncWatchTimeout = setTimeout(() => {
            syncWatchTimeout = null
            sendToWindow('syncDirChanged')
          }, 100)
        }
      })

      syncWatcher.on('error', (error) => {
        log.error('Sync watcher error:', error)
        notifyIfDeleted()
      })
    } catch (error) {
      log.error('Error starting sync watcher:', error)
    }
  })

  ipcMain.on('stopWatchingSyncDir', stopSyncWatcher)
}
