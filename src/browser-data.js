'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const os = require('node:os')
const log = require('./log').scope('browser-data')
const dlog = require('./log').scope('downloads')
const plog = require('./log').scope('permissions')

const DAY = 86400000
const OWNER = 'stock.browser-data'
// Chrome grants these without a user prompt; denying them breaks Storage Access (reCAPTCHA), offline apps and makes permission queries look headless.
const automatic = new Set([
  'fullscreen', 'pointerLock', 'clipboard-sanitized-write',
  'background-sync', 'background-fetch', 'sensors', 'screen-wake-lock',
  'payment-handler', 'persistent-storage', 'storage-access', 'top-level-storage-access', 'keyboardLock',
  // These only let a page ask; the device picker decides.
  'hid', 'usb', 'serial'
])
const webPermissionMap = {
  notifications: 'notifications', geolocation: 'geolocation', midi: 'midi',
  camera: 'media', microphone: 'media', 'speaker-selection': 'speaker-selection',
  'display-capture': 'display-capture', 'clipboard-read': 'clipboard-read',
  'clipboard-write': 'clipboard-sanitized-write', 'background-sync': 'background-sync',
  'background-fetch': 'background-fetch', accelerometer: 'sensors', gyroscope: 'sensors',
  magnetometer: 'sensors', 'ambient-light-sensor': 'sensors',
  'screen-wake-lock': 'screen-wake-lock', 'payment-handler': 'payment-handler',
  'storage-access': 'storage-access', 'top-level-storage-access': 'top-level-storage-access',
  'persistent-storage': 'persistent-storage', 'idle-detection': 'idle-detection',
  'window-management': 'window-management', 'local-fonts': 'local-fonts',
  'keyboard-lock': 'keyboardLock', 'pointer-lock': 'pointerLock'
}
const deniedByDefault = new Set(['periodic-background-sync'])
const permissionNames = {
  media: 'use your camera or microphone', geolocation: 'know your location', notifications: 'show notifications',
  fullscreen: 'enter fullscreen', pointerLock: 'lock the pointer', 'clipboard-sanitized-write': 'write to the clipboard',
  'clipboard-read': 'read the clipboard', 'display-capture': 'capture your screen', midi: 'use MIDI devices', midiSysex: 'use MIDI system messages'
}
const error = (code, message) => Object.assign(new Error(message), { code })
const originOf = (url) => { try { const u = new URL(url); return ['http:', 'https:'].includes(u.protocol) ? u.origin : null } catch { return null } }
const hostOf = (url) => { try { return new URL(url).host } catch { return '' } }
// Extension pages (a wallet copying an address or looking for a hardware wallet) may do this as in Chrome; nothing is stored for them.
const extensionPermissions = new Set(['clipboard-sanitized-write', 'hid', 'usb', 'serial'])
const extensionMay = (permission, url) => { try { return extensionPermissions.has(permission) && new URL(url).protocol === 'chrome-extension:' } catch { return false } }
const keyOf = (partition, origin, permission) => JSON.stringify([partition, origin, permission])
const clone = (value) => structuredClone(value)
const string = { type: 'string', minLength: 1 }
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

function createBrowserData({ dir, state, changed = () => {}, emit = () => {}, openTab, dialog, shell, desktopCapturer, getWindow = () => null, getDownloadDirectory = () => path.join(os.homedir(), 'Downloads') }) {
  const getState = typeof state === 'function' ? state : () => state
  const file = path.join(dir, 'browser-data.json')
  let data = { version: 1, history: [], downloads: [], permissions: [], zoom: [] }
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (saved.version !== 1 || !['history', 'downloads', 'permissions', 'zoom'].every((k) => Array.isArray(saved[k]))) throw error('bad_data', 'Invalid browser data file; existing data was not replaced')
    data = saved
  }
  const sessions = new Map()
  const contents = new Map()
  const liveDownloads = new Map()
  const retries = []
  const pending = new Map()
  const disposers = []
  let timer = null
  let progressTimer = null
  let lastProgressNotify = 0
  let stagingDir = null
  let savePromptTail = Promise.resolve()
  let stopped = false
  const unlinkQuiet = (filePath) => { if (!filePath) return; try { fs.unlinkSync(filePath) } catch {} }
  const ensureStagingDir = () => {
    if (!stagingDir) stagingDir = path.join(os.tmpdir(), `skiff-downloads-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 })
    return stagingDir
  }
  const moveFile = (src, dst) => {
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    try {
      fs.renameSync(src, dst)
    } catch (err) {
      if (err.code === 'EXDEV') {
        fs.copyFileSync(src, dst)
        unlinkQuiet(src)
        return
      }
      if (err.code === 'EEXIST' || err.code === 'EPERM') {
        unlinkQuiet(dst)
        fs.renameSync(src, dst)
        return
      }
      throw err
    }
  }
  const settings = () => getState()?.settings || {}
  const privatePartition = (partition) => !partition.startsWith('persist:') || !!getState()?.spaces?.some((s) => s.incognito && s.sessionPartition === partition)
  const partitionOf = (tab) => tab.sessionPartition || getState()?.spaces?.find((s) => s.id === tab.spaceId)?.sessionPartition || 'persist:main'
  const privateTab = (tab) => !!(tab.incognito || tab.private || privatePartition(partitionOf(tab)) || getState()?.spaces?.some((s) => s.id === tab.spaceId && s.incognito))
  const prune = () => {
    const days = Number.isFinite(settings().historyRetentionDays) ? Math.max(0, settings().historyRetentionDays) : 90
    const cutoff = Date.now() - days * DAY
    data.history = days ? data.history.filter((r) => r.time >= cutoff && !privatePartition(r.partition)).slice(-100000) : []
  }
  data.history = data.history.filter((r) => r && typeof r.partition === 'string' && originOf(r.url) && Number.isFinite(r.time))
  data.downloads = data.downloads.filter((r) => r && typeof r.partition === 'string' && !r.private && !privatePartition(r.partition))
  data.permissions = data.permissions.filter((r) => r && typeof r.partition === 'string' && !privatePartition(r.partition) && r.lifetime === 'remember' && originOf(r.origin))
  data.zoom = data.zoom.filter((r) => r && typeof r.partition === 'string' && !privatePartition(r.partition) && originOf(r.origin) && Number.isFinite(r.factor))
  for (const row of data.downloads) if (['progressing', 'paused'].includes(row.state)) { row.state = 'interrupted'; row.awaitingSave = false; row.bytesPerSecond = 0; row.canResume = false }
  prune()

  function flush() {
    clearTimeout(timer)
    timer = null
    prune()
    fs.mkdirSync(dir, { recursive: true })
    const persisted = {
      version: 1, history: data.history,
      downloads: data.downloads.filter((r) => !r.private && !privatePartition(r.partition)),
      permissions: data.permissions.filter((r) => r.lifetime === 'remember' && !privatePartition(r.partition)),
      zoom: data.zoom.filter((r) => !privatePartition(r.partition))
    }
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(persisted), { mode: 0o600 })
    fs.renameSync(`${file}.tmp`, file)
  }
  function notify(topic) {
    if (stopped) return
    if (!timer) {
      timer = setTimeout(() => { try { flush() } catch (e) { log.error('flush failed', { err: e.stack }); emit('browser-data-error', { message: e.message }) } }, 250)
      timer.unref?.()
    }
    // Event payloads deliberately contain no private URLs or filenames.
    emit('browser-data-changed', { topic })
    changed()
  }
  function recordVisit(tab, { url, title, time = Date.now() }) {
    if (stopped || !tab || tab.agent || tab.chat || tab.userPeek || privateTab(tab) || getState()?.userPeek === tab.id || getState()?.userPeek?.id === tab.id || !originOf(url)) return null
    if (!Number.isFinite(time)) throw error('bad_params', 'Visit time must be finite')
    prune()
    if (settings().historyRetentionDays === 0 || time < Date.now() - (settings().historyRetentionDays ?? 90) * DAY) return null
    const partition = partitionOf(tab)
    // Title updates for a committed navigation retain its entry ID.
    let row = data.history.findLast((r) => r.tabId === tab.id && r.partition === partition && r.url === url && r.time === time)
    if (row) row.title = title || url
    else {
      row = { id: crypto.randomUUID(), partition, url, title: title || url, time, spaceId: tab.spaceId, tabId: tab.id }
      data.history.push(row)
    }
    notify('history')
    return clone(row)
  }
  function historySearch({ query = '', partition, limit = 100, offset = 0 } = {}) {
    prune()
    const q = query.toLocaleLowerCase()
    const rows = data.history.filter((r) => (!partition || r.partition === partition) && (!q || `${r.title}\n${r.url}`.toLocaleLowerCase().includes(q))).sort((a, b) => b.time - a.time)
    return { entries: clone(rows.slice(offset, offset + limit)), total: rows.length }
  }
  function removeRows(kind, matches) {
    const before = data[kind].length
    data[kind] = data[kind].filter((r) => !matches(r))
    const deleted = before - data[kind].length
    if (deleted) notify(kind)
    return { deleted }
  }
  function download(id) {
    const row = data.downloads.find((r) => r.id === id)
    if (!row) throw error('not_found', 'Download not found')
    return row
  }
  function sourceOf(wc, partition, item, frame) {
    const tab = contents.get(wc)?.tab
    const topLevelUrl = wc?.getURL?.() || ''
    const initiatorOrigin = item.getInitiatorOrigin?.() || ''
    const sourceUrl = frame?.url || initiatorOrigin || topLevelUrl
    return {
      partition, sourceUrl, sourceOrigin: initiatorOrigin || originOf(sourceUrl) || '', topLevelUrl,
      sourceTitle: sourceUrl === topLevelUrl ? wc?.getTitle?.() || tab?.title || '' : sourceUrl,
      tabId: tab?.id || null, spaceId: tab?.spaceId || null,
      private: privatePartition(partition) || !!(tab && privateTab(tab)), agent: !!tab?.agent
    }
  }
  function uniquePath(directory, filename) {
    let destination = path.join(directory, path.basename(filename))
    const ext = path.extname(filename), base = path.basename(filename, ext)
    for (let n = 1; fs.existsSync(destination) || data.downloads.some((r) => liveDownloads.has(r.id) && r.path === destination); n++) destination = path.join(directory, `${base} (${n})${ext}`)
    return destination
  }
  const downloadDirectory = () => settings().downloadDirectory || getDownloadDirectory()
  // Where a file of this name goes in the download folder, never onto one already there.
  function downloadPath(filename) {
    const directory = downloadDirectory()
    if (!directory || !path.isAbsolute(directory)) throw error('bad_params', 'Download directory must be an absolute path')
    fs.mkdirSync(directory, { recursive: true })
    return uniquePath(directory, filename)
  }
  function notifyDownload(immediate = true) {
    if (stopped) return
    if (immediate) {
      clearTimeout(progressTimer)
      progressTimer = null
      lastProgressNotify = Date.now()
      notify('downloads')
      return
    }
    const now = Date.now()
    if (now - lastProgressNotify >= 150) {
      clearTimeout(progressTimer)
      progressTimer = null
      lastProgressNotify = now
      notify('downloads')
    } else if (!progressTimer) {
      progressTimer = setTimeout(() => {
        progressTimer = null
        if (stopped) return
        lastProgressNotify = Date.now()
        notify('downloads')
      }, 150 - (now - lastProgressNotify))
      progressTimer.unref?.()
    }
  }
  function finalizeStaged(row, live) {
    try {
      if (live.stagingPath && fs.existsSync(live.stagingPath)) moveFile(live.stagingPath, live.chosenPath)
      row.path = live.chosenPath
      row.filename = path.basename(live.chosenPath)
      row.awaitingSave = false
      row.bytesPerSecond = 0
      row.canResume = false
      row.state = 'completed'
      row.updatedAt = Date.now()
      liveDownloads.delete(row.id)
      dlog.info('download done', { id: row.id, state: 'completed', savePath: path.basename(row.path), receivedBytes: row.receivedBytes, totalBytes: row.totalBytes, ms: Date.now() - row.startedAt })
      notifyDownload(true)
    } catch (e) {
      unlinkQuiet(live.stagingPath)
      row.awaitingSave = false
      row.bytesPerSecond = 0
      row.canResume = false
      row.state = 'interrupted'
      row.error = `Could not save download: ${e.message}`
      row.updatedAt = Date.now()
      liveDownloads.delete(row.id)
      dlog.warn('download save failed', { id: row.id, err: e.message })
      notifyDownload(true)
    }
  }
  function cancelStaged(row, live, reason) {
    live.cancelled = true
    row.awaitingSave = false
    row.bytesPerSecond = 0
    row.canResume = false
    row.state = 'cancelled'
    if (reason) row.error = reason
    row.updatedAt = Date.now()
    liveDownloads.delete(row.id)
    if (!live.itemDone) {
      live.item.removeListener('updated', live.update)
      live.item.removeListener('done', live.done)
      try { live.item.cancel() } catch {}
    }
    unlinkQuiet(live.stagingPath)
    dlog.info('download done', { id: row.id, state: 'cancelled', savePath: '', receivedBytes: row.receivedBytes, totalBytes: row.totalBytes, ms: Date.now() - row.startedAt })
    notifyDownload(true)
  }
  // The place a waiting download was given, by the save window or by the answer in its tab.
  function placeDownload(row, live, file) {
    live.chosenPath = file
    row.awaitingSave = false
    row.filename = path.basename(file)
    row.path = file
    row.updatedAt = Date.now()
    if (live.stagedReady) finalizeStaged(row, live)
    else notifyDownload(true)
  }
  // The agent driving the tab; its download is asked about in the tab, not in a window over whatever the user is doing.
  function driverOf(tabId, wc) {
    const tab = getState()?.tabs?.find((t) => t.id === tabId) || contents.get(wc)?.tab
    return tab?.agent && tab.agentControl !== 'user' && tab.agentState !== 'done' ? tab.agent : ''
  }
  const askingDownloads = () => [...liveDownloads.values()].filter((live) => live.asking)
  function askNatively(live) {
    live.asking = false
    enqueueSavePrompt(live.row, live, downloadDirectory())
  }
  function askInWindow(tabId) {
    const waiting = askingDownloads().filter((live) => live.row.tabId === tabId)
    waiting.forEach(askNatively)
    if (waiting.length) notifyDownload(true)
  }
  function moveDownloads(fromTabId, toTabId) {
    const moved = [...liveDownloads.values()].filter((live) => live.row.tabId === fromTabId)
    for (const { row } of moved) row.tabId = toTabId
    if (moved.length) notifyDownload(true)
  }
  // Serialize native save dialogs one at a time so concurrent downloads never collide on macOS NSSavePanel sheets.
  function enqueueSavePrompt(row, live, directory) {
    savePromptTail = savePromptTail.then(async () => {
      if (stopped || live.cancelled || live.failed || !liveDownloads.has(row.id)) {
        unlinkQuiet(live.stagingPath)
        return
      }
      const options = {
        title: row.private ? 'Save private download — saved files remain after closing private browsing' : 'Save download',
        ...(directory && { defaultPath: path.join(directory, row.filename) }),
        ...(live.agent && { message: `${live.agent} wants to save this file.${row.private ? '' : ' To stop being asked, turn off "Ask where to save downloads" in Skiff\'s Settings, under Browsing.'}` })
      }
      const window = getWindow()
      let result
      try {
        result = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options))
      } catch (e) {
        if (!stopped && !live.cancelled && !live.failed && liveDownloads.has(row.id)) {
          dlog.warn('download save dialog failed', { id: row.id, err: e.message })
          cancelStaged(row, live, `Could not open save dialog: ${e.message}`)
        } else {
          unlinkQuiet(live.stagingPath)
        }
        return
      }
      if (stopped || live.cancelled || live.failed || !liveDownloads.has(row.id)) {
        unlinkQuiet(live.stagingPath)
        return
      }
      if (!result || result.canceled || !result.filePath) {
        cancelStaged(row, live)
        return
      }
      placeDownload(row, live, result.filePath)
    }).catch(() => {})
  }
  function onDownload(partition, event, item, wc, frame) {
    if (stopped) return
    const url = item.getURL()
    for (let i = retries.length - 1; i >= 0; i--) if (retries[i].expiresAt < Date.now()) retries.splice(i, 1)
    const index = wc ? -1 : retries.findIndex((r) => r.partition === partition && r.url === url)
    const retry = index < 0 ? null : retries.splice(index, 1)[0]
    const source = retry?.source || sourceOf(wc, partition, item, frame)
    const rawName = path.basename(item.getFilename() || '') || 'download'
    const row = {
      ...source, id: crypto.randomUUID(), url, filename: rawName, path: item.getSavePath() || '',
      state: 'progressing', receivedBytes: item.getReceivedBytes(), totalBytes: item.getTotalBytes(),
      bytesPerSecond: item.getCurrentBytesPerSecond?.() || 0, canResume: Boolean(item.canResume?.()),
      awaitingSave: false, startedAt: Date.now(), updatedAt: Date.now(), ...(retry && { retryOf: retry.id })
    }
    dlog.info('download start', { id: row.id, filename: row.filename, host: hostOf(url), totalBytes: row.totalBytes, partition, retry: Boolean(retry) })
    const directory = downloadDirectory()
    const needsPrompt = Boolean(source.private || settings().downloadAskWhere)
    let stagingPath = ''
    try {
      if (needsPrompt) {
        if (dialog?.showSaveDialog) {
          stagingPath = path.join(ensureStagingDir(), `${row.id}-${rawName.replace(/[^a-zA-Z0-9._-]/g, '_')}`)
          item.setSavePath(stagingPath)
          row.awaitingSave = true
          row.path = ''
        } else {
          item.setSaveDialogOptions({ title: source.private ? 'Save private download — saved files remain after closing private browsing' : 'Save download', ...(directory && { defaultPath: path.join(directory, row.filename) }) })
        }
      } else {
        const destination = downloadPath(row.filename)
        item.setSavePath(destination)
        row.path = destination
        row.filename = path.basename(destination)
      }
    } catch (e) {
      dlog.warn('download destination failed', { id: row.id, err: e.message })
      row.state = 'cancelled'
      row.error = `Could not prepare download destination: ${e.message}`
      data.downloads.push(row)
      item.cancel()
      notifyDownload(true)
      return
    }
    if (!stagingPath) row.path = item.getSavePath() || row.path
    data.downloads.push(row)
    let step = 0
    // A restart from the download manager is the user's own doing.
    const agent = stagingPath && !retry ? driverOf(row.tabId, wc) : ''
    const live = { row, item, update: null, done: null, stagingPath, chosenPath: '', stagedReady: false, itemDone: false, cancelled: false, failed: false, agent, asking: Boolean(agent) }
    const update = (_event, status) => {
      if (stopped || live.cancelled) return
      const prevState = row.state
      const nextState = status === 'progressing' && item.isPaused?.() ? 'paused' : status
      row.state = nextState
      row.receivedBytes = item.getReceivedBytes()
      row.totalBytes = item.getTotalBytes()
      row.bytesPerSecond = nextState === 'progressing' ? (item.getCurrentBytesPerSecond?.() || 0) : 0
      row.canResume = Boolean(item.canResume?.())
      if (!live.stagingPath) row.path = item.getSavePath() || row.path
      row.updatedAt = Date.now()
      if (row.totalBytes > 0 && status === 'progressing') {
        const quarter = Math.floor(row.receivedBytes * 4 / row.totalBytes)
        if (quarter > step && quarter < 4) { step = quarter; dlog.debug('download progress', { id: row.id, percent: quarter * 25, receivedBytes: row.receivedBytes, totalBytes: row.totalBytes }) }
      }
      notifyDownload(nextState !== prevState || nextState !== 'progressing')
    }
    const done = (_event, status) => {
      live.itemDone = true
      item.removeListener('updated', update)
      if (stopped || live.cancelled) {
        unlinkQuiet(live.stagingPath)
        return
      }
      if (live.stagingPath) {
        if (status === 'completed') {
          row.receivedBytes = item.getReceivedBytes()
          row.totalBytes = item.getTotalBytes()
          row.bytesPerSecond = 0
          row.canResume = false
          row.updatedAt = Date.now()
          live.stagedReady = true
          if (live.chosenPath) finalizeStaged(row, live)
          else {
            dlog.debug('download staged', { id: row.id, receivedBytes: row.receivedBytes, totalBytes: row.totalBytes })
            notifyDownload(true)
          }
        } else {
          live.failed = true
          row.awaitingSave = false
          row.bytesPerSecond = 0
          row.canResume = false
          row.receivedBytes = item.getReceivedBytes()
          row.totalBytes = item.getTotalBytes()
          row.state = status
          row.updatedAt = Date.now()
          liveDownloads.delete(row.id)
          unlinkQuiet(live.stagingPath)
          dlog.info('download done', { id: row.id, state: status, savePath: '', receivedBytes: row.receivedBytes, totalBytes: row.totalBytes, ms: Date.now() - row.startedAt })
          notifyDownload(true)
        }
        return
      }
      liveDownloads.delete(row.id)
      row.bytesPerSecond = 0
      row.canResume = false
      dlog.info('download done', { id: row.id, state: status, savePath: path.basename(item.getSavePath() || ''), receivedBytes: item.getReceivedBytes(), totalBytes: item.getTotalBytes(), ms: Date.now() - row.startedAt })
      update(_event, status)
    }
    live.update = update
    live.done = done
    liveDownloads.set(row.id, live)
    item.on('updated', update)
    item.once('done', done)
    notifyDownload(true)
    if (stagingPath && !agent) enqueueSavePrompt(row, live, directory)
  }

  function site(params) {
    if (typeof params.partition !== 'string' || !params.partition) throw error('bad_params', 'A profile partition is required')
    const origin = originOf(params.origin)
    if (!origin || origin !== params.origin) throw error('bad_params', 'Use an exact HTTP(S) origin without a path')
    return { partition: params.partition, origin }
  }
  function permissionSet(params) {
    const { partition, origin } = site(params)
    if (!Object.hasOwn(permissionNames, params.permission)) throw error('bad_params', 'Unsupported permission')
    if (!['allow', 'block'].includes(params.decision) || !['once', 'session', 'remember'].includes(params.lifetime)) throw error('bad_params', 'Invalid permission decision or lifetime')
    const row = { partition, origin, permission: params.permission, decision: params.decision, lifetime: privatePartition(partition) && params.lifetime === 'remember' ? 'session' : params.lifetime }
    data.permissions = data.permissions.filter((r) => keyOf(r.partition, r.origin, r.permission) !== keyOf(partition, origin, params.permission))
    data.permissions.push(row)
    // Replacing a decision invalidates any older native prompt for this site.
    for (const request of pending.values()) if (request.partition === partition && request.origin === origin && request.permission === params.permission) request.finish(false)
    notify('permissions')
    return clone(row)
  }
  function permissionReset(params) {
    const { partition, origin } = site(params)
    for (const request of pending.values()) if (request.partition === partition && request.origin === origin && (!params.permission || request.permission === params.permission)) request.finish(false)
    return removeRows('permissions', (r) => r.partition === partition && r.origin === origin && (!params.permission || r.permission === params.permission))
  }
  function grantFor(partition, origin, permission) {
    return data.permissions.find((r) => r.partition === partition && r.origin === origin && r.permission === permission)
  }
  function requestPermission(partition, wc, permission, callback, details = {}) {
    const topURL = wc?.getURL?.()
    const requestingUrl = Object.hasOwn(details, 'requestingUrl') ? details.requestingUrl : topURL
    const origin = originOf(requestingUrl)
    const host = hostOf(origin)
    const outcome = (granted, by) => plog.info('permission request', { permission, host, partition, granted, by })
    if (!stopped && extensionMay(permission, requestingUrl)) { plog.info('permission request', { permission, host: hostOf(requestingUrl), partition, granted: true, by: 'extension' }); callback(true); return }
    const reply = (allow) => {
      if (allow && ['media', 'display-capture'].includes(permission)) emit('browser-permission-granted', { tabId: contents.get(wc)?.tab.id || null, permission })
      callback(allow)
    }
    if (stopped || !origin) { outcome(false, stopped ? 'stopped' : 'no-origin'); callback(false); return }
    const grant = grantFor(partition, origin, permission)
    if (grant) {
      outcome(grant.decision === 'allow', `stored-${grant.lifetime}`)
      if (grant.lifetime === 'once') removeRows('permissions', (r) => r === grant)
      reply(grant.decision === 'allow')
      return
    }
    if (automatic.has(permission)) { outcome(true, 'automatic'); callback(true); return }
    if (!Object.hasOwn(permissionNames, permission)) { outcome(false, 'unsupported'); callback(false); return }
    if (!dialog?.showMessageBox || !wc || wc.isDestroyed?.()) { outcome(false, 'no-dialog'); callback(false); return }
    const id = crypto.randomUUID()
    const request = { id, partition, origin, permission, tabId: contents.get(wc)?.tab.id || null }
    // Electron supplies a URL, not a requesting-frame ID. Duplicate-URL frames
    // are deliberately treated as candidates rather than inventing exact identity.
    const requestFrames = details.isMainFrame === false
      ? (wc.mainFrame?.framesInSubtree || []).filter((frame) => frame !== wc.mainFrame && frame.url === details.requestingUrl)
      : []
    let finished = false, by = 'dismissed'
    const finish = (allow) => {
      if (finished) return
      finished = true
      outcome(!!allow, by)
      pending.delete(id)
      wc.removeListener?.('destroyed', deny)
      wc.removeListener?.('did-start-navigation', navigate)
      reply(!!allow)
      notify('permissions')
    }
    const deny = () => finish(false)
    const navigate = (event, url, isInPlace, isMainFrame, processId, routingId) => {
      if (event.isSameDocument ?? isInPlace) return
      if ((event.isMainFrame ?? isMainFrame) !== false) return deny()
      if (details.isMainFrame !== false) return
      const frame = event.frame
      if (requestFrames.length) {
        if (requestFrames.some((candidate) => candidate === frame || Number.isInteger(processId) && candidate.processId === processId && candidate.routingId === routingId)) deny()
      } else if (originOf(frame?.url || event.url || url) === origin) {
        // Without a matching frame, cancel only relevant-origin navigation.
        deny()
      }
    }
    request.finish = finish
    pending.set(id, request)
    wc.once?.('destroyed', deny)
    wc.on?.('did-start-navigation', navigate)
    notify('permissions')
    plog.info('permission prompt', { permission, host, partition })
    const options = {
      type: 'question', message: `${origin} wants to ${permissionNames[permission]}`,
      detail: `Profile: ${partition}${privatePartition(partition) ? '\nPrivate browsing: decisions will not be saved.' : ''}\nOnce applies to this request. Session lasts until quit. Remember persists for this profile and origin. Reset/revoke affects future requests.`,
      buttons: ['Deny', 'Allow once', 'Allow for session', 'Remember allow', 'Always block'], defaultId: 0, cancelId: 0, noLink: true
    }
    const window = getWindow()
    Promise.resolve().then(() => window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)).then(({ response }) => {
      if (finished || stopped || wc.isDestroyed?.() || wc.getURL?.() !== topURL) return finish(false)
      if (requestFrames.some((frame) => frame.isDestroyed?.() || frame.url !== details.requestingUrl)) return finish(false)
      by = ['user-deny', 'user-once', 'user-session', 'user-remember', 'user-block'][response] || 'user'
      if ([2, 3, 4].includes(response)) {
        // Complete before storing so this request does not invalidate itself.
        pending.delete(id)
        permissionSet({ partition, origin, permission, decision: response === 4 ? 'block' : 'allow', lifetime: response === 2 ? 'session' : 'remember' })
      }
      finish([1, 2, 3].includes(response))
    }).catch(() => finish(false))
  }
  // Reached only where the system has no picker of its own: the user picks a screen or the asking tab.
  async function chooseDisplay(partition, request, callback) {
    const origin = originOf(request.securityOrigin), host = hostOf(origin)
    const refuse = (by) => { plog.info('display capture', { host, partition, granted: false, by }); callback(null) }
    if (stopped || !origin || !request.videoRequested || !dialog?.showMessageBox) return refuse(stopped ? 'stopped' : !origin ? 'no-origin' : !request.videoRequested ? 'no-video' : 'no-dialog')
    let screens = []
    try { screens = await desktopCapturer?.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }) || [] } catch (e) { plog.warn('display sources failed', { error: e.message }) }
    const choices = [...screens.map((source) => ({ label: source.name, source })), ...(request.frame ? [{ label: 'This tab', source: request.frame }] : [])]
    if (!choices.length) return refuse('no-sources')
    const options = { type: 'question', message: `${origin} wants to share your screen`, detail: 'Choose what it can see.', buttons: ['Cancel', ...choices.map((choice) => choice.label)], defaultId: 0, cancelId: 0, noLink: true }
    const window = getWindow()
    try {
      const { response } = await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))
      const choice = choices[response - 1]
      if (stopped || !choice) return refuse(stopped ? 'stopped' : 'user-cancel')
      const tab = choice.source === request.frame
      plog.info('display capture', { host, partition, granted: true, by: tab ? 'user-tab' : 'user-screen' })
      // The callback throws when the frame went away while the dialog was open.
      callback({ video: choice.source, ...(tab && request.audioRequested && { audio: request.frame }) })
    } catch (e) { plog.warn('display capture failed', { host, error: e.message }); try { callback(null) } catch {} }
  }
  function permissionState(session, requestingUrl, webName) {
    if (stopped || typeof webName !== 'string') return 'denied'
    const entry = sessions.get(session)
    const origin = originOf(requestingUrl)
    if (!entry || !origin) return 'denied'
    if (deniedByDefault.has(webName)) return 'denied'
    const permission = webPermissionMap[webName] || webName
    const grant = grantFor(entry.partition, origin, permission)
    if (grant) return grant.decision === 'allow' && grant.lifetime !== 'once' ? 'granted' : grant.decision === 'block' ? 'denied' : 'prompt'
    return automatic.has(permission) ? 'granted' : 'prompt'
  }
  function attachSession(session, partition) {
    if (stopped || sessions.has(session)) return
    if (typeof partition !== 'string' || !partition) throw error('bad_params', 'Session partition is required')
    const onWillDownload = (event, item, wc, frame) => onDownload(partition, event, item, wc, frame)
    session.on('will-download', onWillDownload)
    session.setPermissionCheckHandler((wc, permission, requestingOrigin, details = {}) => {
      if (stopped) return false
      if (extensionMay(permission, requestingOrigin || details.requestingUrl)) return true
      const origin = originOf(requestingOrigin || details.requestingUrl)
      if (!origin) { plog.debug('permission check', { permission, granted: false, by: 'no-origin', partition }); return false }
      const grant = grantFor(partition, origin, permission)
      // A true preflight bypasses the request handler, where once is consumed.
      const allow = grant ? grant.decision === 'allow' && grant.lifetime !== 'once' : automatic.has(permission)
      plog.debug('permission check', { permission, host: hostOf(origin), partition, granted: allow, by: grant ? `stored-${grant.lifetime}` : automatic.has(permission) ? 'automatic' : 'none' })
      if (allow && ['media', 'display-capture'].includes(permission)) emit('browser-permission-granted', { tabId: contents.get(wc)?.tab.id || null, permission })
      return allow
    })
    session.setPermissionRequestHandler((wc, permission, callback, details) => requestPermission(partition, wc, permission, callback, details))
    // Without a handler Electron refuses every getDisplayMedia. macOS 15+ shows its own picker and never calls ours.
    session.setDisplayMediaRequestHandler?.((request, callback) => chooseDisplay(partition, request, callback), { useSystemPicker: true })
    sessions.set(session, { partition, onWillDownload })
  }
  function track(wc, tab) {
    if (contents.has(wc)) { contents.get(wc).tab = tab; return }
    const destroy = () => contents.delete(wc)
    wc.once?.('destroyed', destroy)
    contents.set(wc, { tab, destroy })
  }
  function applyZoom(wc, tab) {
    if (stopped || wc.isDestroyed?.()) return 1
    track(wc, tab)
    const origin = originOf(wc.getURL?.() || tab.url)
    const factor = data.zoom.find((r) => r.partition === partitionOf(tab) && r.origin === origin)?.factor || 1
    wc.setZoomFactor(factor)
    return factor
  }
  function zoomSet(params) {
    const { partition, origin } = site(params)
    if (!Number.isFinite(params.factor) || params.factor < 0.25 || params.factor > 5) throw error('bad_params', 'Zoom factor must be between 0.25 and 5')
    const row = { partition, origin, factor: params.factor }
    data.zoom = data.zoom.filter((r) => r.partition !== partition || r.origin !== origin)
    if (params.factor !== 1) data.zoom.push(row)
    for (const [wc, { tab }] of contents) if (!wc.isDestroyed?.() && partitionOf(tab) === partition && originOf(wc.getURL?.()) === origin) wc.setZoomFactor(params.factor)
    notify('zoom')
    return clone(row)
  }
  function rememberZoom(wc, tab) {
    if (stopped || wc.isDestroyed?.()) return null
    track(wc, tab)
    const origin = originOf(wc.getURL?.() || tab.url)
    if (!origin) return null
    return zoomSet({ partition: partitionOf(tab), origin, factor: wc.getZoomFactor() })
  }
  function forgetPartition(partition) {
    if (!privatePartition(partition)) throw error('bad_params', 'Only private partition metadata can be forgotten')
    for (const request of pending.values()) if (request.partition === partition) request.finish(false)
    for (const row of data.downloads.filter((r) => r.partition === partition)) {
      const live = liveDownloads.get(row.id)
      if (!live) continue
      live.cancelled = true
      liveDownloads.delete(row.id)
      if (!live.itemDone) {
        live.item.removeListener('updated', live.update)
        live.item.removeListener('done', live.done)
        try { live.item.cancel() } catch {}
      }
      unlinkQuiet(live.stagingPath)
    }
    for (const kind of ['history', 'downloads', 'permissions', 'zoom']) removeRows(kind, (r) => r.partition === partition)
  }
  function snapshot() {
    prune()
    const activeRows = [...liveDownloads.keys()].map((id) => data.downloads.find((r) => r.id === id)).filter(Boolean)
    const knownTotal = activeRows.length > 0 && activeRows.every((r) => r.totalBytes > 0)
    const receivedBytes = activeRows.reduce((sum, r) => sum + (r.receivedBytes || 0), 0)
    const totalBytes = knownTotal ? activeRows.reduce((sum, r) => sum + (r.totalBytes || 0), 0) : 0
    const awaitingSave = activeRows.filter((r) => r.awaitingSave).length
    const asking = askingDownloads()
    const folder = asking.length ? path.basename(downloadDirectory()) : ''
    const saveRequests = asking.map(({ row, agent }) => ({ id: row.id, tabId: row.tabId, agent, folder, private: row.private, ...(!row.private && { filename: row.filename }) }))
    const paused = activeRows.filter((r) => r.state === 'paused').length
    const now = Date.now()
    const recentCutoff = now - 60000
    const completedAt = data.downloads.reduce((max, r) => (r.state === 'completed' && r.updatedAt > max ? r.updatedAt : max), 0)
    const failedAt = data.downloads.reduce((max, r) => (r.state === 'interrupted' && r.updatedAt > max ? r.updatedAt : max), 0)
    const recentCompleted = data.downloads.filter((r) => r.state === 'completed' && r.updatedAt > recentCutoff).map((r) => r.updatedAt)
    const normalCount = data.downloads.filter((r) => !r.private).length
    return {
      historyCount: data.history.length, downloadCount: normalCount,
      activeDownloads: activeRows.map((r) => r.tabId).filter(Boolean),
      saveRequests,
      downloads: { active: activeRows.length, awaitingSave, paused, receivedBytes, totalBytes, total: normalCount, privateCount: data.downloads.length - normalCount, completedAt, failedAt, recentCompleted },
      pendingPermissions: [...pending.values()].map(({ finish, ...row }) => clone(row))
    }
  }
  function register(registry) {
    const add = (name, description, properties, required, run) => disposers.push(registry.register(OWNER, { name, description, inputSchema: object(properties, required), run }))
    const profile = { partition: string }
    const siteFields = { ...profile, origin: string }
    const id = { id: string }
    add('history.search', 'Search normal browsing history, retaining the original profile.', { query: { type: 'string' }, ...profile, limit: { type: 'integer', minimum: 1, maximum: 1000 }, offset: { type: 'integer', minimum: 0 } }, [], historySearch)
    add('history.delete', 'Delete selected visits without touching tabs or cookies.', { ids: { type: 'array', items: string, minItems: 1, maxItems: 10000 } }, ['ids'], ({ ids }) => { const wanted = new Set(ids); return removeRows('history', (r) => wanted.has(r.id)) })
    add('history.clear', 'Clear history for one profile or all profiles.', profile, [], ({ partition }) => removeRows('history', (r) => !partition || r.partition === partition))
    add('history.open', 'Open a history entry using its original sign-in profile.', id, ['id'], ({ id }) => {
      prune()
      const row = data.history.find((r) => r.id === id)
      if (!row) throw error('not_found', 'History entry not found')
      if (!openTab) throw error('unavailable', 'Tab opening is unavailable')
      const spaceId = getState()?.spaces?.find((s) => s.id === row.spaceId && !s.incognito)?.id
      return openTab({ url: row.url, sessionPartition: row.partition, ...(spaceId && { spaceId }), activate: true })
    })
    add('downloads.list', 'List downloads; private metadata is opt-in and disappears on private close. Saved files remain.', { ...profile, includePrivate: { type: 'boolean' } }, [], ({ partition, includePrivate = false }) => ({ entries: clone(data.downloads.filter((r) => (!partition || r.partition === partition) && (includePrivate || !r.private)).slice().reverse()) }))
    add('downloads.pause', 'Pause an active progressing download.', id, ['id'], ({ id }) => {
      const row = download(id), live = liveDownloads.get(id)
      if (!live || live.itemDone || row.state !== 'progressing') throw error('bad_params', 'Download cannot be paused')
      if (typeof live.item.pause !== 'function') throw error('unavailable', 'Pausing downloads is unavailable')
      live.item.pause()
      row.state = 'paused'
      row.bytesPerSecond = 0
      row.canResume = Boolean(live.item.canResume?.() ?? true)
      row.updatedAt = Date.now()
      notifyDownload(true)
      return clone(row)
    })
    add('downloads.resume', 'Resume a paused or resumable interrupted download.', id, ['id'], ({ id }) => {
      const row = download(id), live = liveDownloads.get(id)
      if (!live || live.itemDone || !(row.state === 'paused' || (row.state === 'interrupted' && live.item.canResume?.()))) throw error('bad_params', 'Download cannot be resumed')
      if (typeof live.item.resume !== 'function') throw error('unavailable', 'Resuming downloads is unavailable')
      live.item.resume()
      row.state = 'progressing'
      row.updatedAt = Date.now()
      notifyDownload(true)
      return clone(row)
    })
    add('downloads.cancel', 'Cancel an active download without deleting a completed file.', id, ['id'], ({ id }) => {
      const row = download(id), live = liveDownloads.get(id)
      if (!live) throw error('bad_params', 'Download is not active')
      if (live.stagingPath) {
        cancelStaged(row, live)
        return clone(row)
      }
      live.cancelled = true
      liveDownloads.delete(id)
      live.item.removeListener('updated', live.update)
      live.item.removeListener('done', live.done)
      live.item.cancel()
      row.state = 'cancelled'
      row.bytesPerSecond = 0
      row.canResume = false
      row.updatedAt = Date.now()
      notifyDownload(true)
      return clone(row)
    })
    add('downloads.save', "The user's answer to an agent's download that waits for a place: save it in the download folder, or with choose ask in the save window.", { ...id, choose: { type: 'boolean' } }, ['id'], ({ id, choose }) => {
      const row = download(id), live = liveDownloads.get(id)
      if (!live?.asking) throw error('bad_params', 'Download is not waiting for a place')
      if (choose) {
        askNatively(live)
        notifyDownload(true)
      } else {
        // Before the request is dropped: a folder that cannot be used leaves it up for another answer.
        const file = downloadPath(row.filename)
        live.asking = false
        placeDownload(row, live, file)
      }
      return clone(row)
    })
    add('downloads.open', 'Open a completed saved file with its default application.', id, ['id'], async ({ id }) => {
      const row = download(id)
      if (row.state !== 'completed' || !row.path || !fs.existsSync(row.path)) throw error('not_found', 'Completed file is not available')
      if (!shell?.openPath) throw error('unavailable', 'Opening files is unavailable')
      const message = await shell.openPath(row.path)
      if (message) throw error('open_failed', message)
      return { ok: true }
    })
    add('downloads.reveal', 'Reveal a saved download in the file manager.', id, ['id'], ({ id }) => {
      const row = download(id)
      if (!row.path || !fs.existsSync(row.path)) throw error('not_found', 'Saved file is not available')
      if (!shell?.showItemInFolder) throw error('unavailable', 'File manager is unavailable')
      shell.showItemInFolder(row.path)
      return { ok: true }
    })
    add('downloads.openFolder', 'Open the default download directory in the file manager.', {}, [], async () => {
      const directory = downloadDirectory()
      if (!directory || !path.isAbsolute(directory)) throw error('bad_params', 'Download directory must be an absolute path')
      fs.mkdirSync(directory, { recursive: true })
      if (!shell?.openPath) throw error('unavailable', 'File manager is unavailable')
      const message = await shell.openPath(directory)
      if (message) throw error('open_failed', message)
      return { ok: true, path: directory }
    })
    add('downloads.retry', 'Restart an interrupted or cancelled download in its original profile; a new file download is created.', id, ['id'], ({ id }) => {
      const row = download(id)
      if (!['interrupted', 'cancelled'].includes(row.state)) throw error('bad_params', 'Only interrupted or cancelled downloads can be restarted')
      if (/^blob:/i.test(row.url)) throw error('bad_params', 'Temporary page downloads cannot be restarted; trigger the download from the page again')
      const session = [...sessions].find(([, entry]) => entry.partition === row.partition)?.[0]
      if (!session) throw error('unavailable', 'Open a tab in the original profile before restarting this download')
      if (retries.some((r) => r.id === id && r.expiresAt > Date.now())) throw error('bad_params', 'A restart is already pending')
      const retry = { id, partition: row.partition, url: row.url, expiresAt: Date.now() + 60000, source: { partition: row.partition, sourceUrl: row.sourceUrl, sourceOrigin: row.sourceOrigin, topLevelUrl: row.topLevelUrl, sourceTitle: row.sourceTitle, tabId: row.tabId, spaceId: row.spaceId, private: row.private, agent: row.agent } }
      retries.push(retry)
      try { session.downloadURL(row.url) } catch (e) { retries.splice(retries.indexOf(retry), 1); throw e }
      return { ...clone(row), restartRequested: true }
    })
    add('downloads.remove', 'Remove one finished download entry without deleting its saved file.', id, ['id'], ({ id }) => {
      download(id)
      if (liveDownloads.has(id)) throw error('bad_params', 'Cancel an active download before removing it')
      return removeRows('downloads', (r) => r.id === id)
    })
    add('downloads.clear', 'Forget finished download metadata, never saved files or active downloads.', profile, [], ({ partition }) => removeRows('downloads', (r) => (!partition || r.partition === partition) && !liveDownloads.has(r.id)))
    add('permissions.list', 'List exact-origin profile permission decisions and pending requests.', siteFields, [], ({ partition, origin }) => ({ entries: clone(data.permissions.filter((r) => (!partition || r.partition === partition) && (!origin || r.origin === origin))), pending: snapshot().pendingPermissions.filter((r) => (!partition || r.partition === partition) && (!origin || r.origin === origin)) }))
    add('permissions.set', 'Allow or block a site permission once, until quit, or remembered. Private decisions never persist.', { ...siteFields, permission: { type: 'string', enum: Object.keys(permissionNames) }, decision: { type: 'string', enum: ['allow', 'block'] }, lifetime: { type: 'string', enum: ['once', 'session', 'remember'] } }, ['partition', 'origin', 'permission', 'decision', 'lifetime'], permissionSet)
    for (const name of ['permissions.reset', 'permissions.revoke']) add(name, 'Remove site decisions and deny pending prompts. Applies to future requests; reload the page to stop existing media.', { ...siteFields, permission: string }, ['partition', 'origin'], permissionReset)
    add('zoom.list', 'List remembered zoom by profile and origin.', profile, [], ({ partition }) => ({ entries: clone(data.zoom.filter((r) => !partition || r.partition === partition)) }))
    add('zoom.set', 'Set zoom for this profile and origin, including other live tabs on the same site.', { ...siteFields, factor: { type: 'number', minimum: 0.25, maximum: 5 } }, ['partition', 'origin', 'factor'], zoomSet)
    add('zoom.reset', 'Restore actual size for this profile and origin.', siteFields, ['partition', 'origin'], (params) => { const { partition, origin } = site(params); const deleted = data.zoom.some((r) => r.partition === partition && r.origin === origin) ? 1 : 0; zoomSet({ partition, origin, factor: 1 }); return { deleted } })
  }
  function stop() {
    if (stopped) return
    stopped = true
    log.info('browser data stop', { pending: pending.size, liveDownloads: liveDownloads.size })
    for (const request of pending.values()) request.finish(false)
    for (const [session, { onWillDownload }] of sessions) {
      session.removeListener('will-download', onWillDownload)
      session.setPermissionCheckHandler(null)
      session.setPermissionRequestHandler(null)
      session.setDisplayMediaRequestHandler?.(null)
    }
    clearTimeout(progressTimer)
    progressTimer = null
    for (const { item, update, done, stagingPath } of liveDownloads.values()) {
      item.removeListener('updated', update)
      item.removeListener('done', done)
      unlinkQuiet(stagingPath)
    }
    if (stagingDir) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }) } catch {}
      stagingDir = null
    }
    for (const [wc, { destroy }] of contents) wc.removeListener?.('destroyed', destroy)
    sessions.clear()
    contents.clear()
    liveDownloads.clear()
    retries.length = 0
    for (const dispose of disposers) dispose()
    flush()
    data.downloads = data.downloads.filter((r) => !r.private)
    data.permissions = data.permissions.filter((r) => r.lifetime === 'remember' && !privatePartition(r.partition))
    data.zoom = data.zoom.filter((r) => !privatePartition(r.partition))
  }
  const askingTabs = () => askingDownloads().map((live) => live.row.tabId)
  return { register, recordVisit, attachSession, permissionState, applyZoom, rememberZoom, forgetPartition, downloadPath, askingTabs, askInWindow, moveDownloads, snapshot, stop }
}

module.exports = { createBrowserData }
