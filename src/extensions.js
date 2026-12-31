'use strict'
// Unpacked Chrome extensions, loaded into every persistent session from <data>/extensions.
// Electron implements webRequest, storage, content scripts, messaging and service workers itself; the APIs it lacks
// (tab and navigation events, windows, notifications, browserAction, privacy) are shimmed by preload-extension.js
// over IPC, in extension pages and service workers, with this module as the other end.
const fs = require('node:fs')
const crypto = require('node:crypto')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { app, net, webContents, webFrameMain, ipcMain, screen, BrowserWindow, Notification, WebContentsView } = require('electron')
const log = require('./log').scope('extensions')
const { iconOf } = require('./extension-icon')

const err = (code, message) => Object.assign(new Error(message), { code })
const WINDOW_ID = 1
const MIN_POPUP = { width: 150, height: 60 }
// Built-in extensions are installed from their release page when missing and updated from it while Skiff runs.
const BUILTIN = [{ name: 'uBlock Origin', release: 'https://api.github.com/repos/gorhill/uBlock/releases/latest' }]
const CHECK_DELAY = 60e3
const CHECK_EVERY = 6 * 3600e3
const RETRY_MISSING = 5 * 60e3
// A built-in extension's pages wait this long for its background page to start filtering, so a broken one never blocks browsing for good.
const READY_CAP = 15e3
// A page's first script waits this long for the background pages to take its navigation event.
const ACK_CAP = 300
const CRASH_WINDOW = 120e3
const CRASH_LIMIT = 5

function pickReleaseAsset(assets = []) {
  const zips = (assets || []).filter((a) => typeof a?.name === 'string' && /\.zip$/i.test(a.name))
  const stable = zips.filter((a) => !/(?:^|[-_.])(flask|beta|alpha|rc|dev|canary|nightly)(?:[-_.]|\d|$)/i.test(a.name))
  return stable.find((a) => /chrom(?:e|ium)/i.test(a.name))
    || zips.find((a) => /chrom(?:e|ium)/i.test(a.name))
    || stable[0]
    || zips[0]
    || null
}

// A CRX2/CRX3 package is a short header followed by an ordinary zip archive.
function crxToZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return null
  if (buf[0] === 0x50 && buf[1] === 0x4b) return buf
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'Cr24') return null
  const version = buf.readUInt32LE(4)
  const offset = version === 3 ? 12 + buf.readUInt32LE(8) : version === 2 && buf.length >= 16 ? 16 + buf.readUInt32LE(8) + buf.readUInt32LE(12) : -1
  if (offset < 0 || offset + 2 > buf.length || buf[offset] !== 0x50 || buf[offset + 1] !== 0x4b) return null
  return buf.subarray(offset)
}

function storeUrl(url, chromeVersion = process.versions.chrome || '130.0.0.0') {
  const match = typeof url === 'string' && /^https:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore)\/detail\/(?:[^/]+\/)?([a-p]{32})(?:[/?#]|$)/.exec(url)
  if (!match) return null
  return `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${encodeURIComponent(chromeVersion)}&acceptformat=crx2,crx3&x=id%3D${match[1]}%26uc`
}

async function extractZip(source, dest, { platform = process.platform, run } = {}) {
  const exec = run || ((file, args) => new Promise((resolve, reject) => execFile(file, args, { windowsHide: true }, (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(stdout)))))
  if (platform === 'win32') {
    try { await exec('tar', ['-xf', source, '-C', dest]); return } catch {}
    const script = `Expand-Archive -LiteralPath '${source.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`
    await exec('powershell', ['-NoProfile', '-Command', script])
    return
  }
  await exec('unzip', ['-q', '-o', source, '-d', dest])
}

function createExtensions({ dataDir, hooks, builtin = BUILTIN }) {
  const dir = path.join(dataDir, 'extensions')
  const preload = path.join(__dirname, 'preload-extension.js')
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))
  const unpackedClientHints = path.join(__dirname, 'client-hints').replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`)
  const clientHintsDir = fs.existsSync(unpackedClientHints) ? unpackedClientHints : path.join(__dirname, 'client-hints')
  const isInternal = (extOrPath) => {
    const p = typeof extOrPath === 'string' ? extOrPath : extOrPath?.path
    return Boolean(p && norm(p) === norm(clientHintsDir))
  }
  const sessions = new Map()
  // Per session and extension folder: { state: starting | down | ready | failed, release, crashes }. Only built-ins hold page loads until ready.
  const running = new Map()
  const pending = new Map()
  const css = new Map()
  const popups = new Map()
  let popup = null
  let popupOwner = null
  let popupRect = null
  let popupTimer = null
  const windows = new Map()
  const authWindows = new Set()
  let nextWindowId = WINDOW_ID + 1
  let timer = null
  let updating = null
  const builtins = builtin.map((b) => ({ name: b.name, release: b.release, state: 'installing', error: '' }))
  const builtinOf = (name) => builtins.find((b) => b.name === name)
  const folders = () => fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => !name.startsWith('.')).map((name) => path.join(dir, name)).filter((folder) => fs.existsSync(path.join(folder, 'manifest.json'))).sort() : []
  const manifestOf = (folder) => JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'))
  function nameOf(folder, manifest) {
    const key = /^__MSG_(.+)__$/.exec(manifest.name)?.[1]
    if (!key) return manifest.name
    try {
      const messages = JSON.parse(fs.readFileSync(path.join(folder, '_locales', manifest.default_locale || 'en', 'messages.json'), 'utf8'))
      return Object.entries(messages).find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1].message || manifest.name
    } catch { return manifest.name }
  }
  const popupOf = (ext) => {
    if (popups.has(ext.path)) return popups.get(ext.path)
    const action = ext.manifest.browser_action || ext.manifest.action || {}
    return action.default_popup || ''
  }
  const info = (ext) => {
    const m = ext.manifest
    const b = builtinOf(ext.name)
    const live = statusOf(ext.path)
    return { id: ext.id, name: ext.name, version: ext.version, description: m.description || '', path: ext.path, icon: iconOf(ext.path, m), popup: popupOf(ext), options: m.options_ui?.page || m.options_page || '', builtin: Boolean(b), state: live === 'failed' ? 'failed' : live === 'down' ? 'restarting' : b ? b.state : 'ready', error: live === 'failed' ? 'The background page keeps crashing' : b ? b.error : '' }
  }
  // Every session has the same extensions, so the first one, loaded at start, answers for the list.
  const mainSession = () => [...sessions.keys()][0]
  const partitionOf = (ses) => sessions.get(ses) || ''
  const find = (id) => { const ext = mainSession()?.extensions.getExtension(id); return ext && !isInternal(ext) ? ext : null }
  const byName = (name) => mainSession()?.extensions.getAllExtensions().find((x) => !isInternal(x) && x.name === name) || null
  const listChanged = () => hooks.listChanged?.()

  const instancesOf = (ses) => { let m = running.get(ses); if (!m) running.set(ses, m = new Map()); return m }
  const statusOf = (folder) => { let worst = ''; for (const m of running.values()) { const s = m.get(folder)?.state; if (s === 'failed') return s; if (s === 'down') worst = s } return worst }
  function hold(ses, promise) {
    let set = pending.get(ses)
    if (!set) pending.set(ses, set = new Set())
    set.add(promise)
    promise.then(() => set.delete(promise))
  }
  function markReady(ses, folder) {
    const inst = running.get(ses)?.get(folder)
    if (!inst || inst.state === 'ready') return
    inst.state = 'ready'
    inst.release?.()
    if (!isInternal(folder)) listChanged()
  }
  function forget(ses, folder) {
    const inst = running.get(ses)?.get(folder)
    if (!inst) return
    running.get(ses).delete(folder)
    inst.release?.()
  }

  // Loads one folder into a session. Built-in and internal extensions hold the session's page loads until ready
  // (or READY_CAP passes); any other extension is ready once loaded.
  async function load(ses, folder, { crashes = [], crashed = false } = {}) {
    let name = ''
    try { name = manifestOf(folder).name } catch { /* load reports it */ }
    const internal = isInternal(folder)
    const waitReady = Boolean(builtinOf(name)) || internal
    forget(ses, folder)
    const inst = { state: crashed ? 'down' : 'starting', crashes, release: null }
    instancesOf(ses).set(folder, inst)
    if (waitReady) {
      hold(ses, new Promise((resolve) => {
        const timer = setTimeout(() => { console.warn(`${name} did not report ready in ${READY_CAP / 1000}s in ${partitionOf(ses)}; loading pages anyway`); markReady(ses, folder) }, READY_CAP)
        inst.release = () => { clearTimeout(timer); inst.release = null; resolve() }
      }))
    }
    const t = Date.now()
    try {
      const loaded = await ses.extensions.loadExtension(folder, { allowFileAccess: false })
      log.info('extension loaded', { name: loaded.name, id: loaded.id, version: loaded.version, partition: partitionOf(ses), ms: Date.now() - t })
      if (!waitReady && running.get(ses)?.get(folder) === inst) markReady(ses, folder)
      else if (internal && webContents.getAllWebContents().some((wc) => !wc.isDestroyed() && wc.session === ses && wc.getType() === 'backgroundPage' && wc.getURL().startsWith(loaded.url) && !wc.isLoading())) markReady(ses, folder)
      return loaded
    } catch (e) {
      log.error('extension load failed', { folder: path.basename(folder), partition: partitionOf(ses), err: e.stack })
      console.error(`Extension at ${folder} did not load: ${e.message}`)
      if (running.get(ses)?.get(folder) === inst) forget(ses, folder)
      return null
    }
  }

  // Called for every persistent session Skiff creates; extensions are per session, so each gets its own copy.
  function attach(ses, partition) {
    if (sessions.has(ses)) return ready(ses)
    ses.registerPreloadScript({ type: 'service-worker', filePath: preload })
    if (!partition.startsWith('persist:')) return ready(ses)
    sessions.set(ses, partition)
    ses.registerPreloadScript({ type: 'frame', filePath: preload })
    serve(ses)
    log.debug('attach session', { partition })
    const done = (async () => {
      const t = Date.now()
      if (fs.existsSync(path.join(clientHintsDir, 'manifest.json'))) await load(ses, clientHintsDir)
      const found = folders()
      for (const folder of found) await load(ses, folder)
      log.info('extensions ready', { partition, folders: found.length, loaded: ses.extensions.getAllExtensions().filter((ext) => !isInternal(ext)).length, ms: Date.now() - t })
    })()
    hold(ses, done)
    return done
  }
  // Resolves once the session's extensions are loaded and the built-in ones filter; at once for sessions that have none.
  async function ready(ses) {
    while (pending.get(ses)?.size) await Promise.all([...pending.get(ses)])
  }

  // Electron never restarts a crashed or killed background page, and the session then filters nothing; reload that
  // extension in that session only (same folder, so the id and its storage stay) and hold page loads until it is back.
  function crashed(wc, reason) {
    const ses = wc.session
    const url = wc.getURL()
    if (!sessions.has(ses) || !url.startsWith('chrome-extension://')) return
    const ext = ses.extensions.getExtension(url.slice(19).split('/')[0])
    const inst = ext && running.get(ses)?.get(ext.path)
    if (!inst || inst.state === 'down' || inst.state === 'failed') return
    const now = Date.now()
    const crashes = [...inst.crashes.filter((t) => now - t < CRASH_WINDOW), now]
    console.error(`${ext.name} background page in ${partitionOf(ses)} is gone (${reason})`)
    ses.extensions.removeExtension(ext.id)
    closeWindowsOf(ses, ext.id)
    if (popupOwner === ext.path) closePopup()
    if (crashes.length > CRASH_LIMIT) {
      forget(ses, ext.path)
      instancesOf(ses).set(ext.path, { state: 'failed', crashes, release: null })
      listChanged()
      return
    }
    load(ses, ext.path, { crashes, crashed: true }).then(listChanged)
    listChanged()
  }
  app.on('web-contents-created', (_e, wc) => {
    wc.on('render-process-gone', (_ev, details) => { if (wc.getType() === 'backgroundPage' && details.reason !== 'clean-exit') crashed(wc, details.reason) })
    wc.on('did-finish-load', () => {
      if (wc.getType() !== 'backgroundPage') return
      const url = wc.getURL()
      if (!url.startsWith('chrome-extension://')) return
      const ext = wc.session.extensions.getExtension(url.slice(19).split('/')[0])
      if (ext && isInternal(ext)) markReady(wc.session, ext.path)
    })
  })

  const extensionPages = (ses) => webContents.getAllWebContents().filter((wc) => {
    if (wc.isDestroyed() || wc.session !== ses) return false
    const url = wc.getURL()
    if (!url.startsWith('chrome-extension://')) return false
    return !isInternal(ses.extensions.getExtension(url.slice(19).split('/')[0]))
  })
  // An extension's service worker only hears an event while it runs; one Chromium stopped has none of its listeners.
  const extensionWorkers = (ses) => Object.keys(ses.serviceWorkers.getAllRunning()).map((versionId) => ses.serviceWorkers.getWorkerFromVersionID(Number(versionId))).filter((worker) => worker?.scriptURL.startsWith('chrome-extension://'))
  function send(target, name, args) {
    try { target.send('skiff:extension-event', name, ...args) } catch { /* the page or worker is going away */ }
  }
  function emit(ses, name, ...args) {
    for (const target of [...extensionPages(ses), ...extensionWorkers(ses)]) send(target, name, args)
  }
  // Sessions whose background pages missed an ack deadline: frames there stop waiting until one answers again, so a busy or hung extension costs one wait, not one per frame.
  const slow = new Set()
  // Like emit; the background pages also acknowledge, and the promise resolves once each has run its listeners, or after ACK_CAP.
  let ackSeq = 0
  const acks = new Map()
  function emitAcked(ses, name, details) {
    const all = extensionPages(ses)
    const pages = all.filter((wc) => wc.getType() === 'backgroundPage')
    for (const target of [...all.filter((wc) => !pages.includes(wc)), ...extensionWorkers(ses)]) send(target, name, [details])
    if (!pages.length) return Promise.resolve()
    return new Promise((resolve) => {
      const token = ++ackSeq
      let left = pages.length
      const finish = () => { clearTimeout(timer); acks.delete(token); resolve() }
      const timer = setTimeout(() => { slow.add(ses); finish() }, ACK_CAP)
      acks.set(token, () => { if (--left === 0) finish() })
      for (const wc of pages) wc.send('skiff:extension-event-acked', name, token, details)
    })
  }
  const frameStates = new WeakMap()
  const frameStateOf = (wc) => { let st = frameStates.get(wc); if (!st) frameStates.set(wc, st = { frames: new Map(), waiting: new Map() }); return st }

  const frameIdOf = (frame) => (frame && frame.parent ? frame.frameTreeNodeId : 0)
  const frameDetails = (wc, frame) => ({ tabId: wc.id, frameId: frameIdOf(frame), parentFrameId: frame?.parent ? frameIdOf(frame.parent) : -1, url: frame?.url || wc.getURL(), timeStamp: Date.now() })

  // Wires one tab's webContents to the event stream the extension pages of its session listen to.
  function watchTab(wc) {
    const ses = wc.session
    const tab = (extra = {}) => ({ ...hooks.tabInfo(wc.id), ...extra })
    emit(ses, 'tabs.onCreated', tab())
    // Chrome fires onBeforeNavigate for every frame and again for each redirect target. uBlock Origin builds a host's
    // scriptlets from it, so a redirect (youtube.com to www.youtube.com) or an iframe would commit with none.
    const beforeNavigate = (event) => {
      if (event.isSameDocument) return
      const frame = event.isMainFrame ? wc.mainFrame : event.frame
      if (frame) emit(ses, 'webNavigation.onBeforeNavigate', { ...frameDetails(wc, frame), url: event.url })
    }
    wc.on('did-redirect-navigation', beforeNavigate)
    wc.on('did-start-navigation', (event) => {
      beforeNavigate(event)
      if (!event.isMainFrame || event.isSameDocument) return
      emit(ses, 'tabs.onUpdated', wc.id, { status: 'loading', url: event.url }, tab({ status: 'loading', url: event.url }))
    })
    wc.on('did-frame-navigate', (_e, url, _code, _text, isMainFrame, processId, routingId) => {
      const frame = isMainFrame ? wc.mainFrame : webFrameMain.fromId(processId, routingId)
      const done = emitAcked(ses, 'webNavigation.onCommitted', { ...frameDetails(wc, frame), url, transitionType: 'link', transitionQualifiers: [] })
      const key = `${processId}:${routingId}`
      const st = frameStateOf(wc)
      st.frames.set(key, { url, done })
      for (const wake of st.waiting.get(key) || []) wake()
      if (isMainFrame) emit(ses, 'tabs.onUpdated', wc.id, { url }, tab({ url }))
    })
    wc.on('did-navigate-in-page', (_e, url, isMainFrame, processId, routingId) => {
      const frame = isMainFrame ? wc.mainFrame : webFrameMain.fromId(processId, routingId)
      emit(ses, 'webNavigation.onHistoryStateUpdated', { ...frameDetails(wc, frame), url, transitionType: 'link', transitionQualifiers: [] })
    })
    wc.on('dom-ready', () => emit(ses, 'webNavigation.onDOMContentLoaded', frameDetails(wc, wc.mainFrame)))
    wc.on('did-frame-finish-load', (_e, isMainFrame, processId, routingId) => {
      const frame = isMainFrame ? wc.mainFrame : webFrameMain.fromId(processId, routingId)
      emit(ses, 'webNavigation.onCompleted', frameDetails(wc, frame))
      if (isMainFrame) emit(ses, 'tabs.onUpdated', wc.id, { status: 'complete' }, tab())
    })
    wc.on('page-title-updated', (_e, title) => emit(ses, 'tabs.onUpdated', wc.id, { title }, tab({ title })))
    wc.once('destroyed', () => {
      for (const key of [...css.keys()]) if (key.startsWith(`${wc.id}:`)) css.delete(key)
      emit(ses, 'tabs.onRemoved', wc.id, { windowId: WINDOW_ID, isWindowClosing: false })
    })
  }

  const activated = (wc) => emit(wc.session, 'tabs.onActivated', { tabId: wc.id, windowId: WINDOW_ID })
  // Focus handed from one Skiff window to another reports the new window's id from its own focus event; -1 means it left Skiff, which is known once it settles.
  const focusLeft = () => setTimeout(() => { if (!BrowserWindow.getFocusedWindow()) for (const ses of sessions.keys()) emit(ses, 'windows.onFocusChanged', -1) }, 100)
  const windowFocus = (focused) => { if (focused) for (const ses of sessions.keys()) emit(ses, 'windows.onFocusChanged', WINDOW_ID); else focusLeft() }

  const boundsOf = (b) => ({ top: b.y, left: b.x, width: b.width, height: b.height })
  const windowInfo = (ses, populate = false) => {
    const win = hooks.window()
    return { id: WINDOW_ID, focused: Boolean(win?.isFocused()), incognito: false, type: 'normal', state: win?.isFullScreen() ? 'fullscreen' : 'normal', alwaysOnTop: false, ...boundsOf(win?.getBounds() || { x: 0, y: 0, width: 0, height: 0 }), ...(populate && ses ? { tabs: queryTabs({}, ses) } : {}) }
  }
  const popupTabInfo = (id, wc) => ({ id: wc.id, windowId: id, active: true, highlighted: true, url: wc.getURL(), title: wc.getTitle(), status: wc.isLoading() ? 'loading' : 'complete', incognito: false })
  const popupInfo = (id, entry, populate = false) => ({ id, focused: entry.win.isFocused(), incognito: false, type: 'popup', state: 'normal', alwaysOnTop: false, ...boundsOf(entry.win.getBounds()), ...(populate && !entry.win.isDestroyed() ? { tabs: [popupTabInfo(id, entry.win.webContents)] } : {}) })
  const popupsOf = (ses) => [...windows].filter(([, entry]) => entry.ses === ses)

  // A popup window shows only the extension's own pages; closing it by hand reports windows.onRemoved as removing it does.
  function openPopupWindow(ses, ext, props) {
    const target = [].concat(props.url || [])[0]
    const url = target === undefined ? null : new URL(target, ext.url)
    if (!url || url.protocol !== 'chrome-extension:' || url.host !== new URL(ext.url).host) throw err('bad_params', 'A popup window opens one page of the extension itself')
    const parent = hooks.window()
    const near = parent?.getBounds()
    const width = Math.round(props.width || 400)
    const height = Math.round(props.height || 600)
    const left = props.left ?? (near ? near.x + near.width - width - 16 : undefined)
    const top = props.top ?? (near ? near.y + 40 : undefined)
    const win = new BrowserWindow({
      parent: parent || undefined, show: false, title: ext.name, width, height, autoHideMenuBar: true, minimizable: false, maximizable: false, fullscreenable: false,
      ...(left === undefined ? {} : { x: Math.round(left), y: Math.round(top) }),
      webPreferences: { partition: partitionOf(ses), sandbox: true, contextIsolation: false, nodeIntegration: false }
    })
    const id = nextWindowId++
    const entry = { win, ses, extensionId: ext.id }
    windows.set(id, entry)
    const wc = win.webContents
    const own = (href) => { try { const u = new URL(href); return u.protocol === 'chrome-extension:' && u.host === url.host } catch { return false } }
    wc.setWindowOpenHandler(({ url: opened }) => { if (/^https?:/.test(opened)) hooks.createTab({ url: opened, active: true }, { session: ses }); return { action: 'deny' } })
    for (const name of ['will-navigate', 'will-redirect']) wc.on(name, (e, href) => { if (!own(href)) e.preventDefault() })
    win.on('focus', () => emit(ses, 'windows.onFocusChanged', id))
    win.on('blur', focusLeft)
    win.once('closed', () => { windows.delete(id); emit(ses, 'windows.onRemoved', id) })
    wc.loadURL(url.href).catch(() => {})
    if (props.focused === false) win.showInactive()
    else { win.show(); win.focus() }
    return popupInfo(id, entry)
  }
  function updateWindow(ses, id, info = {}) {
    const entry = windows.get(id)
    if (!entry || entry.ses !== ses) return id === WINDOW_ID ? windowInfo() : null
    const b = entry.win.getBounds()
    entry.win.setBounds({ x: Math.round(info.left ?? b.x), y: Math.round(info.top ?? b.y), width: Math.round(info.width ?? b.width), height: Math.round(info.height ?? b.height) })
    if (info.focused) entry.win.focus()
    return popupInfo(id, entry)
  }
  function closeWindowsOf(ses, extensionId) {
    for (const [, entry] of popupsOf(ses)) if (entry.extensionId === extensionId && !entry.win.isDestroyed()) entry.win.destroy()
    for (const entry of [...authWindows]) if (entry.ses === ses && entry.extensionId === extensionId && !entry.win.isDestroyed()) entry.win.destroy()
  }
  function launchWebAuthFlow(ses, ext, details = {}) {
    const target = typeof details?.url === 'string' ? details.url : ''
    if (!/^https?:\/\//.test(target)) throw err('bad_params', 'url must be http or https')
    const redirect = `https://${ext.id}.chromiumapp.org/`
    const interactive = details.interactive !== false
    return new Promise((resolve, reject) => {
      const parent = hooks.window()
      const win = new BrowserWindow({
        parent: parent || undefined, show: interactive, title: ext.name, width: 520, height: 700, autoHideMenuBar: true, minimizable: false, fullscreenable: false,
        webPreferences: { partition: partitionOf(ses), sandbox: true, contextIsolation: true, nodeIntegration: false }
      })
      const entry = { win, ses, extensionId: ext.id }
      authWindows.add(entry)
      const children = new Set()
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        for (const child of children) if (!child.isDestroyed()) child.close()
        if (!win.isDestroyed()) win.close()
        fn(value)
      }
      const watch = (wc) => {
        const check = (event, url) => {
          if (!url?.startsWith(redirect)) return
          event.preventDefault()
          finish(resolve, url)
        }
        wc.on('will-redirect', check)
        wc.on('will-navigate', check)
        wc.on('did-fail-load', (_e, _code, _desc, url) => { if (url?.startsWith(redirect)) finish(resolve, url) })
        wc.setWindowOpenHandler(({ url }) => {
          if (!/^https?:\/\//.test(url)) return { action: 'deny' }
          if (url.startsWith(redirect)) { finish(resolve, url); return { action: 'deny' } }
          return { action: 'allow', overrideBrowserWindowOptions: { parent: win, width: 500, height: 660, autoHideMenuBar: true, webPreferences: { partition: partitionOf(ses), sandbox: true, contextIsolation: true, nodeIntegration: false } } }
        })
        wc.on('did-create-window', (child) => {
          const childEntry = { win: child, ses, extensionId: ext.id }
          children.add(child)
          authWindows.add(childEntry)
          child.once('closed', () => { children.delete(child); authWindows.delete(childEntry) })
          watch(child.webContents)
        })
      }
      watch(win.webContents)
      win.once('closed', () => {
        authWindows.delete(entry)
        if (!settled) { settled = true; for (const child of children) if (!child.isDestroyed()) child.close(); reject(err('cancelled', 'The user did not approve access.')) }
      })
      if (!interactive) {
        win.webContents.once('did-finish-load', () => { if (!settled) finish(reject, err('cancelled', 'User interaction required')) })
        win.webContents.once('did-fail-load', () => { if (!settled) finish(reject, err('cancelled', 'Authorization page could not be loaded')) })
      }
      win.loadURL(target).catch((e) => { if (!settled && !win.isDestroyed()) finish(reject, e) })
    })
  }
  function notify(ses, args) {
    const [named, given] = args
    const [id, options] = typeof named === 'string' ? [named, given] : [String(Date.now()), named]
    if (Notification.isSupported()) {
      const notification = new Notification({ title: String(options?.title ?? ''), body: String(options?.message ?? '') })
      notification.on('click', () => emit(ses, 'notifications.onClicked', id))
      notification.show()
    }
    return id
  }
  function matchesUrl(patterns, url) {
    return [].concat(patterns).some((pattern) => {
      if (pattern === '<all_urls>') return /^(https?|file|ftp|chrome-extension):/.test(url)
      const re = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
      return re.test(url)
    })
  }
  // An extension sees the tabs of its own session only: its filters must not meet another profile's or the incognito space's pages.
  function queryTabs(query = {}, ses) {
    const all = hooks.liveTabs().filter((wc) => wc.session === ses).map((wc) => hooks.tabInfo(wc.id))
    return all.filter((t) => (query.active === undefined || t.active === query.active) && (query.url === undefined || matchesUrl(query.url, t.url)) && (query.windowId === undefined || query.windowId === WINDOW_ID || query.windowId === -2) && (query.title === undefined || matchesUrl(query.title, t.title)))
  }
  const framesOf = (wc) => [wc.mainFrame, ...wc.mainFrame.framesInSubtree.filter((f) => f !== wc.mainFrame)]
  const frameInfo = (wc, frame) => ({ tabId: wc.id, frameId: frameIdOf(frame), parentFrameId: frame.parent ? frameIdOf(frame.parent) : -1, url: frame.url, errorOccurred: false, documentId: frame.frameTreeNodeId })
  const frameByKey = (wc, frameId) => (frameId ? framesOf(wc).find((f) => f.frameTreeNodeId === frameId) : wc.mainFrame)

  // A second insert of the same CSS replaces the first: that one went with the previous document (a tab's next page gets the same CSS, as uBlock Origin's cosmetic filters are per host) or still sits in this one.
  async function insertCSS(wc, details) {
    const frameId = details.frameId || 0
    const key = `${wc.id}:${frameId}:${details.code}`
    await removeCSS(wc, details).catch(() => {})
    if (frameId === 0) {
      css.set(key, await wc.insertCSS(details.code, { cssOrigin: details.cssOrigin || 'author' }))
      return null
    }
    const frame = frameByKey(wc, frameId)
    if (!frame) return null
    const token = `skiff-css-${css.size}-${Date.now()}`
    await frame.executeJavaScript(`(() => { const s = document.createElement('style'); s.dataset.skiff = ${JSON.stringify(token)}; s.textContent = ${JSON.stringify(details.code)}; (document.head || document.documentElement).append(s) })()`, true)
    css.set(key, token)
    return null
  }
  async function removeCSS(wc, details) {
    const frameId = details.frameId || 0
    const key = `${wc.id}:${frameId}:${details.code}`
    const token = css.get(key)
    css.delete(key)
    if (token === undefined) return null
    if (frameId === 0) await wc.removeInsertedCSS(token)
    else await frameByKey(wc, frameId)?.executeJavaScript(`document.querySelector('style[data-skiff=${JSON.stringify(token)}]')?.remove()`, true)
    return null
  }

  ipcMain.on('skiff:extension-ack', (event, token) => {
    slow.delete(event.sender.session)
    acks.get(token)?.()
  })
  ipcMain.on('skiff:extension-ready', (event) => {
    const ses = event.sender.session
    const url = event.senderFrame?.url || ''
    const ext = event.sender.getType() === 'backgroundPage' && url.startsWith('chrome-extension://') ? ses.extensions.getExtension(url.slice(19).split('/')[0]) : null
    if (ext) markReady(ses, ext.path)
  })
  // A web page's first script waits here (sendSync from the frame preload) until the extensions' background pages have
  // taken the frame's webNavigation.onCommitted, so the scriptlets a blocker injects from it land before the page's own scripts.
  ipcMain.on('skiff:frame-start', (event, url) => {
    const wc = event.sender
    const reply = () => { event.returnValue = null }
    if (slow.has(wc.session) || !sessions.has(wc.session) || !extensionPages(wc.session).some((p) => p.getType() === 'backgroundPage')) return reply()
    const key = `${event.processId}:${event.frameId}`
    const st = frameStateOf(wc)
    const known = st.frames.get(key)
    if (known?.url === url) return void known.done.then(reply)
    const wake = () => {
      const entry = st.frames.get(key)
      if (entry?.url !== url) return
      cancel()
      entry.done.then(reply)
    }
    const cancel = () => { clearTimeout(timer); st.waiting.set(key, (st.waiting.get(key) || []).filter((fn) => fn !== wake)) }
    const timer = setTimeout(() => { cancel(); reply() }, ACK_CAP)
    st.waiting.set(key, [...(st.waiting.get(key) || []), wake])
  })

  // The shim's IPC endpoint: only pages and the service worker of a loaded extension may call it.
  const handle = (event, method, args) => {
    const from = (event.serviceWorker ? event.serviceWorker.scriptURL : event.senderFrame?.url) || ''
    const ses = event.serviceWorker ? event.session : event.sender.session
    const id = from.startsWith('chrome-extension://') ? from.slice(19).split('/')[0] : ''
    const ext = id ? ses.extensions.getExtension(id) : null
    if (!ext) throw err('forbidden', 'Not an extension page')
    // Unknown tab ids answer null, as Chrome answers with lastError; extensions ask about their own pages too.
    const wcOf = (tabId) => { const wc = webContents.fromId(tabId); return wc && wc.session === ses && hooks.liveTabs().includes(wc) ? wc : null }
    // A relative address is the extension's own page, as in Chrome.
    const addressed = (props) => (typeof props?.url === 'string' ? { ...props, url: new URL(props.url, ext.url).href } : props)
    const withTab = (tabId, fn) => { const wc = wcOf(tabId); return wc ? fn(wc) : null }
    switch (method) {
      case 'tabs.get': return withTab(args[0], (wc) => hooks.tabInfo(wc.id))
      case 'tabs.getCurrent': return !event.serviceWorker && hooks.liveTabs().includes(event.sender) ? hooks.tabInfo(event.sender.id) : undefined
      case 'tabs.query': return queryTabs(args[0], ses)
      case 'tabs.create': return hooks.createTab(addressed(args[0]) || {}, { session: ses })
      case 'tabs.remove': { for (const tabId of [].concat(args[0])) withTab(tabId, (wc) => hooks.closeTab(wc.id)); return null }
      case 'tabs.update': {
        const [tabId, props] = typeof args[0] === 'number' ? [args[0], addressed(args[1])] : [queryTabs({ active: true }, ses)[0]?.id, addressed(args[0])]
        return withTab(tabId, (wc) => {
          if (props?.url) hooks.navigateTab(wc.id, props.url)
          if (props?.active || props?.highlighted) hooks.activateTab(wc.id)
          return hooks.tabInfo(wc.id)
        })
      }
      case 'tabs.insertCSS': return withTab(args[0], (wc) => insertCSS(wc, args[1] || {}))
      case 'tabs.removeCSS': return withTab(args[0], (wc) => removeCSS(wc, args[1] || {}))
      case 'webNavigation.getFrame': return withTab(args[0]?.tabId, (wc) => { const frame = frameByKey(wc, args[0].frameId || 0); return frame ? frameInfo(wc, frame) : null })
      case 'webNavigation.getAllFrames': return withTab(args[0]?.tabId, (wc) => framesOf(wc).map((frame) => frameInfo(wc, frame)))
      case 'windows.get': { const entry = windows.get(args[0]); return entry?.ses === ses ? popupInfo(args[0], entry, args[1]?.populate) : windowInfo(ses, args[1]?.populate) }
      case 'windows.getCurrent': { const own = popupsOf(ses).find(([, entry]) => entry.win.webContents === event.sender); return own ? popupInfo(own[0], own[1], args[0]?.populate) : windowInfo(ses, args[0]?.populate) }
      case 'windows.getLastFocused': { const focused = popupsOf(ses).find(([, entry]) => entry.win.isFocused()); return focused && (!args[0]?.windowTypes || args[0].windowTypes.includes('popup')) ? popupInfo(focused[0], focused[1], args[0]?.populate) : windowInfo(ses, args[0]?.populate) }
      case 'windows.getAll': {
        const types = args[0]?.windowTypes
        const populate = Boolean(args[0]?.populate)
        return [windowInfo(ses, populate), ...popupsOf(ses).map(([wid, entry]) => popupInfo(wid, entry, populate))].filter((w) => !types || types.includes(w.type))
      }
      case 'windows.update': return updateWindow(ses, args[0], args[1])
      case 'windows.remove': { const entry = windows.get(args[0]); if (entry?.ses === ses) entry.win.close(); return null }
      case 'windows.create': {
        if (args[0]?.type === 'popup') return openPopupWindow(ses, ext, args[0])
        if (args[0]?.url) hooks.createTab({ url: addressed(args[0]).url, active: true }, { session: ses })
        return windowInfo(ses)
      }
      case 'identity.launchWebAuthFlow': return launchWebAuthFlow(ses, ext, args[0])
      case 'notifications.create': return notify(ses, args)
      case 'action.setPopup': {
        const details = args[0] || {}
        if (details.tabId !== undefined || typeof details.popup !== 'string') return null
        let next = ''
        if (details.popup) {
          const url = new URL(details.popup, ext.url)
          if (url.protocol !== 'chrome-extension:' || url.host !== new URL(ext.url).host) throw err('bad_params', 'Popup must belong to the extension')
          next = url.pathname.replace(/^\/+/, '') + url.search + url.hash
        }
        const prev = popupOf(ext)
        popups.set(ext.path, next)
        if (prev !== next) listChanged()
        return null
      }
      case 'action.getPopup': {
        const page = popupOf(ext)
        return page ? new URL(page, ext.url).href : ''
      }
      case 'browserAction.getBadgeText': return ''
      default: return null
    }
  }
  ipcMain.handle('skiff:extension', handle)
  // A service worker's calls reach its own ServiceWorkerMain, not ipcMain; the handler goes on each worker as it starts.
  function serve(ses) {
    const attach = ({ versionId }) => {
      const worker = ses.serviceWorkers.getWorkerFromVersionID(versionId)
      if (!worker) return
      worker.ipc.removeHandler('skiff:extension')
      worker.ipc.handle('skiff:extension', handle)
    }
    ses.serviceWorkers.on('running-status-changed', attach)
    for (const versionId of Object.keys(ses.serviceWorkers.getAllRunning())) attach({ versionId: Number(versionId) })
  }

  // Built-ins come first, as a placeholder while one is not installed yet.
  function list() {
    const ses = mainSession()
    const loaded = ses ? ses.extensions.getAllExtensions().filter((ext) => !isInternal(ext)).map(info) : []
    // While the main session has a crashed built-in unloaded (being reloaded, or given up on) the row stands in for it.
    const placeholder = (b) => {
      const live = statusOf(path.join(dir, slug(b.name)))
      return { id: '', name: b.name, version: '', description: '', path: '', icon: '', popup: '', options: '', builtin: true, state: live === 'failed' ? 'failed' : live === 'down' ? 'restarting' : b.state, error: live === 'failed' ? 'The background page keeps crashing' : b.error }
    }
    return [...builtins.map((b) => loaded.find((e) => e.name === b.name) || placeholder(b)), ...loaded.filter((e) => !e.builtin)]
  }

  // Chromium derives an extension's id from manifest.key when present, else its folder path.
  const originOfBytes = (input) => `chrome-extension://${crypto.createHash('sha256').update(input).digest('hex').slice(0, 32).replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)))}`
  // Origins of every installed extension: what a wipe of a session's site data must leave alone.
  function ownOrigins() {
    const origins = new Set()
    const paths = fs.existsSync(clientHintsDir) ? [clientHintsDir, ...folders()] : folders()
    for (const folder of paths) {
      for (const p of new Set([folder, fs.realpathSync(folder)])) origins.add(originOfBytes(p))
      try { const key = manifestOf(folder).key; if (typeof key === 'string' && key) origins.add(originOfBytes(Buffer.from(key, 'base64'))) } catch {}
    }
    for (const ses of sessions.keys()) for (const ext of ses.extensions.getAllExtensions()) origins.add(ext.url.replace(/\/+$/, ''))
    return [...origins]
  }

  const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'extension'
  const findManifest = (root) => {
    if (fs.existsSync(path.join(root, 'manifest.json'))) return root
    const inner = fs.readdirSync(root).map((name) => path.join(root, name)).filter((p) => fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'manifest.json')))
    if (inner.length !== 1) throw err('bad_params', 'No manifest.json in the extension folder')
    return inner[0]
  }

  // Copies an unpacked folder, zip or crx into <data>/extensions and loads it everywhere. An extension with the same name is
  // replaced under the same folder, which keeps its id and storage; the old copy comes back if the new one fails to load.
  async function add(source) {
    if (typeof source !== 'string' || !source) throw err('bad_params', 'path must name an unpacked extension folder, zip or crx file')
    const stat = fs.statSync(source, { throwIfNoEntry: false })
    if (!stat) throw err('not_found', `No such file: ${source}`)
    let scratch = null
    log.info('add extension', { source: path.basename(source), kind: stat.isFile() ? path.extname(source).slice(1).toLowerCase() || 'file' : 'folder' })
    try {
      let unpacked = source
      if (stat.isFile()) {
        if (!/\.(zip|crx)$/i.test(source)) throw err('bad_params', 'A file must be a .zip or .crx of an unpacked extension')
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-extension-'))
        let archive = source
        if (/\.crx$/i.test(source)) {
          const zip = crxToZip(fs.readFileSync(source))
          if (!zip) throw err('bad_params', 'Not a valid .crx archive')
          archive = path.join(scratch, 'extension.zip')
          fs.writeFileSync(archive, zip)
        }
        await extractZip(archive, scratch)
        unpacked = findManifest(scratch)
      } else unpacked = findManifest(source)
      const manifest = manifestOf(unpacked)
      if (typeof manifest.name !== 'string' || !manifest.name) throw err('bad_params', 'The manifest has no name')
      const name = nameOf(unpacked, manifest)
      const target = path.join(dir, slug(name))
      const previous = path.join(dir, `.${slug(name)}.previous`)
      unload(target)
      fs.mkdirSync(dir, { recursive: true })
      fs.rmSync(previous, { recursive: true, force: true })
      if (fs.existsSync(target)) fs.renameSync(target, previous)
      if (fs.existsSync(previous)) log.info('replacing extension', { name, version: manifest.version })
      fs.cpSync(unpacked, target, { recursive: true })
      const loadAll = async () => { const results = await Promise.all([...sessions.keys()].map((ses) => load(ses, target))); return results.find(Boolean) || null }
      const loaded = await loadAll()
      if (!loaded) {
        log.error('add failed, restoring previous', { name, hadPrevious: fs.existsSync(previous) })
        fs.rmSync(target, { recursive: true, force: true })
        if (fs.existsSync(previous)) {
          fs.renameSync(previous, target)
          await loadAll()
        }
        throw err('bad_params', 'The extension did not load; see the log')
      }
      fs.rmSync(previous, { recursive: true, force: true })
      await Promise.all([...sessions.keys()].map(ready))
      const b = builtinOf(loaded.name)
      if (b) Object.assign(b, { state: 'ready', error: '' })
      listChanged()
      log.info('extension added', { name: loaded.name, id: loaded.id, version: loaded.version })
      return info(loaded)
    } catch (e) {
      log.error('add extension failed', { err: e.stack })
      throw e
    } finally {
      if (scratch) fs.rmSync(scratch, { recursive: true, force: true })
    }
  }

  function unload(folder) {
    popups.delete(folder)
    for (const ses of sessions.keys()) {
      const loaded = ses.extensions.getAllExtensions().find((x) => x.path === folder)
      if (loaded) { ses.extensions.removeExtension(loaded.id); closeWindowsOf(ses, loaded.id) }
      forget(ses, folder)
    }
    if (popupOwner === folder) closePopup()
  }

  // Unloads an extension from every session and deletes its folder.
  async function remove(id) {
    const ext = find(id)
    if (!ext) throw err('not_found', `No extension ${id}`)
    if (builtinOf(ext.name)) throw err('bad_params', `${ext.name} is built in`)
    log.info('remove extension', { id, name: ext.name })
    unload(ext.path)
    if (norm(ext.path).startsWith(norm(dir) + path.sep)) fs.rmSync(ext.path, { recursive: true, force: true })
    listChanged()
    return null
  }

  function fetch(url, { redirects = 5 } = {}) {
    return new Promise((resolve, reject) => {
      const request = net.request({ url, partition: 'favicon-fetch', credentials: 'omit' })
      request.setHeader('User-Agent', 'Skiff')
      request.setHeader('Accept', 'application/octet-stream, application/vnd.github+json, */*')
      request.on('response', (response) => {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.on('data', () => {})
          response.on('end', () => (redirects ? fetch(new URL([].concat(response.headers.location)[0], url).href, { redirects: redirects - 1 }).then(resolve, reject) : reject(err('internal', 'Too many redirects'))))
          return
        }
        if (response.statusCode !== 200) return reject(err('not_found', `${url} answered ${response.statusCode}`))
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => resolve(Buffer.concat(chunks)))
        response.on('error', reject)
      })
      request.on('error', reject)
      request.end()
    })
  }

  // A release page (GitHub's "latest release" JSON) names its Chromium zip asset and version; a Chrome Web Store URL resolves to its CRX; any other address is a zip or crx itself.
  async function resolve(url) {
    if (typeof url !== 'string' || !/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/)/.test(url)) throw err('bad_params', 'url must be an https address of a zip, crx, Chrome Web Store page, or release page')
    const body = await fetch(storeUrl(url) || url)
    const zip = crxToZip(body)
    if (zip) return { zip, version: '' }
    let release
    try { release = JSON.parse(body.toString('utf8')) } catch { throw err('bad_params', `${url} is neither a zip, crx, nor a release page`) }
    const asset = pickReleaseAsset(release.assets)
    if (!asset) throw err('not_found', 'The release has no zip asset')
    return { zipUrl: asset.browser_download_url, version: String(release.tag_name || '').replace(/^v/, '') }
  }

  async function install(resolved) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-extension-'))
    try {
      const file = path.join(scratch, 'extension.zip')
      const raw = resolved.zip || await fetch(resolved.zipUrl)
      fs.writeFileSync(file, crxToZip(raw) || raw)
      return await add(file)
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  }

  // Downloads a zip and adds it; a release page resolves to its zip asset.
  const download = async (url) => install(await resolve(url))

  const newer = (a, b) => {
    const x = a.split('.').map(Number), y = b.split('.').map(Number)
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0)
    return false
  }

  // Installs missing built-ins and replaces installed ones whose release page names a newer version; a release that
  // carries no version only installs. The folder path, and so the extension id and its storage, stay the same across versions.
  function update() {
    if (updating) return updating
    updating = (async () => {
      await ready(mainSession())
      const t = Date.now()
      log.info('update check start', { builtins: builtins.length })
      for (const b of builtins) {
        const current = byName(b.name)
        try {
          const resolved = await resolve(b.release)
          log.debug('update check', { name: b.name, installed: current?.version ?? null, latest: resolved.version || null })
          if (!current || (resolved.version && newer(resolved.version, current.version))) {
            b.state = current ? 'updating' : 'installing'
            listChanged()
            await install(resolved)
            log.info('update installed', { name: b.name, from: current?.version ?? null, to: resolved.version || null })
          }
          b.state = 'ready'
          b.error = ''
        } catch (e) {
          b.state = 'failed'
          b.error = e.message
          console.warn(`${b.name}: ${e.message}`)
          log.warn('update failed', { name: b.name, err: e.stack })
        }
        listChanged()
      }
      log.info('update check done', { ms: Date.now() - t, states: builtins.map((b) => `${b.name}:${b.state}`) })
      updating = null
      schedule()
      return list()
    })()
    return updating
  }

  function schedule(delay = builtins.some((b) => !byName(b.name)) ? RETRY_MISSING : CHECK_EVERY) {
    clearTimeout(timer)
    log.debug('update scheduled', { delayMs: delay })
    timer = setTimeout(update, delay)
  }

  // Called once the main session exists: a missing built-in is installed at once, present ones are checked after startup settles.
  function start() {
    if (!builtins.length) return
    ready(mainSession()).then(() => {
      const missing = builtins.some((b) => !byName(b.name))
      log.info('start', { missing, builtins: builtins.length })
      for (const b of builtins) b.state = byName(b.name) ? 'ready' : 'installing'
      schedule(missing ? 0 : CHECK_DELAY)
    })
  }

  // Opens one of the extension's own pages as a tab; the options page when none is named.
  function open(id, page) {
    const ext = find(id)
    if (!ext) throw err('not_found', `No extension ${id}`)
    const target = page || info(ext).options
    if (typeof target !== 'string' || !target) throw err('bad_params', 'This extension has no options page; pass page')
    return hooks.createTab({ url: new URL(target, ext.url).href, active: true }, null)
  }

  // Takes the popup down without telling the shell, for one about to be replaced.
  function dropPopup() {
    if (!popup) return
    const view = popup
    popup = null
    popupOwner = null
    clearInterval(popupTimer)
    hooks.detachView(view)
    if (view.webContents && !view.webContents.isDestroyed()) view.webContents.close()
  }

  function closePopup() {
    if (!popup) return null
    dropPopup()
    hooks.panel(null)
    return null
  }

  function movePopup(x, y) {
    if (!popup) throw err('not_found', 'No extension popup is open')
    popupRect = { ...popupRect, x, y }
    hooks.placeView(popup, popupRect)
    return null
  }

  // Shows the extension's action popup for the active tab in its own view, sized to its content inside bounds; the shell draws the frame around it and hears each size.
  async function showPopup(id, bounds) {
    const ext = find(id)
    if (!ext) throw err('not_found', `No extension ${id}`)
    const page = info(ext).popup
    const active = hooks.activeTabWebContents()
    if (!active) throw err('not_found', 'No active tab')
    const partition = partitionOf(active.session)
    if (!partition) throw err('not_found', 'Extensions are not available in this tab')
    if (!page) {
      emit(active.session, 'browserAction.onClicked', hooks.tabInfo(active.id))
      return null
    }
    dropPopup()
    const view = new WebContentsView({ webPreferences: { partition, sandbox: true, contextIsolation: false, nodeIntegration: false } })
    view.setBorderRadius(12)
    popup = view
    popupOwner = ext.path
    popupRect = { ...bounds }
    const wc = view.webContents
    wc.on('render-process-gone', (_e, details) => log.error('popup crashed', { id, reason: details.reason, exitCode: details.exitCode }))
    wc.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) hooks.createTab({ url, active: true }, { session: active.session }); return { action: 'deny' } })
    wc.on('before-input-event', (event, input) => {
      if (input.key !== 'Escape' || input.type === 'keyUp' || popup !== view) return
      event.preventDefault()
      closePopup()
    })
    wc.once('destroyed', () => { if (popup === view) closePopup() })
    // Chrome sizes a popup to its content. Measured in an isolated world so LavaMoat scuttling cannot block it:
    // lay the page out narrow to learn the width it needs, then at that width to learn its height, each clamped to bounds.
    const width = 'document.documentElement.scrollWidth'
    const height = '(document.body && (document.body.children.length || document.body.textContent.trim())) ? Math.max(document.body.scrollHeight, ...[...document.body.children].map((e) => e.getBoundingClientRect().bottom + scrollY)) : document.documentElement.scrollHeight'
    const measure = (what) => wc.executeJavaScriptInIsolatedWorld(999, [{ code: `new Promise((resolve) => requestAnimationFrame(() => resolve(${what})))` }], true)
    const wanted = (w, h) => ({ width: Math.max(MIN_POPUP.width, Math.min(bounds.width, Math.ceil(w))), height: Math.max(MIN_POPUP.height, Math.min(bounds.height, Math.ceil(h))) })
    let busy = false
    let refit = false
    const fit = async () => {
      if (popup !== view || wc.isDestroyed()) return
      if (busy) { refit = true; return }
      busy = true
      try {
        const measuring = { ...popupRect, width: MIN_POPUP.width, height: bounds.height }
        hooks.placeView(view, measuring)
        const { width: w } = wanted(await measure(width).catch(() => bounds.width), 0)
        if (popup !== view) return
        hooks.placeView(view, { ...popupRect, width: w, height: bounds.height })
        const { height: h } = wanted(0, await measure(height).catch(() => bounds.height))
        if (popup !== view) return
        popupRect = { ...popupRect, width: w, height: h }
        hooks.placeView(view, popupRect)
        hooks.panel({ id, bounds: popupRect })
      } finally {
        busy = false
        if (refit) { refit = false; fit() }
      }
    }
    // A popup's content can change size after it loads (a wallet's lock screen and its main screen), so what it asks for is checked as it runs.
    const watch = async () => {
      if (busy || popup !== view || wc.isDestroyed()) return
      const [w, h] = await measure(`[${width}, ${height}]`).catch(() => [])
      if (popup !== view || !(w > 0)) return
      const now = wanted(w, h)
      if (now.width > popupRect.width || now.height !== popupRect.height) fit()
    }
    wc.on('did-finish-load', fit)
    hooks.attachView(view)
    hooks.placeView(view, popupRect)
    hooks.panel({ id, bounds: popupRect })
    const url = new URL(page, ext.url)
    url.searchParams.set('tabId', String(active.id))
    await wc.loadURL(url.href).catch(() => {})
    if (popup !== view) return info(ext)
    hooks.focusView(view)
    popupTimer = setInterval(watch, 300)
    return info(ext)
  }

  return { dir, attach, ready, ownOrigins, start, update, list, add, download, remove: (id) => remove(id), open, showPopup, closePopup, movePopup, watchTab, activated, windowFocus, ownsWindow: (win) => [...windows.values()].some((entry) => entry.win === win) || [...authWindows].some((entry) => entry.win === win), tabInfoOf: (wcId) => hooks.tabInfo(wcId), partitionOf }
}

module.exports = { createExtensions, extractZip, pickReleaseAsset, crxToZip, storeUrl }
