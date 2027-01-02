'use strict'
const { app, BrowserWindow, WebContentsView, Menu, ipcMain, session, dialog, safeStorage, net, clipboard, screen, systemPreferences, Notification, globalShortcut, nativeImage, nativeTheme, desktopCapturer, powerMonitor } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const { fileURLToPath, pathToFileURL } = require('node:url')
const { AsyncLocalStorage } = require('node:async_hooks')
const S = require('./state')
const F = require('./favicons')
const { createImporter } = require('./importer')
const { createVault } = require('./migration')
const { watchShellFiles } = require('./watch-shell')
const { createExtensions } = require('./extensions')
const { createAi, browserTools, handleMcp } = require('./ai')
const { createAgentSkill } = require('./agent-skill')
const { createMachines } = require('./machines')
const { createConversations, bbServers } = require('./conversation')
const { createDriver } = require('./driver')
const { createDriverAgent } = require('./driver-agent')
const { createAgentBrowser } = require('./agent-browser')
const { shell } = require('electron')
const { autoUpdater } = require('electron-updater')
const { createQuit, createUpdates } = require('./updates')
const { createReleaseWatch } = require('./release-watch')
const { spawn } = require('node:child_process')
const { createRegistry, schemaFor, validateSchema } = require('./commands')
const settingsCatalog = require('./settings-catalog')
const { createComponents } = require('./components')
const { createBrowserData } = require('./browser-data')
const { createPageFeatures } = require('./page-features')
const { createAccess } = require('./access')
const { createTranscripts } = require('./transcripts')
const { createSync } = require('./sync')
const { createSyncServer } = require('./sync-server')
const D = require('./desktops')
const frontApp = require('./front-app')
const WF = require('./win-fullscreen')
const { createHttpAuth } = require('./http-auth')
const { createPasskey } = require('./passkey')
const { createJsPrompt } = require('./js-prompt')
const { buildPageContextMenu, createExternalUrlHandler, createCertHandler, createDevicePicker, errorPageUrl, reservedShortcut } = require('./page-basics')

app.setName('Skiff')
app.setPath('userData', process.env.SKIFF_DATA ? path.resolve(process.env.SKIFF_DATA) : path.join(app.getPath('appData'), 'Skiff'))
// Chromium 156 keeps the WebGPU feature atomic-vec2u-min-max behind this; drop it on Electron 46, where it is on by default.
app.commandLine.appendSwitch('enable-unsafe-webgpu')
// That switch also puts experimental WebGPU names on every page, and Electron adds a CSS property with its own name. No other browser has either, and captchas list both.
app.commandLine.appendSwitch('disable-blink-features', 'WebGPUExperimentalFeatures,ElectronCSSCornerSmoothing')
// Chrome gives an extension's service worker WebHID and Electron does not; without it a wallet waits for its Ledger forever.
app.commandLine.appendSwitch('enable-blink-features', 'WebHIDOnServiceWorkers')
// What Chromium itself sends: the major version only, and neither Electron's name nor Skiff's. Cross-site frames, workers and a popup's first page always read this one, so a page given another would contradict its own frames.
const userAgent = app.userAgentFallback.replace(/ (?:Electron|Skiff)\/\S+/g, '').replace(/(Chrome\/\d+)\S*/, '$1.0.0.0')
app.userAgentFallback = userAgent

const dataDir = app.getPath('userData')
const log = require('./log')
const diag = require('./diagnostics')
const logDir = process.env.SKIFF_DATA ? path.join(dataDir, 'logs') : app.getPath('logs')
log.init({ dir: logDir })
log.captureConsole()
const logger = log.scope('main')
const shellDir = path.join(dataDir, 'shell')
const stateFile = path.join(dataDir, 'state.json')
const faviconDir = path.join(dataDir, 'favicons')
const bundledShell = path.join(__dirname, '..', 'shells', 'layer')
const chatDir = path.join(__dirname, '..', 'chat')
const controlDir = path.join(__dirname, '..', 'control')
const chooseSpaceDir = path.join(__dirname, '..', 'choose-space')
const toolsDir = path.join(__dirname, '..', 'components', 'browser-tools')
let safeMode = process.argv.includes('--safe-mode')
const previewMode = process.argv.includes('--component-preview')
if (previewMode) process.on('SIGTERM', () => app.quit())
const trustedFiles = new WeakMap()
// The shell page whose call is running, carried through component bridges, so ui.menu opens over that page's window.
const shellCaller = new AsyncLocalStorage()
const surfaceLoads = new WeakMap()
const previews = new Map()
let commandNotice = false
const registry = createRegistry({ changed: () => {
  if (commandNotice) return
  commandNotice = true
  queueMicrotask(() => { commandNotice = false; if (state) pushAi('commands-changed', null) })
} })
let components, browserData, pageFeatures, access, transcripts, sync, syncServer
let applyingSync = false
const toolSections = ['settings', 'history', 'downloads', 'profiles', 'folders', 'sites', 'sync', 'components', 'grants', 'transcripts', 'page', 'commands']
let splitBounds = null
let roleSpace = null
let installingShell = false
// skiff://tab/<id> links to one of Skiff's own tabs, so an agent can send the user straight to the tab it needs them in (to sign in, say).
const tabLink = (url) => /^skiff:\/\/tab\/([\w-]+)\/?$/i.exec(url)?.[1] ?? null
const isLink = (url) => /^https?:\/\//i.test(url) || tabLink(url) !== null
const pendingUrls = process.argv.filter(isLink)
app.on('open-url', (event, url) => {
  event.preventDefault()
  if (!isLink(url)) return
  if (state && win) openExternalUrls([url]).catch(console.error)
  else pendingUrls.push(url)
})
const SPARKLE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="#8b5cf6" d="M8 0c.6 4.2 3.8 7.4 8 8-4.2.6-7.4 3.8-8 8-.6-4.2-3.8-7.4-8-8 4.2-.6 7.4-3.8 8-8z"/></svg>'
const { CODES } = S

let state
let win = null
let windowReady = Promise.resolve()
let deskMode = false
// macOS desktops (null off macOS): tabs belong to one. Each desktop has a desk window of its own, never on every desktop, so macOS slides a desktop's own pages in and out. `win`, `shown`, `attached`, `slide`, `laidOutSpace` and `ignoring` are those of the window of the current desktop, `deskId`; the windows of the other desktops wait in `parked`, each with its own values of them.
let desktops = null
let deskId = null
const parked = new Map()
// Sign-in popups a page opened with window.open; plain windows in the page's session.
const popupWindows = new Set()
// The web contents of tabs a page opened (window.open, a link to a new tab), which Chromium made and loads itself, each with the opener's tab id.
const openedPages = new WeakMap()
// Set when the quit cleanup starts, whether by before-quit or an update install; Electron then destroys every page itself, which must not close their tabs.
let quitting = false
// Desk windows between their close and closed events; their pages may be destroyed with them, which must not close their tabs.
const closingWindows = new Set()
let attached = null
let shown = []
let pageBounds = null
// The tab whose page asked for element full screen (a video's button): its view covers the whole window until it leaves.
let htmlFullscreen = null
// True on Windows while another app (full-screen game or video) covers the desk's monitor, so float overlays stay out of the way.
let externalFullscreen = false
let winFullscreen = null
let fullscreenTimer = null
const floatsHidden = () => Boolean(htmlFullscreen || externalFullscreen)
let walkTimer
let saveTimer = null
let pageVisible = true
let importer
let vault
let filling = false
let watcher = null
const overlays = new Map()
const pageToolRequests = new Map()
const frames = new Map()
// A control layer view per agent-driven tab on screen, and where each agent cursor last was (window CSS pixels).
const controls = new Map()
const cursors = new Map()
// Frame view -> the state push it has seen.
const seen = new WeakMap()
let pushed = 0
let soonTimer = null
// A desk space switch in flight: view -> {from, to, leaving}, stepped from start.
let slide = null
let laidOutSpace = null
let laidOutPrivate = null
let heading = 0
let warmTimer = null
let frameSpec = null
const views = new Map()
const runtime = new Map()
const streams = new Set()
// The views of tabs that show a page of Skiff's own, not a web page.
const ownViews = new WeakSet()
const agentViews = new WeakSet()
// Agent tabs are parked in this window while they are not on screen, so they keep painting and a DevTools screenshot works.
let agentWin = null
const PARKED = { x: 0, y: 0, width: 1280, height: 800 }
const noDesk = () => ({ hit: [], capture: false, preview: null, animate: true, only: null, avoid: null })
let desk = noDesk()
let ignoring = false
let pointerTimer = null
let lastPointer = null
let pointerMovedAt = 0
let pointerDirty = true
// Skiff is in front while its desk window, or a floating overlay clicked after it, has the keyboard.
let inFront = false
// The window the open extension popup lies in: the Buoy's float when it shows, else the desk window.
let popupHost = null
const popupWindow = () => { const o = overlays.get('buoy'); return o?.shown && !o.host.isDestroyed() ? o.host : win }
let raisedAt = 0
let shellLoads = 0
let ai = null
// Conversations of bb threads that agent tabs name, read and answered through the bb CLI.
let conversations = null
let api = null

const tabOfContents = (wcId) => [...views].find(([, view]) => view.webContents.id === wcId)?.[0]
const extensions = createExtensions({
  dataDir,
  hooks: {
    liveTabs: () => [...views.values()].filter((view) => !ownViews.has(view)).map((view) => view.webContents).filter((wc) => !wc.isDestroyed()),
    activeTabWebContents: () => (attached && !ownViews.has(attached) ? attached.webContents : null),
    window: () => win,
    tabInfo(wcId) {
      const id = tabOfContents(wcId)
      const tab = id ? S.findTab(state, id) : null
      const wc = views.get(id)?.webContents
      const peers = tab ? S.visibleTabs(state, tab.spaceId) : []
      return { id: wcId, windowId: 1, index: Math.max(0, peers.findIndex((t) => t.id === id)), active: attached?.webContents.id === wcId, highlighted: attached?.webContents.id === wcId, selected: attached?.webContents.id === wcId, pinned: Boolean(tab?.favorite), url: wc?.getURL() || tab?.url || '', title: wc?.getTitle() || tab?.title || '', status: wc?.isLoading() ? 'loading' : 'complete', incognito: Boolean(tab && S.isIncognito(state, tab.spaceId)), audible: false, discarded: false, autoDiscardable: true }
    },
    // An extension opening a page gets a tab beside the one it was called from, in that page's session.
    createTab(props, sender) {
      const opener = props.openerTabId !== undefined ? S.findTab(state, tabOfContents(props.openerTabId)) : null
      const active = S.activeTab(state)
      const partition = opener?.sessionPartition || (sender && extensions.partitionOf(sender.session)) || active?.sessionPartition || 'persist:main'
      const spaceId = opener?.spaceId || [...state.tabs].find((t) => t.sessionPartition === partition && !S.isIncognito(state, t.spaceId))?.spaceId || state.activeSpaceId
      const created = S.createTab(state, { url: props.url || 'about:blank', spaceId, parentId: opener?.id, activate: props.active !== false }, Date.now())
      created.sessionPartition = partition
      changed()
      const wc = views.get(created.id)?.webContents
      return wc ? extensions.tabInfoOf(wc.id) : { id: -1, windowId: 1, url: created.url, title: created.title, active: false }
    },
    closeTab: (wcId) => call('tabs.close', { id: tabOfContents(wcId) }),
    navigateTab: (wcId, url) => call('tabs.navigate', { id: tabOfContents(wcId), url }),
    activateTab: (wcId) => call('tabs.activate', { id: tabOfContents(wcId) }),
    attachView: (view) => (popupHost = popupWindow()).contentView.addChildView(view),
    detachView: (view) => { if (!popupHost.isDestroyed()) popupHost.contentView.removeChildView(view) },
    placeView: (view, bounds) => view.setBounds(edgeBounds(bounds)),
    focusView: (view) => {
      const buoy = overlays.get('buoy')
      if (buoy?.shown) focusShell(buoy)
      view.webContents.focus()
    },
    panel: (data) => {
      const zoom = win?.webContents.getZoomFactor() || 1
      const bounds = data && Object.fromEntries(Object.entries(data.bounds).map(([key, n]) => [key, n / zoom]))
      for (const wc of shellContents()) sendEvent(wc, 'extension-panel', data && { ...data, bounds })
    },
    listChanged: () => { for (const wc of shellContents()) sendEvent(wc, 'extensions-changed', null) }
  },
  // SKIFF_BUILTIN_EXTENSIONS, a JSON list of {name, release}, replaces the built-in set; "[]" turns it off.
  ...(process.env.SKIFF_BUILTIN_EXTENSIONS ? { builtin: JSON.parse(process.env.SKIFF_BUILTIN_EXTENSIONS) } : {})
})

function loadState() {
  if (!fs.existsSync(stateFile)) return S.load()
  try {
    return S.load(JSON.parse(fs.readFileSync(stateFile, 'utf8')))
  } catch {
    fs.renameSync(stateFile, `${stateFile}.bad-${Date.now()}`)
    return S.load()
  }
}

function renameWithRetry(from, to) {
  const waits = process.platform === 'win32' ? [0, 10, 30, 60] : [0]
  for (let i = 0; i < waits.length; i++) {
    if (waits[i]) {
      const end = Date.now() + waits[i]
      while (Date.now() < end) {}
    }
    try { fs.renameSync(from, to); return } catch (error) {
      if (i === waits.length - 1 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
    }
  }
}

function flush() {
  clearTimeout(saveTimer)
  saveTimer = null
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(S.persistable(state)))
  renameWithRetry(`${stateFile}.tmp`, stateFile)
}

function save() {
  saveTimer ??= setTimeout(flush, 500)
}

// A link still waiting for its space is in none, and named by what it waits for, for the shell and for anyone who reads the state.
const live = (t) => ({ loading: false, canGoBack: false, canGoForward: false, ...t, ...(t.needsSpace && { spaceId: null, title: 'Choose a space' }), ...runtime.get(t.id) })
// Whether the user is looking at Skiff, and at this tab in it.
const frontNow = () => (deskMode ? inFront : Boolean(win?.isFocused()))
const looking = (id) => S.activeTab(state)?.id === id && frontNow()
let borrowed = null // {tabId, app}: the tab a link from another app opened and the app that was in front, while closing the tab should hand the front back
// Whether wheel deltas follow the fingers (macOS "natural scrolling"); an absent setting is the macOS default, on.
// ponytail: read once at launch; a change in System Settings applies after a restart.
const naturalScroll = process.platform !== 'darwin' || (() => {
  try { return require('node:child_process').execFileSync('defaults', ['read', '-g', 'com.apple.swipescrolldirection'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== '0' } catch { return true }
})()
// The first download of a tab that waits on the user for a place; published only, never saved.
function agentSave(requests, id) {
  const [first, ...rest] = requests?.filter((r) => r.tabId === id) ?? []
  if (!first) return null
  const { tabId, ...request } = first
  return { agentSave: { ...request, more: rest.length } }
}
const snapshot = () => {
  const rects = S.arrange(state, state.settings.tabLayout)
  const data = browserData?.snapshot()
  return { ...state, previousTabId: S.previousTabId(state, Date.now()), inFront: frontNow(), naturalScroll, safeMode, splitBounds, update: updates.state() ?? undefined, browserData: data, deskOnly: desk.only, tabs: state.tabs.map((t) => ({ ...live(t), bucket: S.bucketOf(t), ...agentSave(data?.saveRequests, t.id), ...(rects[t.id] && { desk: { ...t.desk, ...rects[t.id] } }) })) }
}
const sseFrame = (snap) => `event: state\ndata: ${JSON.stringify(snap)}\n\n`

// Frames hear about state only while shown, so a push costs the shown windows; catchUpFrames serves one that shows again.
function pushState() {
  clearTimeout(soonTimer)
  soonTimer = null
  // ponytail: full snapshot per change; send patches if state grows past a few hundred tabs
  const snap = snapshot()
  pushed++
  for (const wc of [win?.webContents, ...[...overlays.values()].map((o) => o.host.webContents), ...ownContents()]) sendEvent(wc, 'state', snap)
  for (const view of shown) {
    if (!seen.has(view)) continue
    sendEvent(view.webContents, 'state', snap)
    seen.set(view, pushed)
  }
  for (const res of streams) res.write(sseFrame(snap))
  components?.emit('state', snap)
}

const watchState = diag.stateWatcher(S.activeTab)

function changed() {
  if (borrowed && S.activeTab(state)?.id !== borrowed.tabId) borrowed = null
  watchState(state)
  save()
  if (installingShell) return
  syncView()
  pushState()
  if (!applyingSync) sync?.notifyLocalChange()
  if (deskMode) warmTimer ??= setTimeout(prewarm, 500)
}

// A loading page reports titles, icons and progress in bursts, so those reach the shells at most once a frame.
function changedSoon() {
  save()
  soonTimer ??= setTimeout(pushState, 16)
  if (!applyingSync) sync?.notifyLocalChange()
}

function catchUpFrames() {
  const late = shown.filter((view) => seen.has(view) && seen.get(view) !== pushed)
  if (!late.length) return
  const snap = snapshot()
  for (const view of late) {
    sendEvent(view.webContents, 'state', snap)
    seen.set(view, pushed)
  }
}

// Last border radius set on an attached view, cleared on detach so re-attaching reapplies it once without redundant CALayer updates.
const viewRadius = new WeakMap()
const sameRect = (a, b) => Boolean(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)
const applyBounds = (view, bounds) => { if (!sameRect(view.getBounds(), bounds)) view.setBounds(bounds) }
const applyRadius = (view, radius) => {
  if (radius === undefined || viewRadius.get(view) === radius) return
  view.setBorderRadius(radius)
  viewRadius.set(view, radius)
}

// A page view is in the window of its desktop only; one that moves or goes leaves a parked window.
function leaveParked(view) {
  for (const rec of parked.values()) {
    if (!rec.shown.includes(view)) continue
    rec.win.contentView.removeChildView(view)
    viewRadius.delete(view)
    rec.shown = rec.shown.filter((v) => v !== view)
    if (rec.attached === view) rec.attached = null
  }
}

function unshow(view) {
  leaveParked(view)
  const move = slide?.moves.get(view)
  slide?.moves.delete(view)
  if (!shown.includes(view) && !move?.leaving) return
  win.contentView.removeChildView(view)
  viewRadius.delete(view)
  shown = shown.filter((v) => v !== view)
}

function destroyView(id) {
  pageFeatures?.beforeDestroy(id)
  answerRequest(id)
  const view = views.get(id)
  if (!view) return
  views.delete(id)
  runtime.delete(id)
  if (htmlFullscreen === id) setHtmlFullscreen(null)
  unshow(view)
  if (agentViews.has(view)) agentWin?.contentView.removeChildView(view)
  if (attached === view) attached = null
  agentBrowser.release(id)
  destroyControl(id)
  cursors.delete(id)
  if (view.webContents && !view.webContents.isDestroyed()) view.webContents.close()
}

function destroyFrame(id) {
  const view = frames.get(id)
  frames.delete(id)
  conversations?.unwatch(id)
  unshow(view)
  if (!view.webContents.isDestroyed()) view.webContents.close()
}

function shellView(preferences) {
  const view = new WebContentsView({ webPreferences: { ...shellWebPreferences(), transparent: true, ...preferences } })
  view.setBackgroundColor('#00000000')
  guardShell(view.webContents)
  return view
}

// macOS's panel type floats over full-screen apps without activating Skiff; the default process transform would hide the Dock icon.
function floatWindow() {
  const host = new BrowserWindow({
    show: false, frame: false, transparent: true, hasShadow: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, hiddenInMissionControl: true, acceptFirstMouse: true, roundedCorners: false, backgroundColor: '#00000000',
    // A tool window on Windows: Chromium stops drawing a window it finds wholly under an ordinary one, and a float is as large as the desk.
    ...(process.platform === 'darwin' ? { type: 'panel' } : process.platform === 'win32' ? { type: 'toolbar' } : {}), webPreferences: shellWebPreferences()
  })
  host.setAlwaysOnTop(true, process.platform === 'win32' ? 'pop-up-menu' : 'floating')
  if (process.platform === 'win32') {
    try { host.setVisibleOnAllWorkspaces(true) } catch {}
  } else {
    host.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  }
  guardShell(host.webContents)
  host.on('blur', focusLeft)
  return host
}

// A frame takes clicks only where it said (ui.setFrame); a press on the rest of it goes, with the moves and release that follow, to whatever is below.
const frameHits = new WeakMap()
const heldThrough = new WeakMap()
const inRect = (r, x, y) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height

function solidAt(view, x, y) {
  const b = view.getBounds()
  if (!inRect(b, x, y)) return false
  const hit = frameHits.get(view)
  return !hit || hit.some((r) => inRect(r, x - b.x, y - b.y))
}

// x, y in the desk window; the view below the frame there, or the shell under every view.
function below(view, x, y) {
  const under = shown.slice(0, shown.indexOf(view)).findLast((v) => solidAt(v, x, y))
  return under ? { wc: under.webContents, x: under.getBounds().x, y: under.getBounds().y } : { wc: win.webContents, x: 0, y: 0 }
}

function throughFrame(view, mouse) {
  if (!['mouseDown', 'mouseUp', 'mouseMove'].includes(mouse.type) || !win) return null
  const b = view.getBounds()
  const x = b.x + mouse.x
  const y = b.y + mouse.y
  // Hover stays with the frame, so its own parts light and unlight; a release outside it may never arrive, so a move with no button down ends a held press.
  if (mouse.type === 'mouseMove' && !['left', 'middle', 'right'].includes(mouse.button)) heldThrough.delete(view)
  if (mouse.type === 'mouseDown') heldThrough.set(view, desk.capture || solidAt(view, x, y) ? null : below(view, x, y))
  const to = heldThrough.get(view)
  if (mouse.type === 'mouseUp') heldThrough.delete(view)
  if (!to || to.wc.isDestroyed()) return null
  const held = mouse.type === 'mouseMove' ? [`${mouse.button}ButtonDown`] : []
  return () => to.wc.sendInputEvent({ ...mouse, x: x - to.x, y: y - to.y, modifiers: [...(mouse.modifiers || []), ...held] })
}

function createFrame(id) {
  // It lies under its page and loads beside it, and a view that navigates takes the keyboard unless told not to.
  const view = shellView({ focusOnNavigation: false })
  loadSurface(view.webContents, roleFile('frame', path.join(shellRoot(), frameSpec.file), S.findTab(state, id)?.spaceId), { query: { tab: id } })
  frames.set(id, view)
  view.webContents.on('did-navigate', () => frameHits.delete(view))
  view.webContents.on('before-mouse-event', (event, mouse) => {
    const pass = throughFrame(view, mouse)
    if (pass) {
      event.preventDefault()
      return pass()
    }
    if (mouse.type === 'mouseDown') pressOutside()
  })
  // It asks for the state itself once loaded.
  seen.set(view, pushed)
  return view
}

// The control layer: a transparent view over a page an agent holds. Until the user takes the tab over (and while the agent is not done) it veils the page, draws the agent's cursor and swallows the user's mouse (keys are dropped in the page's before-input-event); when the user has the tab, or an agent asks for it, it is only a strip across the top; when only a download of the agent's waits for a place, it is only the card that asks.
const STRIP = 44
const CARD_WIDTH = 444
// Each save card's height as its page measured it.
const cardHeights = new Map()
function cardBounds({ tab, bounds }) {
  const width = Math.min(bounds.width, CARD_WIDTH)
  return { x: bounds.x + Math.round((bounds.width - width) / 2), y: bounds.y, width, height: Math.min(bounds.height, cardHeights.get(tab.id) ?? 220) }
}
const picking = new Map()
function controlMode(tab) {
  if (!tab) return null
  // While the user picks an element of the page for the conversation, the page is theirs.
  if (picking.has(tab.id)) return null
  if (tab.agentRequest) return 'request'
  if (tab.agent && tab.agentControl !== 'user' && tab.agentState !== 'done') return 'lock'
  if (browserData?.askingTabs().includes(tab.id)) return 'save'
  // In a desk window the frame's rail says who has the tab and offers Take over and Give back, so the page needs no strip of its own.
  return tab.agent && tab.agentControl === 'user' && !frameSpec ? 'user' : null
}

function createControl(id) {
  const view = shellView()
  const wc = view.webContents
  loadSurface(wc, path.join(controlDir, 'control.html'), { query: { tab: id } }).catch(console.error)
  wc.on('did-finish-load', () => { if (cursors.has(id)) sendEvent(wc, 'agent-cursor', { ...cursors.get(id), ms: 0 }) })
  controls.set(id, view)
  // It asks for the state itself once loaded.
  seen.set(view, pushed)
  return view
}

// The user pressed a key on a locked page: the layer offers Take over, and takes the keyboard so Tab reaches it and the user's shortcuts (which the page's guard also drops) work again.
function blocked(id) {
  const view = controls.get(id)
  if (!view || view.webContents.isDestroyed()) return
  sendEvent(view.webContents, 'agent-blocked', null)
  view.webContents.focus()
}

function destroyControl(id) {
  const view = controls.get(id)
  if (!view) return
  controls.delete(id)
  cardHeights.delete(id)
  unshow(view)
  if (!view.webContents.isDestroyed()) view.webContents.close()
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// What the user sees of an agent's call: the cursor glides to the target before the click lands, a ripple, a highlight on the field typed into. A page nobody is looking at draws nothing and waits for nothing.
const visual = {
  async glide(id, point) {
    const zoom = views.get(id)?.webContents.getZoomFactor() ?? 1
    const to = { x: point.x * zoom, y: point.y * zoom }
    const from = cursors.get(id)
    cursors.set(id, to)
    const view = controls.get(id)
    if (!view || !shown.includes(view) || view.webContents.isLoading()) return
    // Quick enough not to slow the agent down, slow enough to follow: at most 300ms, and the click lands as the cursor arrives.
    const ms = from ? Math.round(Math.min(300, 120 + Math.hypot(to.x - from.x, to.y - from.y) * 0.25)) : 200
    sendEvent(view.webContents, 'agent-cursor', { ...to, ms })
    await sleep(ms + 20)
  },
  ripple(id, point) {
    const zoom = views.get(id)?.webContents.getZoomFactor() ?? 1
    sendEvent(controls.get(id)?.webContents, 'agent-ripple', { x: point.x * zoom, y: point.y * zoom })
  },
  highlight(id, rect) {
    const zoom = views.get(id)?.webContents.getZoomFactor() ?? 1
    sendEvent(controls.get(id)?.webContents, 'agent-highlight', rect && { x: rect.x * zoom, y: rect.y * zoom, width: rect.width * zoom, height: rect.height * zoom })
  }
}
const agentBrowser = createAgentBrowser({ contentsOf: (id) => { const tab = S.findTab(state, id); if (!tab) return null; const view = views.get(id) || createView(tab); parkAgents(); return view.webContents }, awake: (id) => { const view = views.get(id); if (view) wake(view) }, visual })

function readFrame(shellJson) {
  const f = shellJson?.frame
  if (!S.isObject(f) || typeof f.file !== 'string' || f.file !== path.basename(f.file) || !fs.statSync(path.join(shellRoot(), f.file), { throwIfNoEntry: false })?.isFile()) return null
  const inset = (key) => (Number.isFinite(f[key]) && f[key] >= 0 ? f[key] : 0)
  return { file: f.file, top: inset('top'), right: inset('right'), bottom: inset('bottom'), left: inset('left') }
}

// A click in a tab's page means the user is using it, so the guess behind its reroute offer was right.
function clickedPage(id, view) {
  const tab = S.findTab(state, id)
  if (!tab?.intent || views.get(id) !== view) return
  delete tab.intent
  changedSoon()
}

// A tab that shows a page of Skiff's own, with the shell's bridge: a conversation, whose title and icon the core owns, or the question which space a link opens in.
function createOwnView(tab) {
  const view = new WebContentsView({ webPreferences: shellWebPreferences() })
  const wc = view.webContents
  guardShell(wc)
  wc.on('before-mouse-event', (_e, mouse) => {
    if (mouse.type === 'mouseDown') pressOutside()
    if (mouse.type === 'mouseDown') clickedPage(tab.id, view)
    if (deskMode && mouse.type === 'mouseDown' && views.get(tab.id) === view && S.activeTab(state)?.id !== tab.id) call('tabs.activate', { id: tab.id }).catch(console.error)
  })
  if (tab.needsSpace) {
    // The page's own background, or the desktop shows through the view until its first frame.
    view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#151515' : '#ffffff')
    loadSurface(wc, path.join(chooseSpaceDir, 'choose-space.html'), { query: { id: tab.id } }).catch(console.error)
  } else loadSurface(wc, roleFile('chat', path.join(chatDir, 'chat.html'), tab.spaceId), { query: { id: tab.url.slice('skiff://chat/'.length) } })
  ownViews.add(view)
  views.set(tab.id, view)
  return view
}

// Picking a space moves the tab, then shows it there, so the page stays in front of the user.
function moveToSpaceMenu(id) {
  const tab = S.findTab(state, id)
  if (!tab) return []
  const targets = state.spaces.filter((space) => (space.id !== tab.spaceId || tab.userPeek) && Boolean(space.incognito) === S.isIncognito(state, tab.spaceId))
  if (!targets.length) return []
  const move = async (spaceId) => {
    await rpc('tabs.move', { id, spaceId })
    await rpc('tabs.activate', { id })
  }
  return [{ label: 'Move to Space', submenu: targets.map((space) => ({ label: space.name, click: () => move(space.id).catch(console.error) })) }]
}

const errorPageFile = path.join(__dirname, 'error-page.html')
const errorPagePrefix = pathToFileURL(errorPageFile).href
const openExternalApp = createExternalUrlHandler({ dialog, shell, getWindow: () => win })
const certHandler = createCertHandler({ dialog, getWindow: () => win })
const devicePicker = createDevicePicker({ dialog, getWindow: () => win })
const jsPrompt = createJsPrompt({ BrowserWindow, ipcMain, fallbackWindow: () => win })

const pagePreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false }

// opened: the web contents of a window a page opened, which this tab takes over with whatever Chromium loads in it.
function createView(tab, opened) {
  if (tab.chat || tab.needsSpace) return createOwnView(tab)
  const { id } = tab
  const partition = tab.sessionPartition || 'persist:main'
  const ses = getSession(partition)
  const view = new WebContentsView(opened ? { webContents: opened } : { webPreferences: { ...pagePreferences, partition, ...(tab.agent && { backgroundThrottling: false }) } })
  if (tab.agent) adoptAgentView(view)
  const wc = view.webContents
  browserData?.applyZoom(wc, tab)
  views.set(id, view)
  pageFeatures?.attach(tab, view)
  extensions.watchTab(wc)
  devicePicker.attachWebContents(wc)
  const update = (fields, live) => {
    const t = S.findTab(state, id)
    if (!t || views.get(id) !== view) return
    Object.assign(t, fields)
    runtime.set(id, { ...runtime.get(id), ...live })
    changedSoon()
  }
  const navigated = (fields) => {
    const history = { canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward() }
    const url = wc.getURL()
    // A tab with a web address keeps it while it shows a blob: document, so a restart still has something to load.
    const known = S.lasting(S.findTab(state, id)?.url || '')
    update(/^https?:/.test(url) || (S.isPage(url) && !known) ? { url, ...fields } : {}, history)
    wc.send('skiff:swipe-page', { back: history.canGoBack, forward: history.canGoForward })
  }
  wc.on('page-title-updated', (_e, title) => { if (!S.findTab(state, id)?.customTitle) update({ title: title.slice(0, 300) }) })
  let origin = F.originOf(tab.url)
  wc.on('page-favicon-updated', async (_e, urls) => {
    const url = urls.find((u) => /^https?:/.test(u))
    const t = S.findTab(state, id)
    if (!url || !t) return
    const from = origin
    const fetch = (u, init) => wc.session.fetch(u, init)
    const favicon = await (S.isIncognito(state, t.spaceId) ? F.dataIcon(fetch, url, wc.getURL()) : F.saveIcon(faviconDir, fetch, url, wc.getURL())).catch(() => '')
    if (favicon && origin === from && favicon !== S.findTab(state, id)?.favicon) update({ favicon })
  })
  // Pinch is a visual zoom, as in Chrome on the Mac; Ctrl+wheel steps the page zoom.
  const pinch = () => wc.setVisualZoomLevelLimits(1, 3).catch(() => {})
  pinch()
  // A trackpad sends Ctrl+scroll as a burst of events, so one step per 150 ms.
  let zoomedAt = 0
  wc.on('zoom-changed', (_e, dir) => {
    if (Date.now() - zoomedAt < 150) return
    zoomedAt = Date.now()
    zoomStep(wc, dir === 'in' ? 1 : -1)
  })
  wc.on('did-navigate', () => {
    pinch()
    const next = F.originOf(wc.getURL())
    navigated({ ...(next === origin ? {} : { favicon: '' }), ...(loaded && { intent: undefined }) })
    origin = next
    browserData?.applyZoom(wc, tab)
  })
  wc.on('did-navigate-in-page', (_e, _url, isMainFrame) => {
    if (!isMainFrame) return
    navigated()
    const current = S.findTab(state, id)
    if (current) browserData?.recordVisit(current, { url: wc.getURL(), title: wc.getTitle() })
  })
  // A page view takes its own clicks, so the shell never sees a click on a desk window behind the active one.
  wc.on('before-mouse-event', (_e, mouse) => {
    // DevTools input (an agent's click) is reported here too; it is not the user pressing.
    if (agentBrowser.sent(id, mouse)) return
    if (mouse.type === 'mouseDown') pressOutside()
    if (mouse.type === 'mouseDown') clickedPage(id, view)
    if (mouse.type === 'mouseDown' && views.get(id) === view && S.activeTab(state)?.id !== id) call('tabs.activate', { id }).catch(console.error)
  })
  // The user's keys never reach a page an agent is working in. DevTools key events are reported here as well, so the agent's own are told apart by what it is sending.
  // A key the page leaves unhandled falls through to the app menu: an agent's must not run its items (Find, Tools, and on a Mac About), a person's still do.
  let ignoringMenu = false
  wc.on('before-input-event', (event, input) => {
    const agent = agentBrowser.sent(id, input)
    if (agent !== ignoringMenu) wc.setIgnoreMenuShortcuts(ignoringMenu = agent)
    if (agent) return
    const shortcut = reservedShortcut(input, state.settings.shortcuts)
    if (shortcut) {
      event.preventDefault()
      if (shortcut.quit) app.quit()
      else rpc(shortcut.method, shortcut.params)
      return
    }
    if (controlMode(S.findTab(state, id)) === 'lock') {
      event.preventDefault()
      if (input.type === 'keyDown' || input.type === 'rawKeyDown') blocked(id)
    }
  })
  wc.on('did-start-loading', () => update({}, { loading: true }))
  wc.on('enter-html-full-screen', () => setHtmlFullscreen(id))
  wc.on('leave-html-full-screen', () => { if (htmlFullscreen === id) setHtmlFullscreen(null) })
  // A navigation after the first load finished leaves the page the bar opened, so its reroute offer ends.
  let loaded = false
  wc.on('did-stop-loading', () => {
    loaded = true
    if (views.get(id) === view) S.settle(state, id, looking(id))
    update({}, { loading: false })
  })
  wc.on('did-finish-load', () => {
    const current = S.findTab(state, id)
    if (current) browserData?.recordVisit(current, { url: wc.getURL(), title: wc.getTitle() })
  })
  // Track the latest main-frame navigation URL so a stale did-fail-load (for example ERR_BLOCKED_BY_CLIENT
  // from uBlock Origin returning { cancel: true } alongside chrome.tabs.update to document-blocked.html)
  // never clobbers the extension's interstitial page with Skiff's generic error page.
  let lastMainNav = ''
  let failTimer = null
  const trackMainNav = (e) => {
    if (!e.isMainFrame || e.isSameDocument) return
    lastMainNav = e.url
    if (failTimer) { clearTimeout(failTimer); failTimer = null }
  }
  wc.on('did-start-navigation', trackMainNav)
  wc.on('did-redirect-navigation', trackMainNav)
  wc.once('destroyed', () => { if (failTimer) { clearTimeout(failTimer); failTimer = null } })
  wc.on('did-fail-load', (_e, code, description, validatedURL, isMainFrame) => {
    const current = S.findTab(state, id)
    if (!isMainFrame || code === -3 || !current || current.agent || views.get(id) !== view) return
    if (!/^https?:\/\//i.test(validatedURL || '')) return
    if (lastMainNav && lastMainNav !== validatedURL) return
    const showError = () => {
      failTimer = null
      if (wc.isDestroyed() || views.get(id) !== view) return
      if (lastMainNav && lastMainNav !== validatedURL) return
      // A blank window takes the address that failed, so Reload tries it again.
      if (!S.lasting(current.url)) update({ url: validatedURL })
      wc.loadURL(errorPageUrl(errorPageFile, { url: validatedURL, code, description })).catch(() => {})
    }
    if (failTimer) { clearTimeout(failTimer); failTimer = null }
    if (code === -20) failTimer = setTimeout(showError, 250)
    else showError()
  })
  wc.on('will-prevent-unload', (e) => {
    const current = S.findTab(state, id)
    if (quitting || !current || current.agent || views.get(id) !== view) return
    const opts = { type: 'question', message: 'Leave site?', detail: 'Changes you made may not be saved.', buttons: ['Stay', 'Leave'], defaultId: 0, cancelId: 0, noLink: true }
    const answer = win && !win.isDestroyed() ? dialog.showMessageBoxSync(win, opts) : dialog.showMessageBoxSync(opts)
    if (answer === 1) e.preventDefault()
  })
  let hungPrompt = false
  wc.on('unresponsive', () => {
    const current = S.findTab(state, id)
    if (hungPrompt || !current || current.agent || views.get(id) !== view || !shown.includes(view)) return
    hungPrompt = true
    let recovered = false
    const onBack = () => { recovered = true }
    wc.once('responsive', onBack)
    const opts = { type: 'warning', message: 'This page is not responding', detail: current.title || current.url, buttons: ['Wait', 'Reload'], defaultId: 0, cancelId: 0, noLink: true }
    Promise.resolve().then(() => (win && !win.isDestroyed() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts))).then(({ response }) => {
      wc.removeListener('responsive', onBack)
      hungPrompt = false
      if (!recovered && response === 1 && !wc.isDestroyed()) {
        wc.forcefullyCrashRenderer?.()
        wc.loadURL(current.url).catch(() => {})
      }
    }).catch(() => { wc.removeListener('responsive', onBack); hungPrompt = false })
  })
  wc.on('context-menu', (_event, info) => {
    const current = S.findTab(state, id)
    const url = wc.getURL()
    const menu = buildPageContextMenu(info, {
      mac: process.platform === 'darwin',
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      muted: wc.isAudioMuted(),
      canViewSource: /^https?:\/\//i.test(url),
      moveToSpace: moveToSpaceMenu(id),
      replaceMisspelling: (word) => wc.replaceMisspelling(word),
      addToDictionary: (word) => wc.session.addWordToSpellCheckerDictionary(word),
      openInBackground: (href) => {
        if (!current) return
        const created = S.createTab(state, { url: href, spaceId: current.spaceId, parentId: current.id, activate: false }, Date.now())
        created.sessionPartition = current.sessionPartition || 'persist:main'
        changed()
      },
      peekLink: (href) => rpc('peek.open', { url: href, sourceId: id }),
      openInSplit: async (href) => {
        const other = S.createTab(state, { url: href, spaceId: tab.spaceId, activate: false })
        other.sessionPartition = tab.sessionPartition
        await rpc('split.set', { ids: [id, other.id] })
      },
      copyText: (text) => clipboard.writeText(text),
      downloadURL: (href) => wc.downloadURL(href),
      copyImageAt: (x, y) => wc.copyImageAt(x, y),
      undo: () => wc.undo(),
      redo: () => wc.redo(),
      cut: () => wc.cut(),
      copy: () => wc.copy(),
      paste: () => wc.paste(),
      pasteAndMatchStyle: () => wc.pasteAndMatchStyle(),
      selectAll: () => wc.selectAll(),
      lookUp: () => wc.showDefinitionForSelection?.(),
      searchSelection: (text) => {
        if (!current) return
        const searchUrl = (state.settings.searchUrl || S.GOOGLE).replace('%s', encodeURIComponent(text))
        const created = S.createTab(state, { url: searchUrl, spaceId: current.spaceId, parentId: current.id, activate: true }, Date.now())
        created.sessionPartition = current.sessionPartition || 'persist:main'
        changed()
      },
      back: () => rpc('tabs.back', { id }),
      forward: () => rpc('tabs.forward', { id }),
      reload: () => rpc('tabs.reload', { id }),
      openFind: () => rpc('ui.openFind', { id }),
      openReader: () => rpc('ui.openReader', { id }),
      toggleMute: () => rpc('tabs.mute', { id }),
      openSiteControls: () => rpc('ui.openTools', { section: 'sites', id }),
      savePage: () => rpc('tabs.savePage', { id }),
      print: () => rpc('tabs.print', { id }),
      viewSource: () => rpc('tabs.viewSource', { id }),
      inspectElement: (x, y) => wc.inspectElement(x, y)
    })
    Menu.buildFromTemplate(menu).popup({ window: win })
  })
  wc.on('will-navigate', (e) => {
    if (S.isPage(e.url) || /^(?:chrome-extension|view-source:https?):/.test(e.url)) return
    e.preventDefault()
    // bb in a Skiff tab opens an app link by navigating to it.
    if (tabLink(e.url)) return void openExternalUrls([e.url]).catch(console.error)
    openExternalApp(e.url, { partition, pageUrl: wc.getURL() }).catch(console.error)
  })
  // The page keeps a handle on the window it opens and the new page its opener, whatever address it is given or gets later. A sign-in popup (window.open with a size) is a window of its own for a user's tab, and a tab of the agent's for an agent-driven one.
  const openWindow = ({ url, disposition }) => {
    const opener = S.findTab(state, id)
    // Only an agent can have opened it from a page that is locked for the user.
    const driven = Boolean(opener && controlMode(opener) === 'lock')
    if (!S.isPage(url)) openExternalApp(url, { partition, pageUrl: wc.getURL() }).catch(console.error)
    else if (disposition === 'new-window' && !driven) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: pagePreferences } }
    else if (opener) {
      return { action: 'allow', outlivesOpener: true, overrideBrowserWindowOptions: { webPreferences: pagePreferences }, createWindow: ({ webContents }) => {
        const { spaceId, agent, agentThread } = opener
        const created = S.createTab(state, { url, opened: true, spaceId, ...(driven ? { agent, thread: agentThread } : { parentId: id, activate: false }) }, Date.now())
        created.sessionPartition = partition
        openedPages.set(webContents, id)
        createView(created, webContents)
        if (driven) tabNotes.set(id, [tabNotes.get(id), `This page opened a new tab for you: ${created.id}.`].filter(Boolean).join(' '))
        else if (disposition !== 'background-tab' && S.activeTab(state) === opener) S.activateTab(state, { id: created.id }, Date.now())
        changed()
        return webContents
      } }
    }
    return { action: 'deny' }
  }
  wc.setWindowOpenHandler(openWindow)
  wc.on('did-create-window', (child) => {
    popupWindows.add(child)
    child.on('blur', focusLeft)
    child.once('closed', () => popupWindows.delete(child))
    child.webContents.setWindowOpenHandler(openWindow)
  })
  // A page that closes itself (window.close()) takes its webContents with it; the tab closes as it does when the user closes it.
  wc.once('destroyed', () => {
    if (quitting || closingWindows.size || views.get(id) !== view) return
    if (S.findTab(state, id)) closeTabNow({ id })
    destroyView(id)
    changed()
  })
  // The first page of a session waits for its extensions (the built-in blocker has to be filtering), and the incognito space's for its wipe.
  if (!opened) Promise.all([extensions.ready(ses), partition === S.INCOGNITO_PARTITION && incognitoWipe]).then(() => { if (!wc.isDestroyed()) wc.loadURL(tab.url).catch(() => {}) })
  return view
}


// The agent reads a tab's page; one that is not loaded gets a view in the background, as prewarm does, and is read once it stops loading.
async function readTab(tab, options) {
  return pageFeatures.read(tab, options)
}

function pageText(tabId) {
  const tab = tabId === undefined ? S.activeTab(state) : S.findTab(state, tabId)
  const wc = tab && !S.isIncognito(state, tab.spaceId) && views.get(tab.id)?.webContents
  return wc && !wc.isDestroyed() && /^https?:/.test(wc.getURL()) ? pageFeatures.read(tab) : null
}


// A chat's agent is done with the tabs it drove when its turn ends.
const chatStatus = new Map()
function pushAi(name, data) {
  if (name === 'chat') {
    const loading = data.status === 'running'
    if (Boolean(runtime.get(data.tabId)?.loading) !== loading) {
      runtime.set(data.tabId, { ...runtime.get(data.tabId), loading })
      changedSoon()
    }
    const was = chatStatus.get(data.id)
    chatStatus.set(data.id, data.status)
    if (was === 'running' && !loading) {
      // A note for the user's take over or give back is the agent's next turn; its tabs are finished when that one ends.
      if (chatNotes.has(data.id) && data.status === 'ready') sendNotes(data.id)
      else {
        chatNotes.delete(data.id)
        finishDriven(data.id, data.agent)
      }
    }
    const view = views.get(data.tabId)
    if (view && ownViews.has(view)) sendEvent(view.webContents, 'chat', data)
  } else {
    for (const wc of [...shellContents(), ...ownContents()]) sendEvent(wc, name, data)
  }
  for (const res of streams) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
  components?.emit(name, data)
}

const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]
function zoomStep(wc, delta) {
  const now = wc.getZoomFactor()
  const factor = delta === 0 ? 1 : delta > 0 ? ZOOMS.find((z) => z > now + 1e-3) ?? now : ZOOMS.findLast((z) => z < now - 1e-3) ?? now
  wc.setZoomFactor(factor)
  const tab = S.findTab(state, tabOfContents(wc.id))
  if (tab) browserData?.rememberZoom(wc, tab)
  return factor
}

// session.fetch does not report the final URL after redirects, and relative icon links resolve against it.
function pageFetch(url, { signal }) {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, partition: 'favicon-fetch', credentials: 'omit' })
    request.on('redirect', (_status, _method, next) => {
      url = next
    })
    request.on('response', (res) => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, url, body: res }))
    request.on('error', reject)
    signal.addEventListener('abort', () => {
      request.abort()
      reject(signal.reason)
    })
    request.end()
  })
}

// Looking for an icon asks for the tab's own address, which a link still waiting for its space must not have asked for.
const prefetchIcons = F.createPrefetch({ dir: faviconDir, fetch: pageFetch, tabs: () => S.storedTabs(state).filter((t) => !t.needsSpace), changed })

// The frame's insets around a page, and the room `ear` it keeps free above it; with the ear hidden nothing stands there, so the top inset is as thin as the bottom one.
const frameInsets = () => frameSpec && (state.settings.hideEars ? { ...frameSpec, top: frameSpec.bottom, ear: 0 } : { ...frameSpec, ear: frameSpec.top })

function deskLayout() {
  if (!pageVisible) return []
  const tabs = S.shownTabs(state).filter((t) => !desk.only || desk.only.includes(t.id))
  const preview = desk.preview && S.findTab(state, desk.preview.id)
  if (preview && S.isIncognito(state, preview.spaceId) === S.isIncognito(state, state.activeSpaceId) && !tabs.includes(preview)) tabs.push(preview)
  const radius = Math.round(10 * win.webContents.getZoomFactor())
  const f = frameInsets()
  const layoutMode = state.settings.tabLayout
  const rects = S.arrange(state, layoutMode)
  const arranged = ['full', 'nest', 'dolls'].includes(layoutMode)
  const byId = new Map(tabs.map((t) => [t.id, t]))
  const groupRoot = (t) => {
    if (!arranged || !rects[t.id]) return null
    if (rects[t.id].group) return rects[t.id].group
    let cur = t
    const visited = new Set([cur.id])
    for (let parent = byId.get(cur.deskParentId || cur.parentId); parent && rects[parent.id] && !visited.has(parent.id); parent = byId.get(cur.deskParentId || cur.parentId)) {
      visited.add(parent.id)
      cur = parent
    }
    return cur.id
  }
  // Nest and Dolls stack each group of windows in its own order, where the group's front window stands.
  const groupOf = (t) => rects[t.id]?.group ?? t.id
  const at = new Map(tabs.map((t, i) => [groupOf(t), i]))
  tabs.sort((a, b) => at.get(groupOf(a)) - at.get(groupOf(b)) || (rects[a.id]?.rank ?? 0) - (rects[b.id]?.rank ?? 0))
  return tabs.map((t) => {
    const isPreview = t === preview
    const r = isPreview ? desk.preview : rects[t.id] || t.desk || S.defaultDesk(state, t)
    const meta = { tiled: Boolean(r.tiled), covered: Boolean(r.covered), rim: Boolean(r.rim), group: isPreview ? null : groupRoot(t), preview: isPreview }
    // A window with a rim round it has a frame exactly the rim's size, which draws the rim and takes its clicks.
    if (r.rim && f) return { tab: t, bounds: toDip(r), opaque: toDip(r.rim), radius, frame: toDip(r.rim), ...meta }
    // An agent tab's frame is thicker and holds its conversation, so its page is smaller inside the same window.
    const a = f && S.agentInsets(t, r.width, state.settings.agentSide)
    const page = a ? { x: r.x + a.left, y: r.y + a.top, width: Math.max(120, r.width - a.left - a.right), height: Math.max(80, r.height - a.top - a.bottom) } : r
    return { tab: t, bounds: toDip(page), opaque: toDip(r), radius: a ? Math.round(6 * win.webContents.getZoomFactor()) : radius, frame: f && toDip({ x: r.x - f.left, y: r.y - f.top, width: r.width + f.left + f.right, height: r.height + f.top + f.bottom }), ...meta }
  })
}

// The foreground set keeps the windows still on the desk and takes in the active one; it ends with its last window or the desk swapping to incognito.
function trimOnly() {
  const ids = S.shownTabs(state).map((t) => t.id)
  const kept = desk.only.filter((id) => ids.includes(id))
  const active = state.activeTabId
  const next = !kept.length ? null : kept.includes(active) || !ids.includes(active) ? kept : [...kept, active]
  if (JSON.stringify(next) === JSON.stringify(desk.only)) return
  desk.only = next
  soonTimer ??= setTimeout(pushState, 16)
}

// Page views sit below every other child, back to front, each desk window's frame just under its page, so overlays and popups stay on top.
function syncView() {
  if (roleSpace !== state.activeSpaceId) {
    roleSpace = state.activeSpaceId
    queueMicrotask(() => replaceSurfaces({ roles: ['shell', 'launcher', 'frame', 'tablist', 'spaces', 'overview', 'chat', ...toolSections] }).catch(console.error))
  }
  for (const id of [...views.keys()]) if (!S.findTab(state, id)) destroyView(id)
  for (const id of [...frames.keys()]) if (!S.findTab(state, id)) destroyFrame(id)
  // A tab that left the state, however it did, cannot show its save card, so the save window asks instead.
  for (const id of browserData?.askingTabs() ?? []) if (!S.findTab(state, id)) queueMicrotask(() => browserData.askInWindow(id))
  for (const [id] of [...controls]) if (controlMode(S.findTab(state, id)) === null) destroyControl(id)
  if (!win) return parkAgents()
  if (deskMode) {
    const zoom = win.webContents.getZoomFactor()
    const [width, height] = win.getContentSize()
    state.deskSize = { width: width / zoom, height: height / zoom }
    state.deskTop = frameInsets()?.ear || 0
    state.deskFramed = Boolean(frameSpec)
    if (desk.avoid) state.deskAvoid = desk.avoid
    else delete state.deskAvoid
  } else {
    delete state.deskSize
    delete state.deskTop
    delete state.deskFramed
    delete state.deskAvoid
  }
  const spaceChanged = deskMode && laidOutSpace !== null && laidOutSpace !== state.activeSpaceId
  const inIncognito = S.isIncognito(state, state.activeSpaceId)
  const switched = deskMode && laidOutPrivate !== null && laidOutPrivate !== inIncognito
  const order = (id) => state.spaces.findIndex((x) => x.id === id)
  const dir = heading || Math.sign(order(state.activeSpaceId) - order(laidOutSpace)) || 1
  heading = 0
  laidOutSpace = deskMode ? state.activeSpaceId : null
  laidOutPrivate = deskMode ? inIncognito : null
  // A drag belongs to the desk it started on, so switching into or out of incognito ends it where it is.
  if (switched && desk.preview) {
    desk.preview = null
    for (const wc of shellContents()) sendEvent(wc, 'drag-cancel', null)
  }
  if (deskMode && desk.only) trimOnly()
  const tab = S.findTab(state, state.userPeek) || S.activeTab(state)
  let placed = deskMode ? deskLayout() : tab && pageBounds && pageVisible ? [{ tab, bounds: pageBounds, radius: pageBounds.radius }] : []
  const saved = state.splitBySpace?.[state.activeSpaceId]
  const split = saved?.ids.every((id) => S.onDesktop(state, S.findTab(state, id))) ? saved : null
  splitBounds = null
  let splitArea = null
  if (split && pageVisible) {
    const zoom = win.webContents.getZoomFactor()
    const [width, height] = win.getContentSize()
    const area = deskMode ? { x: 12, y: 48, width: width - 24, height: height - 72 } : pageBounds
    if (area) {
      const first = Math.round((area.width - 8) * split.ratio)
      const pair = split.ids.map((id, i) => ({ tab: S.findTab(state, id), bounds: { x: area.x + (i ? first + 8 : 0), y: area.y, width: i ? area.width - first - 8 : first, height: area.height }, radius: 8, group: '__split__' })).filter((p) => p.tab)
      placed = [...placed.filter((p) => !split.ids.includes(p.tab.id)), ...pair]
      if (pair.length === 2) splitArea = area
      splitBounds = { spaceId: state.activeSpaceId, x: area.x / zoom, y: area.y / zoom, width: area.width / zoom, height: area.height / zoom, dividerX: (area.x + first) / zoom, ratio: split.ratio }
    }
  }
  const peek = S.findTab(state, state.userPeek)
  if (peek && pageVisible) {
    const [width, height] = win.getContentSize()
    placed = placed.filter((p) => p.tab.id !== peek.id)
    placed.push({ tab: peek, bounds: { x: Math.round(width * .15), y: 72, width: Math.round(width * .7), height: Math.max(160, height - 144) }, radius: 12 })
  }
  // The page in element full screen, while it is the one in front, is the only thing drawn, over the window's whole content: no frame, ear or neighbour.
  const covering = htmlFullscreen && tab?.id === htmlFullscreen && placed.find((p) => p.tab.id === htmlFullscreen)
  if (htmlFullscreen && !covering) exitHtmlFullscreen()
  if (covering) {
    const [width, height] = win.getContentSize()
    placed = [{ tab: covering.tab, bounds: { x: 0, y: 0, width, height }, radius: 0 }]
  }
  const arranged = deskMode && !covering && ['full', 'nest', 'dolls'].includes(state.settings.tabLayout) ? S.arrangedArea(state) : null
  const f = arranged && frameInsets()
  const fullArea = arranged && toDip(arranged)
  const fullFrameArea = arranged && f && toDip({ x: arranged.x - f.left, y: arranged.y - f.top, width: arranged.width + f.left + f.right, height: arranged.height + f.top + f.bottom })
  placed = S.cullPlaced(placed, { hideEars: Boolean(state.settings.hideEars), fullArea, fullFrameArea, splitArea })
  const parts = placed.map((p) => {
    const mode = controlMode(p.tab)
    return [
      ...(p.frame && !p.hideFrame ? [{ tab: p.tab, view: frames.get(p.tab.id) || createFrame(p.tab.id), bounds: p.frame }] : []),
      ...(!p.hidePage ? [{ tab: p.tab, view: views.get(p.tab.id) || createView(p.tab), bounds: p.bounds, radius: p.radius }] : []),
      ...(mode && !p.hidePage ? [{ tab: p.tab, view: controls.get(p.tab.id) || createControl(p.tab.id), bounds: mode === 'lock' ? p.bounds : mode === 'save' ? cardBounds(p) : { ...p.bounds, height: Math.min(p.bounds.height, STRIP) }, radius: p.radius }] : [])
    ]
  })
  // Windows that share the area touch, so a run of them has its frames under all its pages: a frame's margin would otherwise cover its neighbour's page edge.
  const items = []
  for (let i = 0; i < parts.length; i++) {
    let end = i
    while (end < parts.length && placed[i].tiled && placed[end].tiled) end++
    if (end === i) { items.push(...parts[i]); continue }
    const run = parts.slice(i, end).flat()
    const isFrame = (item) => item.view === frames.get(item.tab.id)
    items.push(...run.filter(isFrame), ...run.filter((item) => !isFrame(item)))
    i = end - 1
  }
  const next = items.map((item) => item.view)
  if (switched && pageVisible && motion()) beginSlide(items, dir)
  else if (switched || !pageVisible) endSlide()
  if (next.length !== shown.length || next.some((view, i) => view !== shown[i])) {
    for (const view of shown) if (!next.includes(view) && !slide?.moves.get(view)?.leaving) {
      win.contentView.removeChildView(view)
      viewRadius.delete(view)
    }
    const boundsOf = new Map(items.map((item) => [item.view, item.bounds]))
    next.forEach((view, i) => {
      leaveParked(view)
      if (agentViews.has(view)) agentWin?.contentView.removeChildView(view)
      if (!win.contentView.children.includes(view)) {
        const move = slide?.moves.get(view)
        const initial = move ? move.from : boundsOf.get(view)
        if (initial) applyBounds(view, initial)
      }
      if (win.contentView.children[i] !== view) win.contentView.addChildView(view, i)
    })
    shown = next
  }
  for (const { tab: t, view, bounds, radius } of items) {
    const move = slide?.moves.get(view)
    // A window being dragged follows the pointer, not the slide.
    if (move && desk.preview?.id === t.id) slide.moves.delete(view)
    else if (move) move.to = bounds
    if (!slide?.moves.has(view)) applyBounds(view, bounds)
    applyRadius(view, radius)
  }
  if (switched && slide) stepSlide()
  if (next.some((view) => seen.has(view) && seen.get(view) !== pushed)) queueMicrotask(catchUpFrames)
  const view = tab && next.includes(views.get(tab.id)) ? views.get(tab.id) : null
  if (attached !== view) {
    attached = view
    if (view) extensions.activated(view.webContents)
  }
  parkAgents()
  syncDivider()
  pointerDirty = true
}

function setHtmlFullscreen(id) {
  htmlFullscreen = id
  floatsShown()
  syncView()
  focusFullscreenPage()
}

// Becoming full screen can leave the keyboard with the shell, where the page's own Escape and exit keys never arrive.
function focusFullscreenPage() {
  const wc = htmlFullscreen && views.get(htmlFullscreen)?.webContents
  if (wc && !wc.isDestroyed() && !wc.isFocused()) wc.focus()
}

// A page that is not in front cannot keep the window full screen.
function exitHtmlFullscreen() {
  const wc = views.get(htmlFullscreen)?.webContents
  htmlFullscreen = null
  floatsShown()
  if (wc && !wc.isDestroyed()) wc.executeJavaScript('document.fullscreenElement && document.exitFullscreen()', true).catch(() => {})
}

// A float overlay is a window above the others, full-screen ones too, so it hides while a page or external full-screen app covers the screen.
function floatsShown() {
  const hide = floatsHidden()
  for (const o of overlays.values()) {
    if (!o.float || !o.shown || o.host.isDestroyed()) continue
    if (hide) o.host.hide()
    else o.host.showInactive()
  }
}

// A page an agent drives is never left without a window: off screen it sits in a hidden one, painting, so DevTools screenshots and timers keep working.
function adoptAgentView(view) {
  agentViews.add(view)
  view.webContents.setBackgroundThrottling(false)
  view.webContents.on('dom-ready', () => wake(view))
}

function parkAgents() {
  // An update install closes the hidden window before the main one, whose closed handler lands here.
  if (quitting) return
  // A restored idle agent tab has no page until it is shown or driven.
  const agents = state.tabs.filter((t) => t.agent && (views.has(t.id) || t.agentState === 'working'))
  if (!agents.length) {
    agentWin?.destroy()
    agentWin = null
    return
  }
  agentWin ??= new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, width: PARKED.width, height: PARKED.height, paintWhenInitiallyHidden: true })
  for (const tab of agents) {
    const view = views.get(tab.id) || createView(tab)
    if (!agentViews.has(view)) adoptAgentView(view)
    if (shown.includes(view) || agentWin.contentView.children.includes(view)) continue
    leaveParked(view)
    agentWin.contentView.addChildView(view)
    view.setBounds(PARKED)
  }
}

// A page that was never in a visible window gets no frames (no requestAnimationFrame, nothing to capture); an unpainted visit at another size starts them.
// The size changes by 1px only, and the visit is wholly outside the window so nothing painted shows: at 1x1 percentage-wide iframes shrink to nothing, and a hidden cross-site one is not repainted at the restored size before a capture (blank iframes).
function wake(view) {
  if (!win?.isVisible() || !agentWin?.contentView.children.includes(view)) return
  agentWin.contentView.removeChildView(view)
  view.setBounds({ ...PARKED, x: -PARKED.width, width: PARKED.width - 1 })
  win.contentView.addChildView(view, 0)
  win.contentView.removeChildView(view)
  viewRadius.delete(view)
  agentWin.contentView.addChildView(view)
  view.setBounds(PARKED)
}

const SLIDE_MS = 240
const motion = () => desk.animate && !systemPreferences.getAnimationSettings().prefersReducedMotion

// As macOS Spaces: the old space's windows leave the way the swipe went while the new space's come in from the other side; a switch mid-slide starts from wherever each window is.
function beginSlide(items, dir) {
  const [width] = win.getContentSize()
  const shift = (r, by) => ({ ...r, x: r.x + by })
  const old = slide?.moves || new Map()
  clearInterval(slide?.timer)
  const coming = new Set(items.map((item) => item.view))
  const moves = new Map()
  for (const view of [...shown, ...old.keys()]) {
    if (coming.has(view) || moves.has(view) || agentViews.has(view)) continue
    const was = old.get(view)
    moves.set(view, { from: view.getBounds(), to: was?.leaving ? was.to : shift(was?.to || view.getBounds(), -dir * width), leaving: true })
  }
  for (const { view, bounds } of items) moves.set(view, { from: shown.includes(view) || old.has(view) ? view.getBounds() : shift(bounds, dir * width), to: bounds, leaving: false })
  const frame = 1000 / (screen.getDisplayMatching(win.getBounds()).displayFrequency || 60)
  // Started a frame ago, so the step syncView takes at once already moves.
  slide = { moves, start: performance.now() - frame, timer: setInterval(stepSlide, frame) }
}

function stepSlide() {
  const t = Math.min(1, (performance.now() - slide.start) / SLIDE_MS)
  if (t === 1) return endSlide()
  const e = 1 - (1 - t) ** 3
  const at = (a, b) => Math.round(a + (b - a) * e)
  for (const [view, { from, to }] of slide.moves) view.setBounds({ x: at(from.x, to.x), y: at(from.y, to.y), width: at(from.width, to.width), height: at(from.height, to.height) })
}

function endSlide() {
  if (!slide) return
  clearInterval(slide.timer)
  const { moves } = slide
  slide = null
  for (const [view, move] of moves) {
    if (!move.leaving) applyBounds(view, move.to)
    else if (win && !shown.includes(view)) {
      win.contentView.removeChildView(view)
      viewRadius.delete(view)
    }
  }
}

// Every space's windows load in the background a few at a time, so a first switch to a space never waits for a page. A restored agent tab waits until it is shown or driven.
function prewarm() {
  clearTimeout(warmTimer)
  warmTimer = null
  if (!win || !deskMode) return
  const cold = [...new Set(state.spaces.flatMap((space) => S.shownTabs(state, space.id)))].filter((t) => runtime.get(t.id)?.lifecycle !== 'sleeping' && (views.has(t.id) ? frameSpec && !frames.has(t.id) : !t.agent))
  for (const t of cold.slice(0, 3)) {
    if (!views.has(t.id)) createView(t)
    if (frameSpec && !frames.has(t.id)) createFrame(t.id)
  }
  if (cold.length > 3) warmTimer = setTimeout(prewarm, 100)
}

const normFile = (file) => {
  if (!file) return ''
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}
const sameFile = (a, b) => Boolean(a && b && normFile(a) === normFile(b))

function inDir(dir, url) {
  try {
    const base = normFile(dir)
    return normFile(fileURLToPath(url)).startsWith(base.endsWith(path.sep) ? base : base + path.sep)
  } catch {
    return false
  }
}
const inShell = (url) => inDir(shellRoot(), url)

const shellContents = () => [win?.webContents, ...[...overlays.values()].map((o) => o.host.webContents), ...[...frames.values()].map((view) => view.webContents)].filter(Boolean)
// A press on a page, a frame or the desk, or another app taking over, is a click outside whatever floats open (the tab list); the Buoy card keeps its own rules.
const pressOutside = () => { if (deskMode) for (const wc of shellContents()) sendEvent(wc, 'desk-press', null) }
const ownContents = () => [...views.values()].filter((view) => ownViews.has(view)).map((view) => view.webContents)
// A new object each time: BrowserWindow writes show: true into the one it gets, and a view made from that one counts as on screen, drawing at full rate, until it has been shown and hidden once.
const shellWebPreferences = () => ({ preload: path.join(__dirname, 'preload.js'), additionalArguments: [`--skiff-tools-url=${pathToFileURL(toolsDir + path.sep).href}`, `--skiff-icons-url=${pathToFileURL(faviconDir + path.sep).href}`, `--skiff-shell-url=${pathToFileURL(shellRoot() + path.sep).href}`], contextIsolation: true, sandbox: true, nodeIntegration: false })

function guardShell(wc) {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'Escape') return
    const entry = [...overlays].find(([, overlay]) => overlay.shown && overlay.host.webContents === wc)
    if (!entry || entry[1].float) return
    event.preventDefault()
    const [name, overlay] = entry
    const id = overlay.loadOptions?.query?.id
    hideOverlay(name)
    if (['find', 'reader'].includes(name) && id && S.findTab(state, id)) call(`${name}.close`, { id }).catch(console.error)
  })
  wc.on('will-navigate', (e) => {
    if (!trustedFiles.has(wc) || !sameFile(filePath(e.url), trustedFiles.get(wc).file)) e.preventDefault()
  })
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
}

function filePath(url) {
  try { return fileURLToPath(url) } catch { return '' }
}

function roleFile(role, fallback, spaceId = state.activeSpaceId) {
  return (!safeMode && components?.resolve(role, { spaceId }))?.file || fallback
}

function shellRoot() {
  return (!safeMode && components?.resolve('shell', { spaceId: state.activeSpaceId }))?.path || bundledShell
}

function loadSurface(wc, file, options) {
  const previous = surfaceLoads.get(wc)
  const entry = {}
  surfaceLoads.set(wc, entry)
  const start = () => {
    if (surfaceLoads.get(wc) !== entry) return null
    if (wc.isDestroyed()) throw S.err('cancelled', 'Surface closed before navigation')
    const owner = components?.ownerForFile(file) || 'host'
    trustedFiles.set(wc, { file: path.resolve(file), owner, bridge: owner === 'host' ? null : components.bridge(owner), grants: new Set(owner === 'host' ? [] : components.inspect({ id: owner }).grants) })
    return wc.loadFile(file, options)
  }
  // Electron's load promises share navigation events. Let the cancelled load
  // settle before installing the next one's listeners, or its abort can reject
  // the new load even though the new document successfully reaches the renderer.
  if (previous && !wc.isDestroyed()) wc.stop()
  const ready = entry.ready = (previous ? previous.ready.catch(() => {}) : Promise.resolve()).then(start)
  const settled = () => { if (surfaceLoads.get(wc) === entry) surfaceLoads.delete(wc) }
  ready.then(settled, settled)
  if (wc === win?.webContents) windowReady = ready
  return ready
}

function sendEvent(wc, name, data) {
  if (!wc || wc.isDestroyed()) return
  const source = trustedFiles.get(wc)
  if (!source || source.invalid) return
  if (source.owner !== 'host' && !source.grants.has('events:*') && !source.grants.has(`events:${name}`) && !(name === 'settings.changed' && source.owner === data?.owner && source.grants.has('storage'))) return
  wc.send('skiff:event', name, data)
}

function notifyHostSettings({ owner, key, spaceId } = {}) {
  for (const wc of [...shellContents(), ...ownContents()]) {
    const source = trustedFiles.get(wc)
    if (source?.owner === 'host' || source?.grants.has('host.manage')) sendEvent(wc, 'component-settings-changed', { owner, key, spaceId })
  }
}

async function replaceSurfaces({ roles = [], owner, action } = {}) {
  logger.info('replace surfaces', { roles, owner, action })
  if (!win || installingShell) return
  const retiredOwners = new Set(action !== 'bind' && owner ? [owner] : [])
  notifyHostSettings({ owner })
  if (owner && action !== 'bind') for (const wc of [...shellContents(), ...ownContents()]) {
    const source = trustedFiles.get(wc)
    if (source?.owner === owner) source.invalid = true
  }
  const shellFile = roles.includes('shell') ? roleFile('shell', path.join(shellRoot(), 'index.html')) : null
  const shellSource = trustedFiles.get(win.webContents)
  if (shellFile && shellSource && (shellSource.invalid || !sameFile(shellSource.file, shellFile))) retiredOwners.add(shellSource.owner)
  // A space switch can resolve to the same surface. Retire only a real source
  // transition, and never a replacement auxiliary created while its shell loads.
  const retiredAuxiliaries = new Map()
  for (const overlay of overlays.values()) {
    const source = trustedFiles.get(overlay.host.webContents)
    if (!overlay.role && !overlay.component && retiredOwners.has(source?.owner)) retiredAuxiliaries.set(overlay, source)
  }
  const loadChanged = (wc, file, options) => !trustedFiles.get(wc)?.invalid && sameFile(trustedFiles.get(wc)?.file, file) ? Promise.resolve() : loadSurface(wc, file, options)
  if (roles.includes('shell')) {
    watchShell()
    if (shellIsDesk() !== deskMode) {
      closeShellViews()
      await recreateWindow()
      syncView()
      pushState()
      return
    }
    frameSpec = deskMode ? readFrame(manifest()) : null
    for (const [id, rec] of parked) {
      const source = trustedFiles.get(rec.win.webContents)
      if (source?.invalid || !sameFile(source?.file, shellFile) || retiredOwners.has(source.owner)) dropParked(id)
    }
    await loadChanged(win.webContents, shellFile)
  }
  if (roles.includes('frame')) {
    for (const [id, view] of frames) await loadChanged(view.webContents, roleFile('frame', path.join(shellRoot(), frameSpec.file), S.findTab(state, id)?.spaceId), { query: { tab: id } })
  }
  if (roles.includes('chat')) {
    for (const [id, view] of views) {
      const tab = S.findTab(state, id)
      if (tab?.chat) await loadChanged(view.webContents, roleFile('chat', path.join(chatDir, 'chat.html'), tab.spaceId), { query: { id: tab.url.slice('skiff://chat/'.length) } })
    }
  }
  for (const [name, overlay] of overlays) {
    if (overlay.role && roles.includes(overlay.role)) {
      const file = roleFile(overlay.role, overlay.fallback)
      if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) await loadChanged(overlay.host.webContents, file, overlay.loadOptions)
      else hideOverlay(name)
    } else if (owner && overlay.component?.id === owner) {
      try {
        const next = components.surface(overlay.component)
        await loadChanged(overlay.host.webContents, next.file, overlay.loadOptions)
      } catch { hideOverlay(name) }
    } else if (retiredAuxiliaries.has(overlay) && retiredAuxiliaries.get(overlay) === trustedFiles.get(overlay.host.webContents)) {
      hideOverlay(name)
    }
  }
  syncView()
  pushState()
}

async function showHostSurface(file, { name = 'tools', query = {}, bounds, focus = true, role, fallback = file, component } = {}, context = {}) {
  context.signal?.throwIfAborted()
  if (!win) throw S.err('not_found', 'No window is open')
  let overlay = overlays.get(name)
  const created = !overlay
  if (!overlay) overlays.set(name, overlay = { host: shellView(), float: false, bounds: null, hit: null, shown: false, ignoring: false })
  const request = overlay.request = {}
  overlay.component = component
  overlay.role = role
  overlay.fallback = fallback
  overlay.loadOptions = { query: Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])) }
  const target = pathToFileURL(file)
  target.search = new URLSearchParams(overlay.loadOptions.query).toString()
  try {
    if (overlay.host.webContents.getURL() !== target.href) await loadSurface(overlay.host.webContents, file, overlay.loadOptions)
    context.signal?.throwIfAborted()
  } catch (error) {
    if (created && overlays.get(name) === overlay && overlay.request === request) {
      overlays.delete(name)
      if (!overlay.host.webContents.isDestroyed()) overlay.host.webContents.close()
    }
    throw error
  }
  if (!win || overlays.get(name) !== overlay || overlay.request !== request) return null
  overlay.bounds = bounds ? cssBounds(bounds) : null
  overlay.shown = true
  win.contentView.addChildView(overlay.host)
  fitOverlay(overlay)
  if (focus) focusShell(overlay)
  if (name === 'tools') sendEvent(overlay.host.webContents, 'tools-open', query)
  return { name }
}

let dividerPending = false
function syncDivider() {
  if (!splitBounds) { if (overlays.get('split-divider')?.shown) hideOverlay('split-divider'); return }
  const b = splitBounds
  const overlay = overlays.get('split-divider')
  if (overlay?.shown) {
    overlay.bounds = cssBounds({ x: b.dividerX, y: b.y, width: 8, height: b.height })
    fitOverlay(overlay)
    sendEvent(overlay.host.webContents, 'split-bounds', b)
  } else if (!dividerPending) {
    dividerPending = true
    showHostSurface(roleFile('split', path.join(toolsDir, 'split.html')), { name: 'split-divider', role: 'split', fallback: path.join(toolsDir, 'split.html'), bounds: { x: b.dividerX, y: b.y, width: 8, height: b.height }, focus: false }).then(() => {
      sendEvent(overlays.get('split-divider')?.host.webContents, 'split-bounds', splitBounds)
    }).catch(console.error).finally(() => { dividerPending = false })
  }
}

function reloadShell() {
  dropParked()
  frameSpec = deskMode ? readFrame(manifest()) : null
  for (const wc of shellContents()) if (inShell(wc.getURL())) wc.reloadIgnoringCache()
  syncView()
}

function watchShell() {
  watcher?.close()
  watcher = null
  const root = shellRoot()
  // The bundled shell inside app.asar cannot change and fs.watch fails on it.
  if (root.split(path.sep).some((part) => part.endsWith('.asar'))) return
  watcher = watchShellFiles(root, reloadShell)
}

// Recovery and reset both end here: whichever shell is selected now (the bundled Layer in safe mode) replaces the one on screen.
async function showShell() {
  closeShellViews()
  setWindowButtons(true)
  watchShell()
  dropParked()
  if (win && shellIsDesk() !== deskMode) await recreateWindow()
  else if (win) {
    frameSpec = deskMode ? readFrame(manifest()) : null
    await loadSurface(win.webContents, roleFile('shell', path.join(shellRoot(), 'index.html')))
  }
}

function closeShellViews() {
  for (const name of [...overlays.keys()]) hideOverlay(name)
  for (const o of overlays.values()) o.host.webContents.close()
  overlays.clear()
  for (const id of [...frames.keys()]) destroyFrame(id)
  for (const id of [...controls.keys()]) destroyControl(id)
}

function manifest() {
  try {
    return JSON.parse(fs.readFileSync(path.join(shellRoot(), 'shell.json'), 'utf8'))
  } catch {
    return null
  }
}

const shellIsDesk = () => manifest()?.window === 'desk'

// The new window opens before the old one goes, or the app would quit with no window left.
async function recreateWindow() {
  const old = win
  dropParked()
  if (!deskMode) state.window = old.getNormalBounds()
  extensions.closePopup()
  endSlide()
  for (const view of shown) {
    old.contentView.removeChildView(view)
    viewRadius.delete(view)
  }
  shown = []
  attached = null
  try { await createWindow(old.getBounds()) }
  finally { if (!old.isDestroyed()) old.destroy() }
}

// Bounds in DIP; a negative x or y measures from the right or bottom edge, so a corner view follows resizes.
function edgeBounds(b) {
  const [width, height] = win.getContentSize()
  return { x: b.x < 0 ? Math.max(0, width + b.x) : b.x, y: b.y < 0 ? Math.max(0, height + b.y) : b.y, width: Math.min(b.width, width), height: Math.min(b.height, height) }
}
function fitOverlay(o) {
  if (!win || win.isDestroyed() || win.isMinimized()) return
  const [width, height] = win.getContentSize()
  if (width <= 0 || height <= 0) return
  const b = o.bounds ? edgeBounds(o.bounds) : { x: 0, y: 0, width, height }
  if (!o.float) return o.host.setBounds(b)
  const content = win.getContentBounds()
  // Windows parks minimized windows at (-32000, -32000) physical px; ignore off-screen sentinel positions.
  if (process.platform === 'win32' && (content.x <= -10000 || content.y <= -10000)) return
  o.host.setBounds({ ...b, x: content.x + b.x, y: content.y + b.y })
}
function cssRect(p) {
  const given = S.isObject(p) ? ['x', 'y', 'width', 'height'].map((key) => p[key]) : []
  if (!(given.length === 4 && given.every(Number.isFinite) && given[2] > 0 && given[3] > 0)) throw S.err('bad_params', 'bounds must be {x, y, width, height} with a positive width and height')
  return { x: given[0], y: given[1], width: given[2], height: given[3] }
}
// Shell CSS pixels to DIP, as ui.setPageBounds does.
function toDip(r) {
  const zoom = win ? win.webContents.getZoomFactor() : 1
  return { x: Math.round(r.x * zoom), y: Math.round(r.y * zoom), width: Math.round(r.width * zoom), height: Math.round(r.height * zoom) }
}
const cssBounds = (p) => toDip(cssRect(p))

function setWindowButtons(visible) {
  if (process.platform === 'darwin' && !deskMode) win?.setWindowButtonVisibility(visible)
}

function hideOverlay(name = 'main', refocus = true) {
  logger.debug('hide overlay', { name })
  pageToolRequests.delete(name)
  if (name === 'buoy') extensions.closePopup()
  const o = overlays.get(name)
  if (o) o.request = null
  if (name === 'tools' && o?.shown) sendEvent(o.host.webContents, 'tools-hidden', null)
  if (o?.float) {
    overlays.delete(name)
    if (!o.host.isDestroyed()) o.host.destroy()
    markPointerDirty()
    return
  }
  if (!o?.shown) return
  const focused = name === 'main' || o.host.webContents.isFocused()
  o.shown = false
  win?.contentView.removeChildView(o.host)
  markPointerDirty()
  if (focused && refocus) (attached || win)?.webContents.focus()
}

// On Windows, avoid toggling setAlwaysOnTop when Skiff already owns focus or moveTop()+focus() succeeds, so DWM does not thrash z-order.
function raiseWin32(w) {
  if (BrowserWindow.getFocusedWindow()) {
    w.show()
    w.focus()
    return
  }
  w.moveTop()
  w.show()
  w.focus()
  if (!w.isFocused()) {
    w.setAlwaysOnTop(true)
    w.show()
    w.focus()
    w.setAlwaysOnTop(false)
  }
}

// A floating overlay can be clicked while another app is in front, so the window an overlay lives in comes forward before it takes the keyboard.
function focusShell(o) {
  const w = o?.float ? o.host : win
  if (o?.float && o.shown && !w.isDestroyed() && !w.isVisible() && !htmlFullscreen) w.show()
  if (deskMode && !w.isFocused()) {
    raisedAt = Date.now()
    if (process.platform === 'darwin') app.focus({ steal: true })
    else if (process.platform === 'win32' && w === win) raiseWin32(w)
    w.focus()
  }
  (o?.host || win).webContents.focus()
}

// Focus moving from the desk window to one of its floating overlays keeps Skiff in front; anywhere else it is not.
function focusLeft() {
  setTimeout(() => {
    const focused = BrowserWindow.getFocusedWindow()
    const was = inFront
    inFront &&= Boolean(focused && (focused === win || parkedWin(focused) || popupWindows.has(focused) || extensions.ownsWindow(focused) || [...overlays.values()].some((o) => o.float && o.host === focused)))
    if (was && !inFront) {
      borrowed = null
      pressOutside()
      extensions.closePopup()
      pushState()
    }
  }, 100)
}

// A Dock click or Cmd+Tab brings the desk forward; Skiff raising itself or a click on one of its windows does not count.
function deskFocused() {
  extensions.windowFocus(true)
  if (deskMode && !inFront && Date.now() - raisedAt > 400 && !overDesk(screen.getCursorScreenPoint())) {
    for (const wc of shellContents()) sendEvent(wc, 'desk-activated', null)
  }
  const was = inFront
  inFront = true
  if (!was) pushState()
}

const deskArea = (near) => (['x', 'y', 'width', 'height'].every((key) => Number.isFinite(near?.[key])) ? screen.getDisplayMatching(near) : screen.getPrimaryDisplay()).workArea

function refitDesk() {
  for (const w of [win, ...[...parked.values()].map((rec) => rec.win)]) if (w && deskMode && !w.isFullScreen()) w.setBounds(deskArea(w.getBounds()))
}

// Whether the desk window feature is on: a desk shell on a Mac whose desktops can be read; reports whether anything it keeps changed.
function readDesktops() {
  const before = JSON.stringify([state.desktops, state.tabs.map((t) => t.desktopId), state.activeTabId, state.activeSpaceId, state.activeTabBySpace])
  let info = null
  const list = deskMode && desktops ? desktops.list() : []
  if (list.length) {
    const now = desktops.current()
    const ids = list.map((d) => d.id)
    info = { list, current: ids.includes(now) ? now : ids.includes(state.desktops?.current) ? state.desktops.current : ids[0] }
  }
  S.setDesktops(state, info, Date.now())
  return JSON.stringify([state.desktops, state.tabs.map((t) => t.desktopId), state.activeTabId, state.activeSpaceId, state.activeTabBySpace]) !== before
}

function desktopsChanged() {
  const moved = readDesktops()
  followDesktop()
  if (moved) changed()
}

const parkedWin = (w) => [...parked.values()].some((rec) => rec.win === w)

// Closes the parked window of one desktop, or of every one; a desktop that comes back gets a new window.
function dropParked(id) {
  for (const key of id === undefined ? [...parked.keys()] : [id]) {
    const rec = parked.get(key)
    parked.delete(key)
    if (!rec || rec.win.isDestroyed()) continue
    for (const view of rec.shown) {
      rec.win.contentView.removeChildView(view)
      viewRadius.delete(view)
    }
    rec.win.destroy()
  }
}

// The desk follows the current desktop with that desktop's own window. The one just left stays as it is until its desktop is back; a desktop never seen gets a window now, which macOS puts on the active desktop, shown without taking the keyboard from the app in front.
function followDesktop() {
  const list = state.desktops?.list
  if (list) for (const key of [...parked.keys()]) if (!list.some((d) => d.id === key)) dropParked(key)
  const id = state.desktops?.current
  if (!win || !deskMode || id === undefined) return
  if (deskId === null) deskId = id
  if (id === deskId) return
  endSlide()
  extensions.closePopup()
  for (const [name, o] of overlays) if (o.shown && !o.float) hideOverlay(name, false)
  parked.set(deskId, { win, shown, attached, laidOutSpace, ignoring })
  const back = parked.get(id)
  parked.delete(id)
  deskId = id
  focusLeft()
  if (!back) return void createWindow(win.getBounds(), { quiet: true }).catch(console.error)
  ;({ win, shown, attached, ignoring } = back)
  laidOutSpace = laidOutPrivate = null
  watchPointer()
}

function createWindow(near = state.window, { quiet = false } = {}) {
  deskMode = shellIsDesk()
  readDesktops()
  deskId = state.desktops?.current ?? null
  frameSpec = deskMode ? readFrame(manifest()) : null
  laidOutSpace = laidOutPrivate = null
  shown = []
  attached = null
  const winOpts = process.platform === 'win32' ? { autoHideMenuBar: true } : {}
  const w = win = new BrowserWindow(deskMode
    ? { ...deskArea(near), ...winOpts, show: !quiet, frame: false, transparent: true, hasShadow: false, resizable: false, movable: false, roundedCorners: false, backgroundColor: '#00000000', webPreferences: shellWebPreferences() }
    : { ...state.window, ...winOpts, minWidth: 560, minHeight: 360, titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default', webPreferences: shellWebPreferences() })
  if (deskMode && process.platform === 'win32') w.setMenuBarVisibility(false)
  ignoring = false
  guardShell(win.webContents)
  // Escape ends element full screen wherever the keyboard is, as the page's own would.
  win.webContents.on('before-input-event', (event, input) => {
    if (!htmlFullscreen || input.type !== 'keyDown' || input.key !== 'Escape') return
    event.preventDefault()
    exitHtmlFullscreen()
    syncView()
  })
  win.webContents.on('before-mouse-event', (_e, mouse) => { if (mouse.type === 'mouseDown') pressOutside() })
  if (quiet) w.showInactive()
  // A desktop's first window loads beside the live Buoy and tab list, which stay.
  let keepFloats = quiet
  win.webContents.on('did-start-loading', () => {
    if (win !== w) return
    pageVisible = true
    pageBounds = null
    shellLoads++
    desk = noDesk()
    const keep = keepFloats
    keepFloats = false
    for (const [name, o] of [...overlays]) if (!(keep && o.float)) hideOverlay(name)
    extensions.closePopup()
    setWindowButtons(true)
    syncView()
  })
  win.webContents.on('did-finish-load', () => {
    if (win !== w) return
    clearTimeout(warmTimer)
    warmTimer = setTimeout(prewarm, 500)
  })
  const fitOverlays = () => { if (win === w) { for (const o of overlays.values()) if (o.shown) fitOverlay(o); markPointerDirty() } }
  win.on('move', fitOverlays)
  win.on('resize', () => {
    if (win !== w) return
    fitOverlays()
    if (htmlFullscreen && !deskMode) syncView()
    if (deskMode) {
      syncView()
      if (state.settings.tabLayout !== 'free') soonTimer ??= setTimeout(pushState, 16)
    }
  })
  win.on('restore', () => { if (win === w) { fitOverlays(); watchPointer() } })
  win.on('enter-full-screen', () => { if (win === w) focusFullscreenPage() })
  win.on('leave-full-screen', () => { if (deskMode) refitDesk() })
  win.on('focus', () => {
    if (win !== w && !parkedWin(w)) return
    deskFocused()
    focusFullscreenPage()
    if (deskMode) desktopsChanged()
    if (S.look(state)) changed()
  })
  win.on('blur', () => {
    if (win !== w && !parkedWin(w)) return
    extensions.windowFocus(false)
    focusLeft()
  })
  win.on('show', watchPointer)
  win.on('close', () => {
    closingWindows.add(w)
    if (win !== w) return
    // Agent tabs outlive the window, so a peeked one goes back to the hidden window before this one is destroyed.
    for (const view of shown) if (agentViews.has(view)) w.contentView.removeChildView(view)
    shown = shown.filter((view) => !agentViews.has(view))
    if (deskMode) return
    state.window = win.getNormalBounds()
    save()
  })
  win.on('closed', () => {
    closingWindows.delete(w)
    if (win !== w) {
      for (const [key, rec] of parked) if (rec.win === w) parked.delete(key)
      return
    }
    clearInterval(slide?.timer)
    slide = null
    stopPointer()
    clearInterval(fullscreenTimer)
    fullscreenTimer = null
    externalFullscreen = false
    clearTimeout(warmTimer)
    warmTimer = null
    win = null
    deskId = null
    dropParked()
    attached = null
    shown = []
    pageBounds = null
    closeShellViews()
    for (const id of [...views.keys()]) if (!agentViews.has(views.get(id))) destroyView(id)
    parkAgents()
    // The hidden agent window would keep window-all-closed from firing.
    if (process.platform !== 'darwin') app.quit()
  })
  const ready = loadSurface(w.webContents, roleFile('shell', path.join(shellRoot(), 'index.html')))
  ready.catch(console.error)
  watchPointer()
  return ready
}

function stopPointer() {
  clearTimeout(pointerTimer)
  pointerTimer = null
  lastPointer = null
}

function markPointerDirty() {
  pointerDirty = true
  pointerMovedAt = Date.now()
  if (deskMode && win && !win.isDestroyed()) pollPointer()
}

function watchPointer() {
  if (deskMode) {
    pointerDirty = true
    pointerMovedAt = Date.now()
    if (!pointerTimer) pollPointer()
  }
  if (deskMode && process.platform === 'win32' && !fullscreenTimer) {
    winFullscreen ??= WF.open()
    if (winFullscreen) {
      pollFullscreen()
      fullscreenTimer = setInterval(pollFullscreen, 500)
    }
  }
}

function pollFullscreen() {
  if (!win || !deskMode || win.isDestroyed() || !winFullscreen) {
    clearInterval(fullscreenTimer)
    fullscreenTimer = null
    externalFullscreen = false
    return
  }
  let next = false
  // When Skiff itself holds focus, no external app is full-screen; skip the Win32 FFI calls.
  if (BrowserWindow.getFocusedWindow()) {
    next = false
  } else {
    const anyFloat = [...overlays.values()].some((o) => o.float && o.shown && !o.host.isDestroyed())
    if (!anyFloat && !externalFullscreen) return
    try { next = Boolean(winFullscreen.isFullscreen(win.getNativeWindowHandle())) } catch { return }
  }
  if (next === externalFullscreen) return
  externalFullscreen = next
  logger.debug('external fullscreen changed', { active: next })
  floatsShown()
}

// Empty parts of the desk window pass clicks to the apps below; the cursor position decides, since a transparent pixel cannot.
// It runs for a minimized desk too: its floats stay on screen and take clicks.
function pollPointer() {
  clearTimeout(pointerTimer)
  pointerTimer = null
  if (!win || !deskMode || win.isDestroyed()) {
    lastPointer = null
    return
  }
  const now = Date.now()
  const point = screen.getCursorScreenPoint()
  const moved = !lastPointer || point.x !== lastPointer.x || point.y !== lastPointer.y
  if (moved || pointerDirty) {
    lastPointer = point
    pointerDirty = false
    if (moved) pointerMovedAt = now
    const ignore = !desk.capture && !overDesk(point)
    if (ignore !== ignoring) passClicks(win, ignoring = ignore)
    for (const o of overlays.values()) {
      if (!o.float || !o.shown) continue
      const pass = !desk.capture && !overFloat(o, point)
      if (pass !== o.ignoring) passClicks(o.host, o.ignoring = pass)
    }
  }
  const idleMs = now - pointerMovedAt
  const delay = idleMs < 250 ? 16 : idleMs < 2000 ? 50 : 100
  pointerTimer = setTimeout(pollPointer, delay)
}

// On Windows, { forward: true } installs a global WH_MOUSE_LL hook and forwards mouse moves across the desktop into Chromium; none of the shells rely on forwarded moves over click-through regions.
const passClicks = (w, pass) => (pass ? (process.platform === 'win32' ? w.setIgnoreMouseEvents(true) : w.setIgnoreMouseEvents(true, { forward: true })) : w.setIgnoreMouseEvents(false))

// A floating overlay takes clicks on its hit rectangles only, so its transparent margin passes them to whatever is below.
function overFloat(o, point) {
  const b = o.host.getContentBounds()
  const x = point.x - b.x
  const y = point.y - b.y
  const inside = (r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
  return (o.hit || [{ x: 0, y: 0, width: b.width, height: b.height }]).some(inside)
}

function overDesk(point) {
  const content = win.getContentBounds()
  const x = point.x - content.x
  const y = point.y - content.y
  const inside = (r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
  const overlay = [...overlays.values()].some((o) => o.shown && !o.float && inside(o.host.getBounds()))
  if (desk.hit.some((r) => inside(toDip(r))) || overlay) return true
  return shown.some((view) => solidAt(view, x, y))
}

function targetContents({ target, id }) {
  if (target !== 'shell' && target !== 'page') throw S.err('bad_params', "target must be 'shell' or 'page'")
  const byId = target === 'page' && id !== undefined
  const wc = target === 'shell' ? win?.webContents : byId ? views.get(S.getTab(state, id).id)?.webContents : attached?.webContents
  if (!wc) throw S.err('not_found', target === 'shell' ? 'No window is open' : byId ? 'That tab is not loaded' : 'No page is showing')
  return wc
}

function fillFields(origin, username, password) {
  if (location.origin !== origin || window !== window.top) return false
  const visible = (el) => !el.disabled && !el.readOnly && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
  const fields = [...document.querySelectorAll('input[type="password"]')].filter((el) => visible(el) && el.autocomplete !== 'new-password')
  if (fields.length !== 1) return false
  const field = fields[0]
  const form = field.form
  if (form && (new URL(form.action || location.href, location.href).origin !== origin ||
      [...form.querySelectorAll('[formaction]')].some((el) => new URL(el.formAction, location.href).origin !== origin))) return false
  const root = form || document
  const user = [...root.querySelectorAll('input[autocomplete="username"], input[type="email"], input[type="text"], input:not([type])')].filter(visible).at(-1)
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  for (const [input, value] of [[user, username], [field, password]]) {
    if (!input) continue
    set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }
  return true
}

async function fillPassword() {
  if (filling) throw S.err('bad_params', 'A password request is already open.')
  const tab = S.activeTab(state)
  const wc = tab && views.get(tab.id)?.webContents
  if (!win || !wc || wc.isDestroyed()) return { filled: false, reason: 'no-fields' }
  const url = new URL(wc.getURL())
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw S.err('bad_params', 'Passwords can only be filled on a secure site.')
  const partition = tab.sessionPartition || 'persist:main'
  filling = true
  try {
    const accounts = vault.list(url.origin, partition)
    if (!accounts.length) return { filled: false, reason: 'no-match' }
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', message: `Fill a saved password on ${url.origin}?`,
      detail: 'Choose an account. Skiff fills this page only and will not submit the form.',
      buttons: ['Cancel', ...accounts.map((a) => a.username || '(No username)')], defaultId: 0, cancelId: 0, noLink: true
    })
    if (!response || !accounts[response - 1]) return { filled: false, cancelled: true }
    if (wc.isDestroyed() || S.activeTab(state)?.id !== tab.id || wc.getURL() !== url.href) return { filled: false, cancelled: true }
    const record = vault.get(accounts[response - 1].id, url.origin, partition)
    if (!record) return { filled: false, reason: 'no-match' }
    const args = [url.origin, record.username, record.password].map((v) => JSON.stringify(v)).join(',')
    const filled = await wc.executeJavaScript(`(${fillFields.toString()})(${args})`)
    return filled ? { filled: true } : { filled: false, reason: 'no-fields' }
  } catch {
    throw S.err('bad_params', 'The saved password could not be filled securely.')
  } finally {
    filling = false
  }
}

const toolNames = {
  'tabs.list': 'browser_list_tabs', 'tabs.read': 'browser_read_page', 'tabs.create': 'browser_open_tab', 'tabs.navigate': 'browser_navigate', 'tabs.activate': 'browser_activate_tab', 'tabs.close': 'browser_close_tab',
  'tabs.snapshot': 'browser_snapshot', 'tabs.click': 'browser_click', 'tabs.type': 'browser_type', 'tabs.upload': 'browser_upload', 'tabs.press': 'browser_press', 'tabs.scroll': 'browser_scroll', 'tabs.screenshot': 'browser_screenshot', 'tabs.wait': 'browser_wait', 'tabs.steps': 'browser_steps', 'tabs.do': 'browser_do',
  'agent.requestTab': 'browser_request_tab', 'agent.finish': 'browser_finish'
}
const def = (name, params, description, run) => registry.register('core', { name, description, params, inputSchema: schemaFor(name), tool: toolNames[name] ? { name: toolNames[name] } : false, run })
const mutate = (fn) => (p) => {
  const result = fn(state, p, Date.now())
  changed()
  return result
}
const page = (fn) => (p) => {
  const tab = S.getTab(state, p.id)
  const wc = views.get(tab.id)?.webContents
  if (wc) fn(wc, tab)
  return null
}

def('commands.list', '', 'Every command with its description and params', () => registry.list())
def('state.get', '', 'The full current state', snapshot)

def('spaces.create', '{name, color?}', 'Create a space; color is #rrggbb', mutate(S.createSpace))
def('spaces.update', '{id, name?, color?}', 'Rename or recolor a space; color overrides its imported Arc background', mutate(S.updateSpace))
def('spaces.move', '{id, index}', 'Move a space to a zero-based position; integer index is clamped to the space list', mutate(S.moveSpace))
const removeSpace = async (p) => {
  const space = state.spaces.find((x) => x.id === p.id)
  const closing = space?.incognito ? [...views.values()].map((view) => view.webContents).filter((wc) => !wc.isDestroyed() && wc.session === session.fromPartition(space.sessionPartition)) : []
  if (space?.incognito) browserData.forgetPartition(space.sessionPartition)
  S.removeSpace(state, p, Date.now())
  changed()
  if (space.incognito) {
    // A page still alive could write again after the wipe.
    await Promise.all(closing.map((wc) => wc.isDestroyed() ? null : new Promise((resolve) => { wc.once('destroyed', resolve); setTimeout(resolve, 3000) })))
    await wipeIncognito()
  }
  return null
}
def('spaces.remove', '{id}', "Remove a space and archive its tabs; the last normal space is refused; removing the incognito space drops its tabs and wipes everything sites stored in its session (cookies, cache, site storage); only the blocker's own data stays", removeSpace)
const switchSpace = mutate(S.activateSpace)
def('spaces.activate', '{id}', 'Select a space for creating new tabs and browsing its list; switching between ordinary spaces never changes visible or active tabs, while entering or leaving incognito switches desks', (p) => {
  if (S.isIncognito(state, state.activeSpaceId) !== S.isIncognito(state, p.id)) desk.only = null
  return switchSpace(p)
})
def('spaces.cycle', '{delta}', 'Select the next (1) or previous (-1) space for new tabs, wrapping around; no window moves, except entering or leaving incognito slides the desk', (p) => {
  const wasIncognito = S.isIncognito(state, state.activeSpaceId)
  const result = S.cycleSpace(state, p)
  if (wasIncognito !== S.isIncognito(state, state.activeSpaceId)) desk.only = null
  heading = Math.sign(p.delta)
  changed()
  return result
})
const openIncognito = () => {
  const space = S.openIncognito(state)
  changed()
  call('ui.emit', { name: 'focus-address' }).catch(console.error)
  return space
}
def('incognito.open', '', 'Open the temporary incognito space, creating it if needed, and focus the address bar; nothing in it is saved', openIncognito)
def('incognito.toggle', '', 'Leave incognito if in it, else enter it', () => (S.isIncognito(state, state.activeSpaceId) ? removeSpace({ id: state.activeSpaceId }) : openIncognito()))

def('tabs.create', '{url, spaceId?, parentId?, activate?, agent?, thread?, intent?}', "Open a tab using the selected search behavior; agent names an agent that opens it as its own tab: an ordinary tab of the space (never activated; saved and archived like any tab, but after a restart it is idle) that only that agent may drive with the browser tools, and the call waits for the first page to load and answers with it: text and refs (the outline), url and title, or loadFailed with the error. thread (with agent) is the bb thread the agent runs in: its conversation shows beside the tab, where the user can read and answer it. A scoped grant always opens its own agent tabs. intent: true marks the tab as opened by searching the typed url text from the command bar, so a shell offers tabs.reroute for a short while (kept in memory, never saved, dropped when the tab navigates)", async (p, context) => {
  // Scoped agents supply explicit HTTP URLs; replaceable search must not acquire their browser authority.
  const url = context.accessContext ? S.webUrl(p.url) : (await call('search.resolve', { text: p.url }, context)).url
  context.signal?.throwIfAborted()
  if (context.accessContext) access.assert(context.accessContext, { command: 'tabs.create', params: { ...p, url } })
  const intent = p.intent === true && !context.accessContext && p.agent === undefined ? { text: p.url.trim(), sent: 'search', at: Date.now() } : undefined
  const tab = mutate(S.createTab)({ ...p, url, intent })
  const chat = context.accessContext && access.sessionOf(context.accessContext)
  if (tab.agent && chat) drove(chat, tab.id)
  if (p.agent === undefined) return tab
  // The agent gets the page it opened, never a blank one: the view's first load starts after the view exists, and landing() covers that.
  const loaded = await agentBrowser.landing(tab.id)
  return { ...tab, ...(loaded.loadFailed ? loaded : await outlineOf(tab.id)) }
})
def('tabs.reroute', '{id}', "Close a tab opened from the command bar (its intent) and do the other thing with the same text in its space: a tab that searched asks the default agent (ai.ask), a tab that asked the agent stops that conversation's running turn and searches with settings.searchUrl, even if the text looks like an address; refused for a tab with no intent", async (p, context) => {
  const tab = S.getTab(state, p.id)
  if (!tab.intent) throw S.err('bad_params', 'That tab was not opened from the command bar, or has since navigated.')
  const { text, sent } = tab.intent
  if (sent === 'ask') {
    await call('tabs.create', { url: state.settings.searchUrl.replace('%s', () => encodeURIComponent(text)), spaceId: tab.spaceId, ...(tab.parentId && { parentId: tab.parentId }) }, context)
    if (tab.chat) await call('ai.cancel', { chatId: tab.url.slice('skiff://chat/'.length) }, context)
  } else await call('ai.ask', { text, tabId: tab.id }, context)
  return call('tabs.close', { id: tab.id }, context)
})
function closeTabNow(p) {
  const { id, spaceId } = S.getTab(state, p.id)
  const back = borrowed?.tabId === id && frontNow() ? borrowed.app : null
  const result = S.closeTab(state, p, Date.now())
  tabChat.delete(id)
  tabNotes.delete(id)
  driving.get(id)?.abort(S.err('cancelled', 'The tab was closed'))
  answerRequest(id)
  if (views.has(result.unloaded)) destroyView(result.unloaded)
  else if (result.unloaded) agentBrowser.release(id)
  // Incognito ends with its last tab, as a private window does.
  if (result.closed && S.isIncognito(state, spaceId) && !state.tabs.some((t) => t.spaceId === spaceId)) removeSpace({ id: spaceId }).catch(console.error)
  else changed()
  if (back !== null) {
    frontApp.restore(back)
    borrowed = null
  }
  return result
}
def('tabs.close', '{id?}', 'Close a tab into the archive; favorites and folder tabs are unloaded and kept; incognito tabs are dropped, and the last one closes incognito. An archived agent tab restores as a plain tab', closeTabNow)
def('tabs.unload', '{id?}', 'Unload a tab to free memory while keeping it in its space', (p) => {
  const result = S.unloadTab(state, p)
  if (views.has(result.unloaded)) destroyView(result.unloaded)
  runtime.set(result.unloaded, { lifecycle: 'sleeping', loading: false })
  changed()
  return result
})
def('tabs.rename', '{id?, title}', 'Give a tab a custom title, or clear it with an empty string', (p) => {
  const tab = S.renameTab(state, p, Date.now())
  if (!tab.customTitle) {
    const wc = views.get(tab.id)?.webContents
    const live = wc && !wc.isDestroyed() ? wc.getTitle() : ''
    if (live) tab.title = live.slice(0, 300)
  }
  changed()
  return tab
})
def('tabs.activate', '{id}', 'Show a tab, switching to its space; a tab on another macOS desktop moves to the current one; a finished agent tab counts as seen once shown', mutate(S.activateTab))
def('tabs.read', '{id?}', "A tab's page as {title, url, selection, text}", (p, context) => {
  const tab = S.getTab(state, p.id)
  if (tab.chat) throw S.err('bad_params', 'That tab is a conversation, not a web page.')
  return readTab(tab, { signal: context.signal })
})
def('tabs.navigate', '{id?, url, agent?, look?}', "Navigate a tab using its existing profile and selected search behavior; with agent (a tab that agent holds) the call waits for the page to load and answers with it: text and refs (the outline), url and title, or loadFailed with the error; look: false answers at once", async (p, context) => {
  if (p.agent !== undefined) agentGuard(p, context)
  const wasChat = Boolean(S.getTab(state, p.id).chat)
  p = { ...p, url: context.accessContext ? S.webUrl(p.url) : (await call('search.resolve', { text: p.url }, context)).url }
  context.signal?.throwIfAborted()
  if (context.accessContext) access.assert(context.accessContext, { command: 'tabs.navigate', params: p })
  const tab = S.navigateTab(state, p, Date.now())
  if (wasChat && views.has(tab.id)) destroyView(tab.id)
  else if (views.has(tab.id) && !tab.needsSpace) views.get(tab.id).webContents.loadURL(tab.url).catch(() => {})
  changed()
  if (p.agent === undefined || p.look === false) return tab
  const loaded = await agentBrowser.landing(tab.id)
  return { ...tab, ...(loaded.loadFailed ? loaded : await outlineOf(tab.id)) }
})
def('tabs.back', '{id?}', 'Go back in a tab', page((wc) => wc.navigationHistory.goBack()))
def('tabs.forward', '{id?}', 'Go forward in a tab', page((wc) => wc.navigationHistory.goForward()))
def('tabs.reload', '{id?, ignoreCache?}', 'Reload a tab; ignoreCache: true bypasses the cache', (p) => page((wc, tab) => {
  if (wc.getURL().startsWith(errorPagePrefix)) return wc.loadURL(tab.url).catch(() => {})
  return p.ignoreCache === true ? wc.reloadIgnoringCache() : wc.reload()
})(p))
def('tabs.zoom', '{id?, delta}', 'Zoom a page in (1), out (-1) or back to 100% (0); returns {factor}, or null when the tab is not loaded', (p) => {
  if (![1, -1, 0].includes(p.delta)) throw S.err('bad_params', 'delta must be 1, -1 or 0')
  const wc = views.get(S.getTab(state, p.id).id)?.webContents
  return wc ? { factor: zoomStep(wc, p.delta) } : null
})
def('tabs.print', '{id?}', 'Print a tab', page((wc) => wc.print()))
def('tabs.mute', '{id?, muted?}', 'Mute or unmute a tab; toggles when muted is omitted', (p) => {
  const tab = S.getTab(state, p.id)
  const wc = views.get(tab.id)?.webContents
  if (!wc || wc.isDestroyed()) return null
  const muted = p.muted === undefined ? !wc.isAudioMuted() : Boolean(p.muted)
  wc.setAudioMuted(muted)
  runtime.set(tab.id, { ...runtime.get(tab.id), muted })
  changedSoon()
  return { id: tab.id, muted }
})
def('tabs.duplicate', '{id?}', 'Open a copy of a tab in the same space and profile', (p) => {
  const tab = S.getTab(state, p.id)
  const url = views.get(tab.id)?.webContents.getURL() || tab.url
  if (!/^https?:\/\//i.test(url)) throw S.err('bad_params', 'Only web tabs can be duplicated')
  const created = S.createTab(state, { url, spaceId: tab.spaceId, parentId: tab.id, activate: true }, Date.now())
  created.sessionPartition = tab.sessionPartition || 'persist:main'
  changed()
  return created
})
def('tabs.savePage', '{id?, agent?}', "Save a tab's page to disk: the document itself when it shows a PDF, else the page as HTML. It asks where; with agent (a tab that agent holds) the file goes to the download folder at once. Returns {saved, path}", async (p, context) => {
  const tab = p.agent === undefined ? S.getTab(state, p.id) : agentGuard(p, context)
  const wc = views.get(tab.id)?.webContents
  if (!wc || wc.isDestroyed() || !S.isPage(wc.getURL())) throw S.err('bad_params', 'This tab has no web page to save')
  const pdf = await pageFeatures.pdf(tab)
  // A blob: has no name but its id, so its PDF goes by its title.
  const title = pdf && !/^blob:/i.test(wc.getURL()) ? pdf.fileName : wc.getTitle() || tab.title
  const name = `${title.replace(/\.pdf$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || 'page'}${pdf ? '.pdf' : '.html'}`
  let file
  if (p.agent === undefined) {
    const opts = { title: 'Save Page As', defaultPath: path.join(app.getPath('downloads'), name), filters: [pdf ? { name: 'PDF', extensions: ['pdf'] } : { name: 'Webpage, Complete', extensions: ['html', 'htm'] }] }
    const { canceled, filePath } = await (win && !win.isDestroyed() ? dialog.showSaveDialog(win, opts) : dialog.showSaveDialog(opts))
    if (canceled || !filePath) return { saved: false }
    file = filePath
  } else file = browserData.downloadPath(name)
  if (pdf) await fs.promises.writeFile(file, pdf.data)
  else await wc.savePage(file, 'HTMLComplete')
  return { saved: true, path: file }
})
def('tabs.viewSource', '{id?}', 'Open the HTML source of a web tab in a new tab', (p) => {
  const tab = S.getTab(state, p.id)
  const url = views.get(tab.id)?.webContents.getURL() || tab.url
  if (!/^https?:\/\//i.test(url)) throw S.err('bad_params', 'View source requires an HTTP or HTTPS page')
  const created = S.createTab(state, { url: `view-source:${url}`, spaceId: tab.spaceId, parentId: tab.id, activate: true }, Date.now())
  created.sessionPartition = tab.sessionPartition || 'persist:main'
  changed()
  return created
})
def('tabs.copyUrl', '{id?}', 'Copy the address of a tab to the clipboard and show a confirmation; returns {url}, or null with no active tab', (p) => {
  if (p.id === undefined && !S.activeTab(state)) return null
  const tab = S.getTab(state, p.id)
  const url = (!tab.needsSpace && views.get(tab.id)?.webContents.getURL()) || tab.url
  clipboard.writeText(url)
  for (const wc of shellContents()) sendEvent(wc, 'url-copied', { url })
  return { url }
})
def('tabs.move', '{id, index?, spaceId?}', "Reorder a tab among its siblings or move it to another space as a root; not into or out of the incognito space. The tab takes the destination space's profile: when that differs, the page reloads at its current address in the new profile's session; within one profile the live page is untouched. A link peek needs spaceId (its own is fine) and becomes a tab there, active. A tab that waits for its space (needsSpace, see links.open) gets it with spaceId, and loads its page there", (p) => {
  const { sessionPartition, needsSpace } = S.getTab(state, p.id)
  const tab = S.moveTab(state, p, Date.now())
  const answered = needsSpace && !tab.needsSpace
  // The view of the old session, or the question, goes before the change is drawn, so the page it draws is the new one.
  if (answered || tab.sessionPartition !== sessionPartition) destroyView(tab.id)
  changed()
  if (answered && looking(tab.id)) attached?.webContents.focus()
  return tab
})
def('tabs.setFavorite', '{id?, favorite}', 'Make a tab a favorite of its space, or turn it back into a plain tab there', mutate(S.setFavorite))
def('tabs.setFolder', '{id?, folderId?, folder?}', 'Put a tab in a folder of its space, or remove it from its folder', mutate(S.setFolder))
def('tabs.setBucket', '{id?, bucket}', 'Move a tab to a bucket: favorites, active, unread or done; progress is set by loading pages and working chats only', mutate(S.setBucket))
def('tabs.cycle', '{delta}', 'Show the next (1) or previous (-1) tab of the active space', mutate(S.cycleTab))
def('tabs.previous', '', 'Show the tab that was active before this one (state.previousTabId); called again within 0.7 s, the one before that; null when there is none', (p) => {
  const tab = S.previousTab(state, p, Date.now())
  if (!tab) return null
  changed()
  // So a half-written form can be typed on at once.
  if (looking(tab.id)) attached?.webContents.focus()
  // previousTabId turns back to the tab the walk started from.
  clearTimeout(walkTimer)
  walkTimer = setTimeout(pushState, S.WALK_MS)
  return tab
})
def('tabs.select', '{index}', 'Show the index-th non-folder tab of the active space (and current macOS desktop) in Ctrl+Tab order; negative counts from the end; null past the end', mutate(S.selectTab))
def('tabs.thumbnails', '{ids, width?}', 'Pictures of up to 24 tabs as [{id, image}] in the order of ids, image a JPEG data URL at most width pixels wide (default 480, at most 3840; a page narrower on screen keeps its own size) at the page\'s aspect, or null when the tab is not on screen (hidden, in another space or not loaded), cannot be captured or is incognito while another space shows', async (p) => {
  const { tabs, width } = S.thumbnailTabs(state, p)
  return Promise.all(tabs.map(async (tab, i) => {
    const view = tab && views.get(tab.id)
    // A view that is not in the window draws no frames, so its capturePage never settles.
    const wc = view && shown.includes(view) && !view.webContents.isDestroyed() ? view.webContents : null
    const shot = wc ? await pageFeatures.capture(tab).catch(() => null) : null
    if (!shot || shot.isEmpty()) return { id: p.ids[i], image: null }
    const fit = shot.getSize(Math.max(1, ...shot.getScaleFactors())).width > width ? shot.resize({ width, quality: 'good' }) : shot
    return { id: p.ids[i], image: `data:image/jpeg;base64,${fit.toJPEG(80).toString('base64')}` }
  }))
})

def('folders.setCollapsed', '{spaceId?, folder, collapsed}', 'Collapse or expand a folder of saved tabs; spaceId defaults to the active space', mutate(S.setCollapsed))

def('desk.place', '{id?, x, y, width, height}', 'Put a tab on the desk of a desk shell or move or resize it there, in window CSS pixels, at least 240 by 160, show it if hidden and bring it to the front; the rect is remembered for the host of the tab, so its next new window opens there', mutate(S.placeDesk))
def('desk.layouts', '', 'Get layouts from the selected layout component', (_p, context) => behavior('layout', { op: 'layouts' }, context))
def('desk.tile', '{id?, layout}', 'Place a tab using the selected layout component', (p, context) => behavior('layout', { ...p, op: 'tile' }, context))
def('desk.hide', '{id?}', 'Hide a desk window; the tab stays in its space and keeps its rect (the default one if it had none); if it was the active tab, the frontmost window left in the space becomes active, or none', mutate(S.hideDesk))
def('desk.show', '{id}', 'Show a hidden desk window in front and make it the active tab', mutate(S.showDesk))

def('archive.restore', '{id?}', 'Reopen an archived tab; without id, the most recent', mutate(S.restore))
def('archive.remove', '{id}', 'Delete one archive entry', mutate(S.removeArchived))
def('archive.clear', '', 'Delete every archive entry', mutate(S.clearArchive))
def('archive.sweep', '', 'Run the selected archive policy', (_p, context) => behavior('archive', {}, context))

def('import.arc.preview', '{profileId?}', 'List Arc profiles and tab counts without opening protected data', (p) => importer.preview(p))
def('import.arc', '{profileIds: string[], categories:{tabs,openTabs,passwords,logins}, keepSpaces}', 'Import any selected Arc profiles; passwords and sign-ins require one native confirmation', (p) => importer.run(p).finally(() => {
  prefetchIcons()
}))
def('passwords.fill', '', 'Ask which saved account to fill on the active site; never returns credentials', fillPassword)

const settingsActions = {
  defaultBrowser: {
    // Only the packaged app can register as the browser.
    supported: () => app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32'),
    status: () => {
      const done = app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https')
      return { text: done ? 'Skiff is your default browser.' : '', available: !done }
    },
    run: () => {
      app.setAsDefaultProtocolClient('http')
      app.setAsDefaultProtocolClient('https')
      if (process.platform === 'win32') shell.openExternal('ms-settings:defaultapps').catch(console.error)
    }
  },
  update: {
    supported: () => Boolean(updates.state()),
    status: () => {
      const { status, version } = updates.state()
      return { text: status === 'ready' ? `Skiff ${version} is ready.` : status === 'downloading' ? `Downloading Skiff ${version}...` : '', available: status === 'ready' }
    },
    run: () => updates.install()
  },
  revealLogs: {
    status: () => ({ text: logDir, available: true }),
    run: () => shell.openPath(logDir).then((failure) => { if (failure) throw new Error(failure) })
  },
  sync: {
    status: () => {
      const client = sync?.snapshot()
      const srv = syncServer?.status()
      if (srv?.running && client?.enabled) return { text: client.connected ? 'Hosting & synced' : 'Hosting · Reconnecting', available: true }
      if (srv?.running) return { text: `Hosting on port ${srv.actualPort}`, available: true }
      if (!client?.enabled) return { text: 'Off', available: true }
      if (client.transport === 'server') return { text: client.connected ? `Connected (${client.username || 'signed in'})` : client.error || 'Reconnecting...', available: true }
      return { text: client.locked ? 'Locked' : 'Enabled', available: true }
    },
    run: () => rpc('ui.openTools', { section: 'sync' })
  }
}

def('settings.set', '{autoArchiveHour?, agentAutoArchive?, searchUrl?, shortcuts?, globalShortcuts?, ai?, driver?}', 'Change settings; driver {agent?, account?, model?, effort?} merges into the fast browser driver\'s choices (an empty string goes back to Skiff\'s pick: the default agent, a Haiku model, the lowest effort, the agent\'s own account). shortcuts replaces the whole map of accelerator to {method, params?}; globalShortcuts does the same for system-wide accelerators that bring Skiff to the front before running their method; autoArchiveHours 0 turns auto-archive off; agentAutoArchive false keeps a finished agent tab as done instead of archiving it; ai {agents?, agent?, model?, effort?, machine?} merges into the agent settings: agents [{name, command}] (at most 10, unique names of at most 40 characters, commands of at most 500 run in the login shell), agent the default one, model, effort and machine (a bb machine id, empty for this one) the last choices; an agent removed or whose command changed is stopped', (p) => {
  for (const map of [p.shortcuts, p.globalShortcuts]) {
    for (const s of Object.values(S.isObject(map) ? map : {})) {
      if (!registry.has(s?.method)) throw S.err('bad_params', `Unknown method in shortcuts: ${s?.method}`)
    }
  }
  const settings = S.setSettings(state, p)
  if (p.driver !== undefined || p.ai !== undefined) driverAgent.changed()
  if (p.shortcuts) buildMenu()
  if (p.globalShortcuts) registerGlobalShortcuts()
  if (p.ai !== undefined) ai.settingsChanged()
  changed()
  return settings
})

def('ai.agents', '', 'The configured agents in settings order: name, command, status (idle, starting, ready or error), error, info {name, version}, models and efforts [{value, name}] with the current model and effort of its latest session (null until one exists), loadSession, and skill {harness, status, path}: the Skiff skill in the agent\'s own harness, status unsupported, missing, installed, outdated (an older Skiff copy), modified (the user edited it) or error', () => ai.agents())
def('ai.machines', '{refresh?}', "The machines an agent can run on: this one first (id '', local true) then bb's machines from `bb machine list --json`, as {id, name, status, local, alias}; a machine other than this one is reached over ssh as the host alias (its name lowercased, runs of other characters turned into -); the list is cached and refresh: true reads it again; without bb it is only this machine", (p) => ai.machines(p))
def('ai.installSkill', '{agent}', "Write the bundled Skiff skill into the user skills folder of the harness behind a configured agent (claude, omp, codex, gemini or hermes, found from its command; an ssh or unknown command is unsupported); a missing or older Skiff copy is written, one the user edited is left as it is; returns {agent, harness, status, path, written}", (p) => ai.installSkill(p))
def('ai.skillStatus', '{command}', 'The Skiff skill of the harness an agent command starts, as {harness, status, path} (status as in ai.agents), whether or not such an agent is configured', (p) => ai.skillStatus(p))
def('ai.warm', '{agent, machine?}', 'Start an agent (on the bb machine id machine, default this one) and open a spare session for its next ai.ask; resolves with its ai.agents entry once its models and efforts are known or it failed', (p) => ai.warm(p))
def('ai.ask', '{text, agent?, model?, effort?, machine?, includePage?, tabId?, intent?}', "Open a conversation tab in the space of tabId (default the active tab), nested under it when it is a plain tab, and send text to the agent (default settings.ai.agent, else the first); returns {tabId, chatId} at once; machine is a bb machine id to run the agent on over ssh (default the last one used, '' this one; a remote agent gets no Skiff browser tools); model, effort and machine default to the last ones used, and the ones used are saved; includePage: true sends the text of that tab along when it is a loaded non-incognito web page; with agent '' or none configured the tab opens in setup holding the text; intent: true marks the tab as opened by asking from the command bar, so a shell offers tabs.reroute for a short while (kept in memory, never saved)", (p) => ai.ask(p))
def('ai.chat', '{chatId}', 'A conversation: id, tabId, agent, machine (bb machine id, empty for this one), status (setup, restoring, ready, running or error), error, pending, sessionId, models, model, efforts, effort, permission {id, title, options} and turns; one from an earlier run is restored with session/load when the agent supports it', (p) => ai.chat(p))
def('ai.prompt', '{chatId, text}', 'Send a follow-up in a conversation; refused while it runs; a conversation in setup adopts the default agent; returns {turnId} of the reply at once', (p) => ai.prompt(p))
def('ai.configure', '{chatId, model?, effort?, machine?}', "Change a conversation's model, effort or machine and save them as the last choices; a new machine starts a fresh session there on the next message (refused while it runs); returns the conversation", (p) => ai.configure(p))
def('ai.cancel', '{chatId}', 'Stop the running turn of a conversation and refuse its waiting permission request', (p) => ai.cancel(p))
def('ai.permit', '{chatId, optionId} | {chatId, cancel: true}', "Answer a conversation's waiting permission request with one of its options, or refuse it", (p) => ai.permit(p))

def('ui.setPageVisible', '{visible}', 'Hide the native page while the shell shows a dialog', (p) => {
  if (typeof p.visible !== 'boolean') throw S.err('bad_params', 'visible must be true or false')
  pageVisible = p.visible
  syncView()
  return null
})

def('ui.setPageBounds', '{x, y, width, height, radius?}', 'Shell only: where the active page is drawn, in shell CSS pixels; ignored in a desk window, where tab.desk places pages', (p) => {
  if (deskMode) return null
  const zoom = win ? win.webContents.getZoomFactor() : 1
  const [x, y, width, height, radius] = [p.x, p.y, p.width, p.height, p.radius ?? 0].map((n) => Math.round(n * zoom))
  if (![x, y, width, height, radius].every((n) => Number.isFinite(n) && n >= 0)) throw S.err('bad_params', 'x, y, width, height must be non-negative numbers')
  pageBounds = { x, y, width, height, radius }
  syncView()
  return null
})
def('ui.setDesk', '{hit?, capture?, preview?, animate?, only?, avoid?}', "Desk shells only, not saved: avoid {x, y, width, height} (null clears it) is the open Buoy card, which a new window is placed clear of (state.deskAvoid); hit lists the shell's own clickable rectangles {x, y, width, height} in shell CSS pixels; capture: true keeps every click in Skiff during a drag or resize; preview {id, x, y, width, height} draws that tab (and its frame) there at once without saving it, null clears it; animate: false opens and closes incognito without sliding the windows, as reduced motion in the system settings does; only [tabIds] shows just those windows of the desk, the active tab joining them, and leaves every other window loaded but off the desk and out of the way of clicks, until null, a space switch (spaces.activate, spaces.cycle) or the last of them closing or hiding (state.deskOnly holds the set); each field given replaces its last value", (p) => {
  const next = {}
  if (p.hit !== undefined) {
    if (!Array.isArray(p.hit)) throw S.err('bad_params', 'hit must be a list of {x, y, width, height}')
    next.hit = p.hit.map(cssRect)
  }
  for (const key of ['capture', 'animate']) {
    if (p[key] === undefined) continue
    if (typeof p[key] !== 'boolean') throw S.err('bad_params', `${key} must be true or false`)
    next[key] = p[key]
  }
  if (p.avoid !== undefined) next.avoid = p.avoid === null ? null : cssRect(p.avoid)
  if (p.preview !== undefined) next.preview = p.preview === null ? null : { ...cssRect(p.preview), id: S.getTab(state, p.preview.id).id }
  if (p.only !== undefined) {
    if (p.only !== null && !(Array.isArray(p.only) && p.only.length)) throw S.err('bad_params', 'only must be a non-empty list of tab ids or null')
    next.only = p.only && [...new Set(p.only.map((id) => S.getTab(state, id).id))]
  }
  Object.assign(desk, next)
  syncView()
  if ('only' in next) pushState()
  if (win) markPointerDirty()
  return null
})
def('ui.setFrame', '{id, hit}', "Desk frames only, not saved: hit lists the frame's own clickable rectangles {x, y, width, height} in its CSS pixels; a click elsewhere in it goes to whatever is below, another window, the shell or the apps under the desk. A frame that never sets it takes every click", (p) => {
  const view = frames.get(S.getTab(state, p.id).id)
  if (!view) throw S.err('not_found', 'That tab has no frame')
  if (!Array.isArray(p.hit)) throw S.err('bad_params', 'hit must be a list of {x, y, width, height}')
  frameHits.set(view, p.hit.map(cssBounds))
  if (win) markPointerDirty()
  return null
})
def('ui.showOverlay', '{file, bounds?, name?, focus?, float?, hit?, under?}', 'Show a shell overlay, resolving independently bound component roles', async (p, context) => {
  context.signal?.throwIfAborted()
  const role = ({ 'palette.html': 'launcher', 'tablist.html': 'tablist', 'panel.html': 'spaces', 'spaces.html': 'spaces', 'expose.html': 'overview', 'settings.html': 'settings' })[p.file]
  const fallback = typeof p.file === 'string' && p.file === path.basename(p.file) ? path.join(shellRoot(), p.file) : ''
  const file = role ? roleFile(role, fallback) : fallback
  if (!file || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw S.err('bad_params', 'file must name a shell file or a bound component surface')
  const name = p.name ?? 'main'
  if (typeof name !== 'string' || !name) throw S.err('bad_params', 'name must be a non-empty string')
  for (const key of ['focus', 'float']) if (p[key] !== undefined && typeof p[key] !== 'boolean') throw S.err('bad_params', `${key} must be true or false`)
  if (p.under !== undefined && (typeof p.under !== 'string' || !p.under)) throw S.err('bad_params', 'under must be a non-empty string')
  const float = p.float === true
  if (p.hit !== undefined && !(float && Array.isArray(p.hit))) throw S.err('bad_params', 'hit must be a list of {x, y, width, height} on a float overlay')
  const hit = p.hit?.map(cssBounds) || null
  const bounds = p.bounds === undefined ? null : cssBounds(p.bounds)
  if (!win) throw S.err('not_found', 'No window is open')
  if (float && !deskMode) throw S.err('bad_params', 'float needs a desk shell')
  let o = overlays.get(name)
  if (o && o.float !== float) {
    hideOverlay(name)
    if (!o.float) o.host.webContents.close()
    overlays.delete(name)
    o = null
  }
  if (!o) {
    overlays.set(name, o = { host: float ? floatWindow() : shellView(), float, bounds: null, hit: null, shown: false, ignoring: false })
    if (float) o.host.on('closed', () => overlays.get(name) === o && overlays.delete(name))
  }
  const request = o.request = {}
  // The file loads before the view shows, so an event emitted right after reaches the loaded page.
  const same = sameFile(filePath(o.host.webContents.getURL()), file)
  const loads = shellLoads
  o.role = role
  o.fallback = fallback
  if (!same) await loadSurface(o.host.webContents, file).catch((e) => { if (overlays.get(name) === o && o.request === request) throw e })
  context.signal?.throwIfAborted()
  // Only the latest request in this slot may publish geometry or take focus.
  if (!win || overlays.get(name) !== o || o.request !== request || loads !== shellLoads) return null
  const wasShown = o.shown
  o.bounds = bounds
  o.hit = hit
  if (!float) {
    const others = win.contentView.children.filter((view) => view !== o.host)
    const above = [name !== 'main' && 'main', p.under].map((key) => key && key !== name && overlays.get(key)).filter((x) => x?.shown && !x.float).map((x) => others.indexOf(x.host))
    if (above.length) win.contentView.addChildView(o.host, Math.min(...above))
    else win.contentView.addChildView(o.host)
  }
  o.shown = true
  fitOverlay(o)
  markPointerDirty()
  if (float && !wasShown && !floatsHidden()) o.host.showInactive()
  if (p.focus ?? (!wasShown || !same)) focusShell(o)
  return null
})
def('ui.setWindowButtons', '{visible}', 'Shell only: show or hide the macOS window buttons; no effect elsewhere or in a desk window; a shell change or reload shows them again', (p) => {
  if (typeof p.visible !== 'boolean') throw S.err('bad_params', 'visible must be true or false')
  setWindowButtons(p.visible)
  return null
})
def('ui.menu', '{items}', "Shell only: show a native menu at the pointer, over the caller's window; items are {id, label, enabled?}, {label, enabled?, submenu}, or {type: 'separator'}; answers the picked id, or null when it closes without a pick", (p) => new Promise((resolve) => {
  const caller = shellCaller.getStore()
  const window = (caller && !caller.isDestroyed() && BrowserWindow.fromWebContents(caller)) || win
  if (!window || window.isDestroyed()) throw S.err('not_found', 'No window is open')
  const build = (item) => (item.type === 'separator'
    ? { type: 'separator' }
    : item.submenu
      ? { label: item.label, enabled: item.enabled !== false, submenu: item.submenu.map(build) }
      : { label: item.label, enabled: item.enabled !== false, click: () => resolve(item.id) })
  // Some platforms report the close before the click.
  Menu.buildFromTemplate(p.items.map(build)).popup({ window, callback: () => setTimeout(() => resolve(null)) })
}))
def('ui.hideOverlay', '{name?}', "Remove an overlay page, 'main' by default, closing a float overlay's window; hiding 'main', or one that has keyboard focus, returns focus to the page or the shell", (p) => {
  if (p.name !== undefined && (typeof p.name !== 'string' || !p.name)) throw S.err('bad_params', 'name must be a non-empty string')
  hideOverlay(p.name)
  return null
})

def('extensions.list', '', 'Extensions, built-in ones first: id, name, version, description, path, icon (a data: URL of its toolbar icon, empty when it has none), popup page, options page, builtin, state (installing, updating, restarting while a crashed background page is reloaded in some session, ready or failed) and error; a built-in that is not installed yet is listed with an empty id', () => extensions.list())
def('extensions.add', '{path}', 'Copy an unpacked extension folder, zip or crx into the profile and load it in every space, incognito included; Manifest V3 service workers run; an extension with the same name (a __MSG_ name is read from its default locale) is replaced and keeps its storage', (p) => extensions.add(p.path))
def('extensions.download', '{url}', 'Download a zip or crx of an unpacked extension over https and add it; a GitHub latest-release API URL picks its Chromium zip asset and a Chrome Web Store URL fetches its CRX', (p) => extensions.download(p.url))
def('extensions.update', '', 'Install missing built-in extensions and update installed ones whose release page names a newer version, now; the same check runs at startup and every six hours', () => extensions.update())
def('extensions.remove', '{id}', 'Unload an extension everywhere and delete its folder; built-in ones cannot be removed', (p) => extensions.remove(p.id))
def('extensions.open', '{id, page?}', "Open one of the extension's own pages as a tab, its options page when none is named", (p) => extensions.open(p.id, p.page))
def('extensions.popup', '{id, bounds}', "Show the extension's action popup for the active tab in a view sized to its content inside bounds, in shell CSS pixels with a negative x or y measured from the right or bottom edge; the Buoy's card turns into a panel around it, with a header to drag it by, and it stays open until closed, Escape, or the extension closes it; an extension without a popup gets its onClicked event instead", async (p) => {
  if (typeof p.id !== 'string') throw S.err('bad_params', 'id must be a string')
  return extensions.showPopup(p.id, cssBounds(p.bounds))
})
def('extensions.movePopup', '{x, y}', "Shell only: move the open extension popup's view so its top left is at x, y in shell CSS pixels, as the panel is dragged", (p) => {
  if (![p.x, p.y].every(Number.isFinite)) throw S.err('bad_params', 'x and y must be numbers')
  const zoom = win?.webContents.getZoomFactor() || 1
  return extensions.movePopup(Math.round(p.x * zoom), Math.round(p.y * zoom))
})
def('extensions.closePopup', '', 'Close the extension popup and turn the panel back into the pill', () => extensions.closePopup())
def('ui.emit', '{name, data?, focus?}', 'Send every shell page a custom event, such as new-tab or focus-address, focusing the shell (its main overlay if shown) first unless focus is false', (p) => {
  if (typeof p.name !== 'string' || !p.name || p.name === 'state') throw S.err('bad_params', 'name must be a string other than "state"')
  if (p.focus !== undefined && typeof p.focus !== 'boolean') throw S.err('bad_params', 'focus must be true or false')
  const main = overlays.get('main')
  if (p.focus !== false && win) focusShell(main?.shown ? main : null)
  for (const wc of shellContents()) sendEvent(wc, p.name, p.data)
  return null
})
def('ui.focusPage', '', 'Give keyboard focus to the active page', () => {
  attached?.webContents.focus()
  return null
})
def('ui.raise', '', 'Bring the Skiff window in front of other apps and give the keyboard to the active page', () => {
  if (!win) throw S.err('not_found', 'No window is open')
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  if (!win.isFocused()) {
    raisedAt = Date.now()
    if (process.platform === 'darwin') app.focus({ steal: true })
    else if (process.platform === 'win32') raiseWin32(win)
    win.focus()
  }
  ;(attached || win).webContents.focus()
  return null
})
def('ui.inFront', '', "Whether Skiff is the app in front: {front} is true while its window, or in a desk shell a floating overlay clicked while the desk window had the keyboard, is focused", () => ({ front: deskMode ? inFront : Boolean(win?.isFocused()) }))
def('ui.reloadShell', '', 'Reload the shell from disk', () => {
  reloadShell()
  return null
})
def('ui.resetShell', '', 'Back up the live shell and restore the bundled Layer', async () => {
  await windowReady
  const backup = fs.existsSync(shellDir) ? path.join(dataDir, `shell.bak-${Date.now()}`) : null
  if (backup) fs.renameSync(shellDir, backup)
  installingShell = true
  try {
    for (const role of ['shell', 'frame', 'tablist', 'overview']) {
      const selected = components.inspect().bindings.global[role]
      if (!selected || selected.startsWith('stock.') || selected === 'legacy.shell') await components.bind({ role, id: 'stock.shell' })
    }
  } finally { installingShell = false }
  await showShell()
  changed()
  return { backup }
})
def('ui.shellPath', '', 'Source directory and ownership of the selected shell', () => {
  const selected = components.resolve('shell', { spaceId: state.activeSpaceId })
  const source = selected && components.inspect({ id: selected.owner })
  return { path: source?.path || shellRoot(), owner: source?.id || 'stock.shell', readOnly: !source || source.kind === 'stock' }
})
def('ui.capture', "{target: 'shell'|'page', id?}", 'Capture a native surface with a bounded deadline', async (p, context) => {
  let image
  if (p.target === 'page') {
    const tab = S.getTab(state, tabOfContents(targetContents(p).id))
    if (context.accessContext) access.assert(context.accessContext, { command: 'tabs.capture', params: { id: tab.id } })
    image = await pageFeatures.capture(tab, { signal: context.signal })
    if (context.accessContext) access.assert(context.accessContext, { command: 'tabs.capture', params: { id: tab.id }, after: true })
  } else {
    if (context.accessContext) throw S.err('forbidden', 'Scoped agents cannot capture the host interface')
    const wc = targetContents(p)
    let timer
    try { image = await Promise.race([wc.capturePage(), new Promise((_resolve, reject) => { timer = setTimeout(() => reject(S.err('timeout', 'Capture timed out')), 5000) })]) }
    finally { clearTimeout(timer) }
  }
  return { ...image.getSize(), png: image.toPNG().toString('base64') }
})
def('ui.devtools', "{target: 'shell'|'page'}", 'Open devtools for the shell or the active page', (p) => {
  targetContents(p).openDevTools({ mode: 'detach' })
  return null
})

const string = { type: 'string' }, boolean = { type: 'boolean' }, number = { type: 'number' }
const strings = { type: 'array', items: string }
function command(name, description, properties, required, run) {
  registry.register('core', { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, tool: toolNames[name] ? { name: toolNames[name] } : false, run })
}
const ids = { id: string }, space = { spaceId: string }
for (const [name, fn, fields, required] of [
  ['folders.create', S.createFolder, { name: string, ...space, parentId: { type: ['string', 'null'] } }, ['name']],
  ['folders.update', S.updateFolder, { ...ids, name: string, collapsed: boolean, favorite: boolean }, ['id']],
  ['folders.move', S.moveFolder, { ...ids, ...space, parentId: { type: ['string', 'null'] }, index: { type: 'integer' } }, ['id']],
  ['folders.remove', S.removeFolder, ids, ['id']],
  ['tabs.setTrailCollapsed', S.setTrailCollapsed, { ...ids, collapsed: boolean }, ['collapsed']],
  ['profiles.create', S.createProfile, { name: string }, ['name']],
  ['profiles.update', S.updateProfile, { ...ids, name: string }, ['id', 'name']],
  ['profiles.remove', S.removeProfile, ids, ['id']],
  ['profiles.assign', S.assignProfile, { ...space, profileId: string }, ['profileId']],
  ['links.setRule', S.setLinkRule, { ...ids, host: string, ...space, profileId: string }, ['host', 'spaceId']],
  ['links.removeRule', S.removeLinkRule, ids, ['id']],
  ['split.set', S.setSplit, { ids: { type: 'array', items: string, minItems: 2, maxItems: 2 }, ratio: number, activeId: string }, ['ids']],
  ['split.resize', S.resizeSplit, { ...space, ratio: number }, ['ratio']],
  ['split.clear', S.clearSplit, space, []],
  ['peek.open', S.createPeek, { url: string, sourceId: string }, ['url']],
  ['peek.promote', S.promotePeek, ids, []],
  ['peek.dismiss', S.dismissPeek, ids, []]
]) command(name, name.replaceAll('.', ' '), fields, required, mutate(fn))
command('tabs.list', 'List normal browser tabs', {}, [], () => {
  const tabs = access.listNormalTabs().map((tab) => ({ ...tab, bucket: S.bucketOf(tab), ...(state.desktops && { desktop: S.desktopNumber(state, tab.desktopId) }) }))
  const active = S.activeTab(state)
  return { tabs, activeTabId: tabs.some((tab) => tab.id === active?.id) ? active.id : null }
})

// Agents drive tabs through these. Every call names its agent, and S.agentCall holds the one rule for the owner CLI and scoped grants alike:
// an agent drives only a tab it opened (tabs.create {agent}) or was handed, and never one the user took over. The page work is src/agent-browser.js.
const driven = new Map()
// Which chat's agent a tab belongs to; unlike driven it outlives the turn, so a note about the tab still finds the chat.
const tabChat = new Map()
const drove = (chat, id) => {
  driven.set(chat, (driven.get(chat) || new Set()).add(id))
  tabChat.set(id, chat)
}
const requests = new Map()
const agentProp = { type: 'string', minLength: 1, maxLength: 40 }
const tabProps = { tabId: string, id: string, agent: agentProp }
const threadProp = { type: 'string', pattern: '^thr_[A-Za-z0-9_-]{1,64}$' }

// The guard every agent call passes first; returns the tab, now working.
function agentGuard(p, context) {
  const before = S.findTab(state, p.tabId ?? p.id)
  const steady = before?.agentState === 'working' && !before.agentUnseen
  const tab = S.agentCall(state, p, Date.now())
  const chat = context.accessContext && access.sessionOf(context.accessContext)
  if (chat) drove(chat, tab.id)
  if (!steady) changed()
  context.signal?.throwIfAborted()
  return tab
}

const drive = (run) => async (p, context) => {
  const id = agentGuard(p, context).id
  const result = await run(id, p)
  const notice = tabNotes.get(id)
  if (notice === undefined || !S.isObject(result)) return result
  tabNotes.delete(id)
  return { ...result, notice }
}

// The page an agent opened or navigated to, as its first outline (the whole one, and the base of the next answer's comparison).
async function outlineOf(id) {
  const { tabId, ...page } = await agentBrowser.snapshot(id)
  return page
}

// A request waiting on the user ends when it is answered, the tab goes, or the agent's call is dropped.
function answerRequest(id) {
  const asked = requests.get(id)
  if (!asked) return
  requests.delete(id)
  asked.resolve({ allowed: S.findTab(state, id)?.agent === asked.agent, agent: asked.agent })
}

// The agent is done with a tab: archived (the setting, unless the user holds it), released to the user if it was theirs, else shown done. Returns what happened.
function finishTab(p) {
  const id = S.getTab(state, p.tabId ?? p.id).id
  let end = S.agentEnd(state, S.findTab(state, id))
  // Agents click a download and finish at once; the tab stays until the user has said where it goes.
  const waits = end === 'archive' && browserData.askingTabs().includes(id)
  const tab = S.agentFinish(state, p, Date.now(), looking(id), waits)
  if (waits) {
    finishing.set(id, tab.agent)
    end = 'done'
  }
  agentBrowser.release(id)
  if (end === 'archive') closeTabNow({ id })
  if (end !== 'done') tabChat.delete(id)
  changed()
  return end
}

// Finished agent tabs still open for a save request, each with its agent.
const finishing = new Map()
function archiveAnswered() {
  const asking = browserData.askingTabs()
  for (const [id, agent] of finishing) {
    if (asking.includes(id)) continue
    finishing.delete(id)
    const tab = S.findTab(state, id)
    if (tab?.agent === agent && tab.agentState === 'done' && tab.agentControl !== 'user') closeTabNow({ id })
  }
}

// What the user did to a tab, said to its agent: a Skiff chat gets it as a message (now, or as its next turn if one is running); another agent gets it on its next call on the tab.
const tabNotes = new Map()
// wake: a message for the agent's bb thread (tab.agentThread), which starts its next turn; a Skiff chat gets text instead.
function tellAgent(tab, text, wake) {
  const chat = tabChat.get(tab.id)
  pushAi('agent-note', { tabId: tab.id, agent: tab.agent, text })
  if (!chat) {
    tabNotes.set(tab.id, text)
    if (wake && tab.agentThread) conversations.send(tab.agentThread, { text: wake }).catch((e) => logger.warn('give back message failed', { tab: tab.id, err: e.message }))
    return
  }
  const notes = chatNotes.get(chat) || new Map()
  notes.set(tab.id, text)
  chatNotes.set(chat, notes)
  if (chatStatus.get(chat) !== 'running') sendNotes(chat)
}
const chatNotes = new Map()
function sendNotes(chat) {
  const notes = chatNotes.get(chat)
  const text = [...notes.values()].join('\n')
  chatNotes.delete(chat)
  try {
    ai.prompt({ chatId: chat, text })
    // The follow-up turn finishes these tabs as usual.
    for (const id of notes.keys()) drove(chat, id)
    // The chat pushes its status after a delay, and a short follow-up can end before the push: the turn end must still find it running.
    chatStatus.set(chat, 'running')
  } catch (e) {
    console.error(e)
  }
}
const tabLabel = (tab) => `${tab.title || tab.url} (${tab.id})`
const giveBackText = (tab) => `The user took over tab ${tabLabel(tab)} in Skiff and has now given it back to you. The page may have changed while they had it: look at it again, then carry on with your task.`

function finishDriven(chatId, agent) {
  const ids = driven.get(chatId)
  driven.delete(chatId)
  let finished = false
  for (const id of ids || []) {
    const tab = S.findTab(state, id)
    if (tab?.agent !== agent || tab.agentState === 'done') continue
    finishTab({ id, agent })
    finished = true
  }
  if (finished) changed()
}

// What an agent's action answers with: the page once it settles, as url, title, refs and changed (the lines that came +, went - or changed ~ since the last outline it was given) or text (the whole outline).
const looks = 'answers with the page once it settles: url, title, refs and changed (the lines that came +, went - or changed ~ since the last outline given) or text (the whole outline); look: false answers at once without it'
command('tabs.snapshot', 'An agent reads the page as an outline: its buttons, links, fields and other controls, each with a short ref like e12 for tabs.click and tabs.type, its headings, and what the page says back (status, alert, log). A ref stays valid while its element is on the page. Only a tab the agent opened or was handed', tabProps, ['agent'], drive((id) => agentBrowser.snapshot(id)))
command('tabs.click', `An agent clicks a ref from tabs.snapshot, or x and y in the page viewport (CSS pixels), with real mouse events sent to that page only; a dropdown (<select>) is never opened: click the ref of one of its options, or tabs.type the option's text into it; ${looks}`, { ...tabProps, ref: string, x: number, y: number, look: boolean }, ['agent'], drive((id, p) => agentBrowser.click(id, p)))
command('tabs.type', `An agent types text whole into a ref from tabs.snapshot (focused first) or into the focused element; clear replaces what was there; into a dropdown (<select>) it picks the option with that text and answers with selected; ${looks}`, { ...tabProps, ref: string, text: string, clear: boolean, look: boolean }, ['agent', 'text'], drive((id, p) => agentBrowser.type(id, p)))
command('tabs.upload', `An agent puts files from this machine into a page: ref is an <input type=file> from tabs.snapshot, or the button or other control that opens the page's file chooser (it is clicked, and no native dialog opens); files are 1 to 20 absolute paths, and several need an input with multiple; ${looks}`, { ...tabProps, ref: string, files: { type: 'array', minItems: 1, maxItems: 20, items: string }, look: boolean }, ['agent', 'ref', 'files'], drive((id, p) => agentBrowser.upload(id, p)))
command('tabs.press', `An agent presses a key or shortcut such as Enter, Tab, ArrowDown or Meta+Enter in the page; ${looks}`, { ...tabProps, key: string, look: boolean }, ['agent', 'key'], drive((id, p) => agentBrowser.press(id, p)))
command('tabs.scroll', `An agent scrolls the page by dx and dy CSS pixels at x and y (default the middle) or over a ref, and returns the scroll position; ${looks}`, { ...tabProps, ref: string, x: number, y: number, dx: number, dy: number, look: boolean }, ['agent'], drive((id, p) => agentBrowser.scroll(id, p)))
command('tabs.screenshot', 'An agent takes a JPEG of the page viewport, at most 1280 pixels wide, as {mime, width, height, data} with base64 data', tabProps, ['agent'], drive((id) => agentBrowser.screenshot(id)))
command('tabs.wait', 'An agent waits until the page text contains text or its address contains url, for at most timeout ms (10000 by default, 60000 at most)', { ...tabProps, text: string, url: string, timeout: number }, ['agent'], drive((id, p) => agentBrowser.wait(id, p)))

// tabs.steps runs these commands in order on one tab. Each goes through call(), the path the command takes alone, so it passes the same checks.
const STEPS = { snapshot: 'tabs.snapshot', click: 'tabs.click', type: 'tabs.type', upload: 'tabs.upload', press: 'tabs.press', scroll: 'tabs.scroll', wait: 'tabs.wait', screenshot: 'tabs.screenshot', read: 'tabs.read', navigate: 'tabs.navigate' }
const ACTS = new Set(['click', 'press', 'type', 'upload', 'navigate'])
const LOOKS = new Set(['snapshot', 'read', 'screenshot'])
// An action step answers with the page only as the last step, unless it says look itself.
const ANSWERS = new Set(['click', 'type', 'upload', 'press', 'scroll', 'navigate'])
command('tabs.steps', 'An agent runs up to 20 steps on a tab in one call, each {do, ...params} where do is snapshot, click, type, upload, press, scroll, wait, screenshot, read or navigate. Stops at the first failure and returns what ran. A click, type, upload, press, scroll or navigate step answers with the page only as the last step, unless it sets look', { ...tabProps, steps: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: { do: { enum: Object.keys(STEPS) } }, required: ['do'] } } }, ['agent', 'steps'], async (p, context) => {
  const tabId = S.getTab(state, p.tabId ?? p.id).id
  const plan = p.steps.map(({ do: name, ...rest }, i) => {
    for (const key of ['id', 'tabId', 'agent']) if (key in rest) throw S.err('bad_params', `steps[${i}] takes the tab and agent from the call, not ${key}`)
    const method = STEPS[name]
    const schema = registry.get(method).inputSchema
    const own = 'agent' in schema.properties
    const params = { ...rest, id: tabId, ...(own && { agent: p.agent }), ...(ANSWERS.has(name) && !('look' in rest) && { look: i === p.steps.length - 1 }) }
    validateSchema(schema, params, `steps[${i}]`)
    return { name, method, params, own }
  })
  const results = []
  let failed
  for (const [i, step] of plan.entries()) {
    try {
      if (ACTS.has(plan[i - 1]?.name) && LOOKS.has(step.name)) await agentBrowser.settle(tabId)
      // read has no agent of its own to check: a chain still never reads a tab the agent does not hold or the user took over.
      if (!step.own) agentGuard({ agent: p.agent, id: tabId }, context)
      const result = await call(step.method, step.params, context)
      results.push(S.isObject(result) ? { do: step.name, ...result } : { do: step.name, result })
    } catch (e) {
      if (context.signal?.aborted) throw e
      if (!CODES.includes(e.code)) console.error(e)
      failed = { step: i + 1, do: step.name, code: CODES.includes(e.code) ? e.code : 'internal', message: String(e.message || e) }
      break
    }
  }
  const notRun = failed ? plan.slice(failed.step).map((step) => step.name) : []
  return { ...(failed && { failed }), ...(notRun.length && { notRun }), results }
})

// The fast driver runs on one of the user's own agents (their subscription): settings.driver names it and its account, model and effort; Skiff picks what is not named.
const driverAgent = createDriverAgent({
  dir: path.join(dataDir, 'ai', 'driver'),
  version: app.getVersion(),
  settings: () => {
    const { agents, agent } = state.settings.ai
    const d = state.settings.driver || {}
    const conf = agents.find((a) => a.name === d.agent) || agents.find((a) => a.name === agent) || agents[0]
    return conf ? { agent: conf.name, command: conf.command, model: d.model, effort: d.effort, account: d.account } : null
  }
})

// tabs.do runs its task with these commands, each through call() with the caller's context, as tabs.steps does.
const DRIVER_ACTS = { snapshot: 'tabs.snapshot', click: 'tabs.click', type: 'tabs.type', press: 'tabs.press', scroll: 'tabs.scroll', navigate: 'tabs.navigate', wait: 'tabs.wait' }
// The tabs.do running on each tab, so taking the tab over stops it at once.
const driving = new Map()
command('tabs.do', "An agent hands Skiff a short task in a tab it holds, in plain words (\"accept the cookie banner and open the pricing page\"). Skiff's fast driver carries it out step by step through the agent commands, about a second a step: a small model without thinking on one of the user's own agents (Settings, Agents, Fast browser driver). It answers {ok, result (what it did and what the page says now, or why it could not), steps [{do, ms}], turns, ms, modelMs} with the page as it is now: url, title, refs and text (the whole outline). It does nothing hard to undo unless the task says so, and never types passwords or codes", { ...tabProps, task: { type: 'string', minLength: 1, maxLength: 4000 }, maxSteps: { type: 'integer', minimum: 1, maximum: 50 } }, ['agent', 'task'], async (p, context) => {
  const id = agentGuard(p, context).id
  const session = await driverAgent.session()
  const halt = new AbortController()
  driving.get(id)?.abort(S.err('cancelled', 'Another task was handed to this tab'))
  driving.set(id, halt)
  const signal = context.signal ? AbortSignal.any([context.signal, halt.signal]) : halt.signal
  const stop = () => session.cancel()
  signal.addEventListener('abort', stop, { once: true })
  try {
    const driver = createDriver({
      ask: session.ask,
      rules: !session.lean,
      // read names no agent of its own, so the agent's hold on the tab is checked first, as in tabs.steps.
      act: (name, params) => {
        if (name === 'read') { agentGuard({ agent: p.agent, id }, context); return call('tabs.read', { id }, context) }
        return call(DRIVER_ACTS[name], { ...params, id, agent: p.agent }, context)
      }
    })
    const out = await driver.run({ task: p.task, maxSteps: p.maxSteps, signal })
    const notice = tabNotes.get(id)
    if (notice !== undefined) tabNotes.delete(id)
    return { ...out, ...(await outlineOf(id)), ...(notice !== undefined && { notice }) }
  } catch (e) {
    // The user taking the tab over, or the call being dropped, stops the agent's turn too.
    stop()
    throw e
  } finally {
    signal.removeEventListener('abort', stop)
    if (driving.get(id) === halt) driving.delete(id)
  }
})
command('driver.status', "The fast browser driver: {agent, status (idle, starting, ready or error), error, lean, model, effort, account} as it will run, and the agent's models, efforts and accounts [{value, name}] once it has started (null before)", {}, [], () => driverAgent.status())
command('driver.warm', 'Start the fast browser driver\'s agent and a session, so its models, efforts and accounts can be listed and the next task starts at once; answers like driver.status', {}, [], () => driverAgent.warm())
command('agent.finish', 'An agent is done with a tab: with agentAutoArchive on (the default) the tab it opened goes to the archive, and a tab the user handed to it is released back to them as an ordinary tab; otherwise, or when the user took the tab over, it shows as done with an unseen mark until the user looks at it, and stays the agent\'s. summary is one line for the user, kept only on a done tab. A Skiff chat finishes the tabs it drove when its turn ends', { ...tabProps, summary: string }, ['agent'], (p) => {
  const id = S.getTab(state, p.tabId ?? p.id).id
  const end = finishTab(p)
  return { tabId: id, state: { archive: 'archived', release: 'released' }[end] || S.findTab(state, id).agentState }
})
command('agent.requestTab', 'An agent asks to use a tab it did not open: the tab shows an Allow and Deny strip, and this resolves {allowed, agent} once the user answers (or {allowed: true} at once for a tab the agent already has). thread: the bb thread the agent runs in, shown beside the tab once it is allowed, as with tabs.create', { ...tabProps, thread: threadProp }, ['agent'], async (p, context) => {
  const { tab, granted } = S.agentRequest(state, { ...p, id: p.tabId ?? p.id })
  if (granted) return { allowed: true, agent: p.agent }
  changed()
  return new Promise((resolve) => {
    requests.set(tab.id, { agent: p.agent, resolve })
    context.signal?.addEventListener('abort', () => {
      requests.delete(tab.id)
      if (S.findTab(state, tab.id)?.agentRequest) { delete tab.agentRequest; changed() }
    }, { once: true })
  })
})
command('agent.answerTab', 'The user answers an agent\'s request for a tab: allow hands it over, deny drops the request. An agent that named its bb thread (agent.requestTab {thread}) gets a message there with the answer, which starts its next turn', { id: string, allow: boolean }, ['id', 'allow'], (p) => {
  const { tab, agent, thread, allowed } = mutate(S.agentAnswer)(p)
  answerRequest(p.id)
  // The agent's call may have stopped waiting long ago, and nothing here can tell.
  if (thread) conversations.send(thread, { text: allowed ? `The user allowed you to use tab ${tabLabel(tab)} in Skiff. It is yours to use now: carry on with your task.` : `The user denied your request to use tab ${tabLabel(tab)} in Skiff. Leave that tab alone.` }).catch((e) => logger.warn('tab answer message failed', { tab: tab.id, err: e.message }))
  return { agent, allowed }
})
command('tabs.handToAgent', 'Let an agent use a tab: from then on it may drive it with the browser tools (it starts idle, and the tab is locked for the user until they take it over). Replaces the agent that had it', { id: string, agent: agentProp }, ['id', 'agent'], (p) => {
  const tab = mutate(S.handToAgent)(p)
  answerRequest(tab.id)
  return { tabId: tab.id, agent: tab.agent }
})
command('ui.setSaveCardHeight', "Shell only: the height in CSS pixels of the card over a tab that asks where to save a file, so its view covers no more of the page", { id: string, height: number }, ['id', 'height'], (p) => {
  const view = controls.get(p.id)
  if (!view) return null
  const height = Math.ceil(p.height * view.webContents.getZoomFactor())
  if (cardHeights.get(p.id) === height) return null
  cardHeights.set(p.id, height)
  syncView()
  return null
})
command('agent.takeOver', 'The user takes control of a tab an agent holds (locked for the user until then): the control layer goes, and the agent\'s next call on it fails with user_has_control. A Skiff chat agent is told in the chat; an agent in a bb thread learns from that error', ids, ['id'], (p) => {
  const tab = mutate(S.takeOver)(p)
  driving.get(tab.id)?.abort(S.err('user_has_control', 'The user has taken over this tab. Stop using it and wait until they give it back.'))
  agentBrowser.release(tab.id)
  tellAgent(tab, `The user took over tab ${tabLabel(tab)}. Stop using it until they give it back.`)
  return { tabId: tab.id, control: 'user' }
})
command('agent.giveBack', 'The user gives a tab back to its agent, which can use it again and finds the page as it is: a Skiff chat agent is told in the chat, an agent in a bb thread (tabs.create {thread}) gets a message that starts its next turn, and the next call on the tab carries the notice', ids, ['id'], (p) => {
  const tab = mutate(S.giveBack)(p)
  tellAgent(tab, `The user gave tab ${tabLabel(tab)} back to you. You can continue.`, giveBackText(tab))
  return { tabId: tab.id, control: 'agent' }
})
// The conversation beside an agent tab whose agent runs in bb (tab.agentThread), read and answered through the bb CLI; what is sent shows in bb too.
function pushConversation(thread, snap) {
  for (const [id, view] of frames) if (S.findTab(state, id)?.agentThread === thread) sendEvent(view.webContents, 'conversation', snap)
}
const conversationTab = (id) => {
  const tab = S.getTab(state, id)
  if (!tab.agentThread) throw S.err('not_found', `Tab ${tab.id} has no agent conversation`)
  return tab
}
// Files waiting to be sent, by an id the frame holds; the path never leaves the core.
const attachments = new Map()
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/
const thumbOf = (img) => (img.isEmpty() ? undefined : img.resize({ width: Math.min(160, img.getSize().width) }).toDataURL())
function attachment(file, name, type, thumb) {
  const id = `att_${crypto.randomBytes(8).toString('hex')}`
  const kind = IMAGE_TYPES.test(type) ? 'image' : 'file'
  attachments.set(id, { file, kind })
  return { id, name, kind, type, size: fs.statSync(file).size, ...(thumb && { thumb }) }
}

// The user clicks an element of the page; resolves {selector, tag, text, html, rect} or null for Escape, a click outside the page, or cancel.
const PICKER_WORLD = 1207
const PICKER = String.raw`new Promise((resolve) => {
  const box = document.createElement('div')
  const tag = document.createElement('div')
  const css = (el, rules) => { for (const [k, v] of Object.entries(rules)) el.style.setProperty(k, v, 'important') }
  css(box, { position: 'fixed', 'z-index': '2147483647', 'pointer-events': 'none', outline: '2px solid #7a5af8', 'outline-offset': '1px', background: 'rgba(122,90,248,.12)', 'border-radius': '3px', display: 'none' })
  css(tag, { position: 'fixed', 'z-index': '2147483647', 'pointer-events': 'none', font: '600 11px ui-monospace, Menlo, monospace', color: '#fff', background: '#7a5af8', padding: '2px 6px', 'border-radius': '4px', display: 'none' })
  document.documentElement.append(box, tag)
  let target = null
  const name = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + [...el.classList].slice(0, 2).map((c) => '.' + c).join('')
  const path = (el) => { const parts = []; for (let e = el; e && e.nodeType === 1 && parts.length < 6; e = e.parentElement) { parts.unshift(name(e)); if (e.id) break } return parts.join(' > ') }
  const show = (el) => {
    target = el
    const r = el.getBoundingClientRect()
    css(box, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' })
    tag.textContent = name(el)
    css(tag, { display: 'block', left: Math.max(0, r.left) + 'px', top: Math.max(0, r.top - 20) + 'px' })
  }
  const stop = (e) => { e.preventDefault(); e.stopImmediatePropagation() }
  const done = (value) => {
    removeEventListener('pointermove', move, true); removeEventListener('pointerdown', stop, true); removeEventListener('mousedown', stop, true); removeEventListener('pointerup', stop, true); removeEventListener('mouseup', stop, true); removeEventListener('click', click, true); removeEventListener('keydown', key, true)
    box.remove(); tag.remove(); window.__skiffPickDone = null
    resolve(value)
  }
  const move = (e) => { const el = document.elementFromPoint(e.clientX, e.clientY); if (el && el !== box && el !== tag) show(el) }
  const click = (e) => {
    stop(e)
    const el = target || document.elementFromPoint(e.clientX, e.clientY)
    if (!el) return done(null)
    const r = el.getBoundingClientRect()
    done({ selector: path(el), tag: el.tagName.toLowerCase(), text: (el.innerText || el.textContent || '').trim().slice(0, 4000), html: el.outerHTML.slice(0, 20000), rect: { x: r.left, y: r.top, width: r.width, height: r.height } })
  }
  const key = (e) => { if (e.key === 'Escape') { stop(e); done(null) } }
  window.__skiffPickDone = () => done(null)
  addEventListener('pointermove', move, true); addEventListener('pointerdown', stop, true); addEventListener('mousedown', stop, true); addEventListener('pointerup', stop, true); addEventListener('mouseup', stop, true); addEventListener('click', click, true); addEventListener('keydown', key, true)
})`

async function pickElement(tab) {
  const wc = views.get(tab.id)?.webContents
  if (!wc || wc.isDestroyed() || !shown.includes(views.get(tab.id))) throw S.err('not_found', 'The page is not on screen')
  if (picking.has(tab.id)) throw S.err('bad_params', 'Already picking an element on this page')
  picking.set(tab.id, wc)
  changed()
  try {
    wc.focus()
    return await wc.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [{ code: PICKER }], true)
  } finally {
    picking.delete(tab.id)
    changed()
  }
}

command('conversation.get', "The conversation of the bb thread an agent tab names (tabs.create {thread}), or null for a tab without one: {thread, title, status, running, activity, provider {name, reasoningLevels, serviceTiers, permissionModes, plan}, models, execution (the last turn's model, reasoningLevel, serviceTier and permissionMode), items [{kind: user, agent, tool or error; text, or label and detail}], interactions, queue, commands, error}. While a frame shows it Skiff keeps reading it from bb and sends it as the conversation event; open: true while it is shown open reads it more often, watch: false stops the reading and answers null", { id: string, open: boolean, watch: boolean }, ['id'], async (p) => {
  const tab = S.getTab(state, p.id)
  if (!tab.agentThread || p.watch === false) {
    conversations.unwatch(tab.id)
    return null
  }
  return conversations.watch(tab.agentThread, tab.id, p.open === true)
})
command('conversation.send', "Send a message to the agent of an agent tab's conversation, through bb thread tell, so it shows in bb as well. Optional: attachments (ids from conversation.attach), model, reasoningLevel, serviceTier, permissionMode, plan (the provider's plan action), mode (steer, the default, sends into a running turn; queue waits for it to end; auto) and sendAt (an ISO time, or a delay like 10m). giveBack: true gives the tab back to the agent too (the user holds it) and adds the give back line to the message, so the agent gets one message, not two", { id: string, text: string, attachments: strings, model: string, reasoningLevel: string, serviceTier: string, permissionMode: string, plan: boolean, mode: { enum: ['steer', 'queue', 'auto'] }, sendAt: string, giveBack: boolean }, ['id'], async (p) => {
  const tab = conversationTab(p.id)
  const picked = (p.attachments || []).map((a) => {
    if (!attachments.has(a)) throw S.err('not_found', `No attachment ${a}`)
    return attachments.get(a)
  })
  if (!p.text?.trim() && !picked.length) throw S.err('bad_params', 'Write a message or attach something')
  // The tab changes hands before the message goes, so the agent's first call finds it; a failed send takes it back.
  if (p.giveBack) {
    if (tab.agentControl !== 'user') throw S.err('bad_params', 'The user does not have this tab')
    mutate(S.giveBack)({ id: tab.id })
    tellAgent(tab, `The user gave tab ${tabLabel(tab)} back to you. You can continue.`)
  }
  const text = p.giveBack ? [p.text?.trim(), giveBackText(tab)].filter(Boolean).join('\n\n') : p.text
  try {
    const result = await conversations.send(tab.agentThread, { ...p, text, files: picked.filter((a) => a.kind === 'file').map((a) => a.file), images: picked.filter((a) => a.kind === 'image').map((a) => a.file) })
    for (const a of p.attachments || []) attachments.delete(a)
    return result
  } catch (e) {
    if (p.giveBack) {
      mutate(S.takeOver)({ id: tab.id })
      tabNotes.delete(tab.id)
    }
    throw e
  }
})
command('conversation.attach', "Prepare an attachment for conversation.send and return {attachments: [{id, name, kind (image or file), type, size, thumb?}]}: kind screenshot (the tab's page as it is on screen), page (its title, address, selection and text), element (the user clicks an element of the page: its HTML and text, and a picture of it; [] if they press Escape or conversation.cancelPick), or file (name, type and data, base64, at most 25 MB)", { id: string, kind: { enum: ['screenshot', 'page', 'element', 'file'] }, name: string, type: string, data: string }, ['id', 'kind'], async (p) => {
  const tab = conversationTab(p.id)
  const store = (name, data) => conversations.store(name, data)
  if (p.kind === 'file') {
    if (typeof p.data !== 'string') throw S.err('bad_params', 'data is required for a file')
    const data = Buffer.from(p.data, 'base64')
    const name = p.name || 'file'
    const type = p.type || 'application/octet-stream'
    const file = store(name, data)
    return { attachments: [attachment(file, name, type, IMAGE_TYPES.test(type) ? thumbOf(nativeImage.createFromBuffer(data)) : undefined)] }
  }
  if (p.kind === 'page') {
    const page = await pageText(tab.id)
    if (!page) throw S.err('not_found', 'The page has no text to send')
    const name = `${(page.title || 'page').replace(/[^\w .-]+/g, ' ').trim().slice(0, 60) || 'page'}.md`
    const body = `# ${page.title || ''}\n\n${page.url || tab.url}\n\n${page.selection ? `Selected:\n\n${page.selection}\n\n` : ''}${page.text || ''}`
    return { attachments: [attachment(store(name, Buffer.from(body)), name, 'text/markdown')] }
  }
  const view = views.get(tab.id)
  if (!view || !shown.includes(view)) throw S.err('not_found', 'The page is not on screen')
  if (p.kind === 'screenshot') {
    const img = await view.webContents.capturePage()
    return { attachments: [attachment(store('screenshot.png', img.toPNG()), 'screenshot.png', 'image/png', thumbOf(img))] }
  }
  const el = await pickElement(tab)
  if (!el) return { attachments: [] }
  const zoom = view.webContents.getZoomFactor()
  const r = el.rect
  const out = []
  if (r.width >= 1 && r.height >= 1) {
    const b = view.getBounds()
    const crop = { x: Math.max(0, Math.round(r.x * zoom)), y: Math.max(0, Math.round(r.y * zoom)), width: Math.round(r.width * zoom), height: Math.round(r.height * zoom) }
    crop.width = Math.min(crop.width, b.width - crop.x)
    crop.height = Math.min(crop.height, b.height - crop.y)
    if (crop.width > 0 && crop.height > 0) {
      const img = await view.webContents.capturePage(crop)
      if (!img.isEmpty()) out.push(attachment(store(`${el.tag}.png`, img.toPNG()), `${el.tag}.png`, 'image/png', thumbOf(img)))
    }
  }
  const name = `${el.tag}.html`
  out.push(attachment(store(name, Buffer.from(`<!-- ${el.selector} on ${tab.url} -->\n<!-- Text: ${el.text.replace(/--/g, '- -')} -->\n${el.html}\n`)), name, 'text/html'))
  return { attachments: out, element: { selector: el.selector, tag: el.tag } }
})
command('conversation.cancelPick', 'Stop picking an element of an agent tab\'s page for its conversation; the waiting conversation.attach answers with no attachment', ids, ['id'], async (p) => {
  const wc = picking.get(S.getTab(state, p.id).id)
  if (wc && !wc.isDestroyed()) await wc.executeJavaScriptInIsolatedWorld(PICKER_WORLD, [{ code: 'window.__skiffPickDone && window.__skiffPickDone()' }]).catch(() => {})
  return null
})
command('conversation.forget', 'Drop attachments that were prepared and not sent', { attachments: strings }, ['attachments'], (p) => {
  for (const id of p.attachments) attachments.delete(id)
  return null
})
command('conversation.answer', "Answer a question or approval in an agent tab's conversation: action approve, session (allow for the rest of the session), deny or grant; answer with answers {questionId: value or [values]} and texts {questionId: text}", { id: string, interaction: string, action: { enum: ['approve', 'session', 'deny', 'grant', 'answer'] }, answers: { type: 'object' }, texts: { type: 'object' } }, ['id', 'interaction', 'action'], (p) => conversations.resolve(conversationTab(p.id).agentThread, p.interaction, p.action, p))
command('conversation.stop', "Stop the running turn of an agent tab's conversation (bb thread stop)", ids, ['id'], (p) => conversations.stop(conversationTab(p.id).agentThread))
command('conversation.queue', "Act on a queued message of an agent tab's conversation: delete it, or send it now", { id: string, message: string, action: { enum: ['delete', 'send'] } }, ['id', 'message', 'action'], (p) => {
  const thread = conversationTab(p.id).agentThread
  return p.action === 'delete' ? conversations.unqueue(thread, p.message) : conversations.sendQueued(thread, p.message)
})
command('conversation.files', "Files in the folder of an agent tab's conversation whose path matches query, for mentioning them: [{path, name}]", { id: string, query: string }, ['id'], (p) => conversations.files(conversationTab(p.id).agentThread, p.query || ''))
command('conversation.transcribe', 'Turn recorded speech (data, base64; type, default audio/webm) into text with the voice service set in bb: {text}', { id: string, data: string, type: string }, ['id', 'data'], async (p) => {
  const thread = conversationTab(p.id).agentThread
  const type = p.type || 'audio/webm'
  const file = conversations.store(`speech.${type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm'}`, Buffer.from(p.data, 'base64'))
  try { return await conversations.transcribe(thread, file, type.split(';')[0]) } finally { fs.rm(path.dirname(file), { recursive: true, force: true }, () => {}) }
})
command('tabs.setAgentPanel', 'Open the conversation beside an agent tab whose agent named its bb thread, or fold it into the rail; the page is narrower while it is open. It is open unless folded, folds when the user takes the tab over and opens again when they give it back', { id: string, open: boolean }, ['id', 'open'], (p) => {
  const tab = mutate(S.setAgentPanel)(p)
  return { tabId: tab.id, open: tab.agentPanel !== false }
})
command('profiles.list', 'List browsing profiles', {}, [], () => state.profiles)
command('links.rules', 'List external link routing rules', {}, [], () => state.linkRules)
command('links.route', 'Resolve an external link profile', { url: string }, ['url'], (p) => S.routeLink(state, p))
command('links.open', "Open an external link in its routed profile. With no rule for its host and more than one space to pick from, the tab asks the user which space it opens in: it has needsSpace, is in no space (spaceId null in the state) and loads nothing until tabs.move gives it one", { url: string }, ['url'], async (p) => {
  const route = S.routeLink(state, p)
  if (!route.needsSpace) return openProfileTab(route)
  const tab = S.createTab(state, { url: route.url, spaceId: route.spaceId, needsSpace: true, activate: false }, Date.now())
  // The question loads out of sight first, so its tab does not come forward empty.
  const { webContents } = createView(tab)
  await new Promise((resolve) => webContents.once('did-finish-load', resolve))
  S.activateTab(state, { id: tab.id }, Date.now())
  changed()
  return tab
})
command('settings.catalog', 'Search core and owned component settings metadata; core entries carry their current value, action entries their status text and availability (unsupported actions are omitted); quickPanel: true lists what an interface draws in its quick Settings panel', { query: string, section: string, spaceId: string, owner: string, quickPanel: boolean, scope: { enum: ['global', 'space', 'tab', 'profile'] } }, [], async (p) => settingsCatalog.searchEntries([...settingsCatalog.present(settingsCatalog.list(), { values: state.settings, actions: settingsActions }), ...await registry.call('components.settings.list', { spaceId: p.spaceId })], p.query || '', p))
command('settings.run', 'Run a settings action entry from settings.catalog (for example defaultBrowser) and return the refreshed entry', { id: string }, ['id'], (p) => settingsCatalog.run(p.id, settingsActions))
command('updates.check', 'Check for a new Skiff version now; resolves with the update state (packaged app only)', {}, [], () => updates.check())
command('updates.install', 'Restart Skiff into a downloaded update: runs the normal shutdown cleanup and state flush once, then quits and relaunches (packaged app only; refused unless state.update.status is ready)', {}, [], () => updates.install())
command('logs.tail', 'Read the newest log lines as JSON lines, oldest first: lines (default 200, at most 5000), level (minimum: trace, debug, info, warn, error), scope (for example cmd, wc, tab, window, renderer, app, updates), grep (case-insensitive regex over the raw line), since (like 10m, 2h, 1d, or a date)', { lines: { type: 'integer' }, level: { enum: ['trace', 'debug', 'info', 'warn', 'error'] }, scope: string, grep: string, since: string }, [], async (p) => ({ path: log.current().path, lines: await log.current().tail(p) }))
command('logs.path', 'Where the log files are: the folder, the current file and every existing file, newest first', {}, [], () => ({ dir: logDir, file: log.current().path, files: log.current().files() }))
command('logs.mark', 'Write a MARK line with a note into the log, to bracket a repro', { note: string }, ['note'], (p) => { log.current().mark(p.note); return { ok: true } })
command('grants.list', 'List scoped agent grants without credentials', {}, [], () => access.list())
command('grants.issue', 'Approve explicit browser, customization, and component-tool scopes', { owner: string, sessionId: string, tabIds: strings, spaceIds: strings, read: boolean, mutate: boolean, commands: strings, tools: strings, components: strings }, ['owner'], (p) => access.issue(p))
command('grants.revoke', 'Revoke a grant and its session credentials', { ...ids, owner: string, sessionId: string }, [], (p) => access.revoke(p))
command('grants.select', 'Select exactly one approved root grant for an agent or chat', { ...ids, sessionId: string }, ['id'], (p) => access.select(p))
command('ui.assets', 'Stable local UI asset roots', {}, [], () => ({ browserTools: pathToFileURL(toolsDir + path.sep).href, favicons: pathToFileURL(faviconDir + path.sep).href, shell: pathToFileURL(shellRoot() + path.sep).href }))
command('ui.openTools', 'Open independently replaceable browser tools', { section: string, query: string, ...ids }, [], (p, context) => {
  const role = toolSections.includes(p.section) ? p.section : 'settings'
  return showHostSurface(roleFile(role, path.join(toolsDir, 'index.html')), { query: p, role, fallback: path.join(toolsDir, 'index.html') }, context)
})
command('ui.closeTools', 'Close browser tools and their native page-feature state', {}, [], async () => {
  const failures = []
  for (const name of ['tools', 'find', 'reader']) {
    const id = overlays.get(name)?.loadOptions?.query?.id
    try {
      if (id && name !== 'tools' && S.findTab(state, id)) await call(`${name}.close`, { id })
    } catch (error) { failures.push(error) } finally { hideOverlay(name) }
  }
  if (failures.length) throw new AggregateError(failures, 'Browser tool cleanup failed')
  return null
})
command('ui.openFind', 'Find text in the focused page', ids, [], async (p, context) => {
  const id = S.getTab(state, p.id).id
  return openPageTool('find', id, { x: -420, y: 50, width: 410, height: 100 }, context)
})
command('ui.openReader', 'Read the current article without navigation', ids, [], async (p, context) => {
  const id = S.getTab(state, p.id).id
  return openPageTool('reader', id, undefined, context)
})

async function openPageTool(name, id, bounds, context) {
  const request = {}
  pageToolRequests.set(name, request)
  try {
    await call(`${name}.open`, { id }, context)
    context.signal?.throwIfAborted()
    if (pageToolRequests.get(name) !== request) throw S.err('cancelled', 'A newer browser tool request replaced this one')
    const fallback = path.join(toolsDir, `${name}.html`)
    return await showHostSurface(roleFile(name, fallback), { name, role: name, fallback, query: { id, tabId: id }, bounds }, context)
  } catch (error) {
    // Tear down only an unshown feature this request opened, never a newer visible tool.
    if (pageToolRequests.get(name) === request && !overlays.get(name)?.shown && S.findTab(state, id)) await registry.call(`${name}.close`, { id }).catch((cleanupError) => console.error(`Failed to close cancelled ${name}`, cleanupError))
    throw error
  } finally {
    if (pageToolRequests.get(name) === request) pageToolRequests.delete(name)
  }
}
command('ui.showSurface', 'Show an arbitrary declared component surface', { ...ids, surface: string, name: string, bounds: { type: 'object', properties: { x: number, y: number, width: number, height: number }, required: ['x', 'y', 'width', 'height'], additionalProperties: false }, focus: boolean }, ['id', 'surface'], (p, context) => {
  const source = components.surface({ id: p.id, name: p.surface })
  return showHostSurface(source.file, { name: p.name || `component:${p.id}:${p.surface}`, bounds: p.bounds, focus: p.focus !== false, component: { id: p.id, name: p.surface } }, context)
})
command('ui.closeSurface', 'Close a custom surface', { name: string }, ['name'], (p) => { hideOverlay(p.name); return null })
command('ui.inspectSource', 'Inspect the actual source and binding for a component role', { role: string, ...ids, spaceId: { type: ['string', 'null'] } }, [], (p) => {
  const spaceId = p.spaceId === undefined ? state.activeSpaceId : p.spaceId ?? undefined
  const selected = p.id ? { id: p.id } : components.resolve(p.role || 'launcher', { spaceId })
  if (!selected) throw S.err('not_found', 'No component provides that role')
  return { ...components.inspect({ id: selected.id }), ...(!p.id && { resolution: { role: selected.role, source: selected.source, owner: selected.owner, id: selected.id, file: selected.file, spaceId: spaceId ?? null } }) }
})
command('ui.customize', 'Create an owned copy of the selected UI source', { role: string, ...ids, spaceId: { type: ['string', 'null'] } }, [], async (p, context) => {
  const selected = p.id ? { id: p.id } : components.resolve(p.role || 'launcher', { spaceId: p.spaceId === undefined ? state.activeSpaceId : p.spaceId ?? undefined })
  if (!selected) throw S.err('not_found', 'No component provides that role')
  const id = `custom.${crypto.randomBytes(5).toString('hex')}`
  const copy = await components.create({ id, from: selected.id, role: p.role }, context)
  context.signal?.throwIfAborted()
  await call('ui.openTools', { section: 'components', id }, context)
  return copy
})
command('ui.safeMode', 'Disable custom execution and recover the stock UI without closing pages', {}, [], async () => {
  safeMode = true
  await components.start({ safeMode: true })
  await showShell()
  changed()
  return { safeMode: true }
})
command('host.layout', 'Native layout primitives', { op: { enum: ['layouts', 'tile'] }, ...ids, layout: string }, ['op'], (p) => p.op === 'layouts' ? S.deskLayouts(state) : mutate(S.tileDesk)({ id: p.id, layout: p.layout }))
command('host.search', 'Resolve a destination with the configured search URL', { text: string }, ['text'], (p) => ({ url: S.resolveInput(p.text, state.settings.searchUrl) }))
command('host.archive', 'Apply native archive rules', {}, [], () => {
  const loading = [...runtime].filter(([, r]) => r.loading).map(([id]) => id)
  const result = S.sweep(state, { loading }, Date.now())
  if (result.archived.length || result.settled.length) changed()
  return result
})
command('search.resolve', 'Resolve input using the selected search component', { text: string }, ['text'], (p, context) => behavior('search', p, context))

function behavior(role, params, context) {
  const selected = !safeMode && components?.resolve(role, { spaceId: state.activeSpaceId })
  return call(selected?.command || `host.${role}`, params, context)
}

function openProfileTab({ url, spaceId, sessionPartition, activate = true }) {
  const tab = S.createTab(state, { url, spaceId, activate }, Date.now())
  if (sessionPartition) tab.sessionPartition = sessionPartition
  changed()
  return tab
}

function dataEvent(name, payload) {
  if (finishing.size) queueMicrotask(archiveAnswered)
  const data = browserData?.snapshot()
  if (data && pageFeatures) for (const [id] of views) {
    pageFeatures.protect(id, 'downloads', data.activeDownloads.includes(id))
    pageFeatures.protect(id, 'permissions', data.pendingPermissions.some((p) => p.tabId === id))
  }
  if (name === 'browser-permission-granted' && ['media', 'display-capture'].includes(payload?.permission)) pageFeatures?.protect(payload.tabId, 'calls', true)
  pushAi(name, payload)
}

function syncChanged() {
  applyingSync = true
  try {
    for (const [id, view] of views) {
      const tab = S.findTab(state, id)
      if (tab && !tab.chat && /^https?:/.test(view.webContents.getURL()) && tab.url !== view.webContents.getURL()) view.webContents.loadURL(tab.url).catch(console.error)
    }
    changed()
    prefetchIcons()
  } finally {
    applyingSync = false
  }
}

function agentApi({ agent, chatId }) {
  if (!api) return null
  const parent = access.selected({ owner: agent, sessionId: chatId })
  if (!parent) return null
  const grant = access.issue({ owner: parent.owner, tabIds: parent.tabIds, spaceIds: parent.spaceIds, read: parent.read, mutate: parent.mutate, tools: parent.tools, components: parent.components, ...(parent.commands && { commands: parent.commands }), parentId: parent.id, sessionId: chatId })
  return { port: api.port, token: grant.token, revoke: () => access.revoke({ id: grant.id }) }
}

function registerStockComponents() {
  const register = (id, root, surfaces) => components.registerStock({ root, manifest: { apiVersion: 1, id, version: '1.0.0', surfaces, capabilities: ['ui', 'host.manage', 'call:*', 'events:*'] } })
  register('stock.shell', bundledShell, { shell: 'index.html', frame: 'frame.html', tablist: 'tablist.html', overview: 'expose.html' })
  register('stock.chat', chatDir, { chat: 'chat.html' })
  register('stock.browser-tools', toolsDir, { ...Object.fromEntries(toolSections.map((role) => [role, 'index.html'])), find: 'find.html', reader: 'reader.html', split: 'split.html' })
  for (const name of ['layout', 'search', 'archive']) {
    const root = path.join(__dirname, '..', 'components', name)
    components.registerStock({ root, manifest: JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')) })
  }
}

async function previewComponent({ id, path: source, manifest: componentManifest, backend = false }, context = {}) {
  context.signal?.throwIfAborted()
  if (backend) throw S.err('forbidden', 'Preview does not run component backends')
  const root = fs.mkdtempSync(path.join(app.getPath('temp'), 'skiff-preview-'))
  const staged = path.join(root, 'source')
  fs.cpSync(source, staged, { recursive: true })
  const clean = { ...componentManifest, id: `preview.${crypto.randomBytes(5).toString('hex')}` }
  delete clean.backend
  delete clean.commands
  clean.capabilities = ['ui', 'call:*', 'events:state']
  fs.writeFileSync(path.join(staged, 'manifest.json'), JSON.stringify(clean))
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  const environment = Object.fromEntries(['PATH', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'LANG', 'LC_ALL', 'TMPDIR', 'SystemRoot'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]))
  Object.assign(environment, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'), SKIFF_DATA: path.join(root, 'data'), SKIFF_PREVIEW_SOURCE: staged, SKIFF_BUILTIN_EXTENSIONS: '[]' })
  const child = spawn(process.execPath, [...(app.isPackaged ? [] : [path.join(__dirname, '..')]), '--component-preview'], { env: environment, stdio: 'ignore' })
  previews.set(child.pid, child)
  child.once('exit', () => { previews.delete(child.pid); fs.rmSync(root, { recursive: true, force: true }) })
  child.once('error', () => { previews.delete(child.pid); fs.rmSync(root, { recursive: true, force: true }) })
  try {
    const deadline = Date.now() + 15000
    while (!fs.existsSync(path.join(root, 'data', 'api.json'))) {
      context.signal?.throwIfAborted()
      if (child.exitCode !== null || child.signalCode !== null) throw S.err('component_error', 'Preview exited before becoming ready')
      if (Date.now() >= deadline) throw S.err('timeout', 'Preview did not become ready')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    context.signal?.throwIfAborted()
  } catch (error) { await closePreview(child.pid); throw error }
  return { id, pid: child.pid, profile: path.join(root, 'data'), disposable: true, backend: false }
}

command('components.preview.stop', 'Close an owned disposable preview', { pid: { type: 'integer', minimum: 1 } }, ['pid'], (p) => closePreview(p.pid))
command('components.preview.list', 'List owned disposable previews', {}, [], () => [...previews.keys()].map((pid) => ({ pid })))
function closePreview(pid) {
  const child = previews.get(pid)
  if (!child) return Promise.resolve({ closed: false })
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    child.once('exit', () => { clearTimeout(timer); resolve({ closed: true }) })
    child.kill('SIGTERM')
  })
}

function roleOf(wc) {
  try {
    if (!wc || wc.isDestroyed()) return 'destroyed'
    if (wc === win?.webContents) return deskMode ? 'shell:desk' : 'shell'
    const tab = tabOfContents(wc.id)
    if (tab) return `${!ownViews.has(views.get(tab)) ? 'tab' : S.findTab(state, tab)?.chat ? 'chat' : 'choose-space'}:${tab}@${S.findTab(state, tab)?.sessionPartition || 'persist:main'}`
    for (const [name, o] of overlays) if (o.host.webContents === wc) return `overlay:${name}`
    for (const [id, view] of frames) if (view.webContents === wc) return `frame:${id}`
    if (wc === agentWin?.webContents) return 'agent-window'
    for (const rec of parked.values()) if (rec.win.webContents === wc) return 'shell:parked'
    return wc.getType()
  } catch { return 'unknown' }
}

function windowRole(w) {
  if (w === win) return deskMode ? 'desk' : 'main'
  if (w === agentWin) return 'agent'
  for (const [name, o] of overlays) if (o.host === w) return `overlay:${name}`
  return parkedWin(w) ? 'parked' : 'other'
}

async function call(method, params = {}, context = {}) {
  const done = diag.commandLog(method, params, context, CODES)
  try {
    const result = await dispatch(method, params, context)
    done(null, result)
    return result
  } catch (error) {
    done(error)
    throw error
  }
}

async function dispatch(method, params, context) {
  if (previewMode && /^(?:components\.(?:apply|enable|revert|stage|create|bind|preview)|ui\.customize|ai\.|grants\.|sync\.|extensions\.|import\.|passwords\.|settings\.(?:set|run)$)/.test(method)) throw S.err('forbidden', 'Disposable previews cannot activate executable code or credentials')
  if (context.component && !context.hostManagement && /^(?:grants\.|sync\.|import\.|passwords\.|components\.(?:apply|enable|revert|bind|stage|create|remove|disable)|ui\.customize)/.test(method)) throw S.err('forbidden', 'This operation requires the explicitly granted host.manage capability')
  if (['components.apply', 'components.enable', 'components.revert'].includes(method)) {
    if (context.accessContext) access.assert(context.accessContext, { command: method, params })
    else if (!context.trusted && !context.hostManagement) throw S.err('forbidden', 'Component activation requires a trusted local surface or explicit customization grant')
    let info = components.inspect({ id: params.id })
    const revisionKey = method === 'components.apply' ? 'staged' : method === 'components.revert' ? 'previous' : 'revision'
    if (method === 'components.apply' && !info.staged) info = await components.stage({ path: info.path }, context)
    context.signal?.throwIfAborted()
    if (context.accessContext) access.assert(context.accessContext, { command: method, params })
    const revision = info[revisionKey]
    if (!revision) throw S.err('bad_params', 'No component revision is available')
    const source = path.join(dataDir, 'components', 'revisions', params.id, revision)
    const checked = components.check({ path: source })
    if (!checked.ok) throw S.err('bad_params', checked.error)
    const { response } = await dialog.showMessageBox(win, { type: 'warning', message: `Trust component ${params.id}?`, detail: `Local component code may run with the capabilities you approve.\n${JSON.stringify(checked.manifest?.capabilities || [])}`, buttons: ['Cancel', 'Trust and activate'], defaultId: 0, cancelId: 0 })
    if (response !== 1) throw S.err('forbidden', 'Component activation cancelled')
    context.signal?.throwIfAborted()
    if (context.accessContext) access.assert(context.accessContext, { command: method, params })
    if (components.inspect({ id: params.id })[revisionKey] !== revision || components.check({ path: source }).revision !== checked.revision) throw S.err('cancelled', 'Component source changed during consent; review it again')
    params = { ...params, expectedRevision: revision, ...(method === 'components.apply' && { grants: params.grants || checked.manifest.capabilities }) }
  }
  if (context.accessContext) {
    const [permitted] = access.tools(context.accessContext, [{ name: method, command: method, run: (boundedParams) => registry.call(method, boundedParams, context) }])
    if (!permitted) throw S.err('forbidden', 'The originating agent did not grant this command')
    return permitted.run(params)
  }
  return registry.call(method, params, context)
}

async function rpc(method, params, context = {}) {
  try {
    return { ok: true, result: (await call(method, params, context)) ?? null }
  } catch (e) {
    if (!CODES.includes(e.code)) console.error(e)
    return { ok: false, error: { code: CODES.includes(e.code) ? e.code : 'internal', message: String(e.message || e) } }
  }
}

// Desk rects are in shell CSS pixels, so the pages move with the shell's zoom.
function zoomShell(level) {
  win.webContents.setZoomLevel(level)
  syncView()
}

function updateMenuItems() {
  const u = updates.state()
  if (!u) return []
  const busy = u.status === 'checking' || u.status === 'downloading'
  return [
    { type: 'separator' },
    u.status === 'ready'
      ? { label: `Restart to Update to ${u.version}`, click: () => rpc('updates.install') }
      : { label: 'Check for Updates...', enabled: !busy, click: () => rpc('updates.check') }
  ]
}

// A link another app opens is the user's own action, so Skiff comes in front of that app; agent tabs (tabs.create) never come here and stay behind.
const openLink = async (url) => {
  const id = tabLink(url)
  if (!id) return rpc('links.open', { url })
  // A tab that went to the archive since (its agent finished with it, say) comes back.
  const shown = await rpc('tabs.activate', { id })
  return shown.ok ? shown : rpc('archive.restore', { id })
}

async function openExternalUrls(urls) {
  const from = frontNow() ? null : frontApp.current()
  for (const url of urls) await openLink(url)
  await rpc('ui.raise')
  const tabId = S.activeTab(state)?.id
  borrowed = from !== null && urls.length === 1 && tabId ? { tabId, app: from } : null
  logger.info('external links opened', { count: urls.length, captured: from !== null })
}

async function runGlobalShortcut(method, params) {
  logger.info('global shortcut', { method })
  if (!win) await createWindow()
  const raised = await rpc('ui.raise')
  if (!raised.ok) return console.error(`Global shortcut could not raise Skiff: ${raised.error.message}`)
  await rpc(method, params)
}

function registerGlobalShortcuts() {
  globalShortcut.unregisterAll()
  for (const [accelerator, { method, params }] of Object.entries(state.settings.globalShortcuts)) {
    try {
      if (!globalShortcut.register(accelerator, () => runGlobalShortcut(method, params).catch(console.error))) console.error(`Global shortcut ${accelerator} is taken by another app or not valid`)
    } catch (e) {
      console.error(`Global shortcut ${accelerator} failed: ${e.message}`)
    }
  }
}

function buildMenu() {
  const items = Object.entries(state.settings.shortcuts).map(([accelerator, { method, params }]) => ({
    label: [method, ...Object.values(params || {})].join(' '),
    accelerator,
    click: () => rpc(method, params)
  }))
  const mac = process.platform === 'darwin'
  const updateItems = updateMenuItems()
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ label: 'Skiff', submenu: [
      { role: 'about' },
      ...updateItems,
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit' }
    ] }] : [{ label: 'Skiff', submenu: [
      ...(updateItems.length ? [...updateItems.slice(1), { type: 'separator' }] : []),
      { role: 'quit' }
    ] }]),
    { role: 'editMenu' },
    // Page zoom owns CmdOrCtrl+0/+/-; these size the shell itself, by the step the zoom roles used.
    { label: 'View', submenu: [
      { label: 'Find in Page', accelerator: 'CmdOrCtrl+F', click: () => rpc('ui.openFind') },
      { label: 'Browser Tools', accelerator: 'CmdOrCtrl+,', click: () => rpc('ui.openTools') },
      { label: 'History', accelerator: 'CmdOrCtrl+Y', click: () => rpc('ui.openTools', { section: 'history' }) },
      { label: 'Downloads', click: () => rpc('ui.emit', { name: 'toggle-downloads' }) },
      { label: 'Make Interface Larger', click: () => zoomShell(win.webContents.getZoomLevel() + 0.5) },
      { label: 'Make Interface Smaller', click: () => zoomShell(win.webContents.getZoomLevel() - 0.5) },
      { label: 'Interface Actual Size', click: () => zoomShell(0) }
    ] },
    { label: 'Recovery', submenu: [
      { label: 'Use Safe Mode (keep tabs)', click: () => rpc('ui.safeMode', {}, { trusted: true }) },
      { label: 'Manage Components', click: () => showHostSurface(path.join(toolsDir, 'index.html'), { query: { section: 'components' } }) },
      { label: 'Reload Selected UI', click: reloadShell },
      { label: 'Open Component Sources', click: () => shell.openPath(path.join(dataDir, 'components')) }
    ] },
    { label: 'Commands', submenu: items },
    // Off macOS the windowMenu role carries Close on CmdOrCtrl+W, which would close the window instead of the tab.
    mac ? { role: 'windowMenu' } : { label: 'Window', submenu: [{ role: 'minimize' }] }
  ]))
}

// clearData deletes site data logically, but Chromium's leveldb logs keep the old bytes until they compact, and DIPS and
// service worker records sit outside its reach. Before the session opens at startup, drop every file of the partition
// except what the extensions own (their settings, state and IndexedDB).
function purgeIncognitoFiles() {
  try {
    const dir = path.join(app.getPath('sessionData'), 'Partitions', S.INCOGNITO_PARTITION.replace(/^persist:/, ''))
    const own = (name) => name.startsWith('chrome-extension_')
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (name === 'IndexedDB') {
        for (const entry of fs.readdirSync(path.join(dir, name))) if (!own(entry)) fs.rmSync(path.join(dir, name, entry), { recursive: true, force: true })
      } else if (!['Local Extension Settings', 'Extension State'].includes(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true })
    }
  } catch (e) { console.error(`Purging the incognito files failed: ${e.message}`) }
}

// Everything a site left in the incognito partition goes; only the extensions' own origins stay.
let incognitoWipe = Promise.resolve()
function wipeIncognito() {
  return incognitoWipe = (async () => {
    try {
      const ses = session.fromPartition(S.INCOGNITO_PARTITION)
      await ses.clearData({ excludeOrigins: extensions.ownOrigins() })
      await Promise.all([ses.clearAuthCache(), ses.clearHostResolverCache()])
    } catch (e) { console.error(`Wiping the incognito session failed: ${e.message}`) }
  })()
}

const configuredSessions = new Set()
function getSession(partition) {
  const ses = session.fromPartition(partition)
  if (configuredSessions.has(partition)) return ses
  configuredSessions.add(partition)
  // The languages navigator.languages lists; Electron's own Accept-Language names only the first.
  ses.setUserAgent(userAgent, [...new Set([app.getLocale(), ...app.getPreferredSystemLanguages()])].join(','))
  extensions.attach(ses, partition)
  ses.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'preload-page.js') })
  browserData.attachSession(ses, partition)
  // A tab a page opened only to fetch a file has nothing to show, so it goes again, as in Chrome. The download carries on without it.
  ses.on('will-download', async (_e, _item, wc) => {
    const url = openedPages.has(wc) && wc.getURL()
    if (url !== '' && url !== 'about:blank') return
    const id = tabOfContents(wc.id)
    if (url && !await wc.executeJavaScript('!document.body?.hasChildNodes()').catch(() => false)) return
    const opener = openedPages.get(wc)
    setImmediate(() => {
      if (!S.findTab(state, id)) return
      if (S.findTab(state, opener)) browserData.moveDownloads(id, opener)
      if (closeTabNow({ id }).archived) mutate(S.removeArchived)({ id })
    })
  })
  devicePicker.attachSession(ses, partition)
  return ses
}

function startApi() {
  const token = crypto.randomBytes(32).toString('hex')
  const want = Buffer.from(`Bearer ${token}`)
  const reply = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const refuse = (res, status, code, message) => reply(res, status, { ok: false, error: { code, message } })
  const server = http.createServer((req, res) => {
    const { port } = server.address()
    const got = Buffer.from(req.headers.authorization || '')
    if (req.headers.origin !== undefined) return refuse(res, 403, 'forbidden', 'Requests with an Origin header are refused')
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return refuse(res, 403, 'forbidden', 'Unexpected Host header')
    const owner = got.length === want.length && crypto.timingSafeEqual(got, want)
    let context
    if (!owner) {
      try { context = access.authorize(String(req.headers.authorization || '').replace(/^Bearer /, ''), { route: '/mcp', method: 'POST' }) }
      catch (error) { return refuse(res, 401, 'unauthorized', error.message) }
      if (req.url !== '/mcp' || req.method !== 'POST') return refuse(res, 403, 'forbidden', 'Browser credentials are only valid for POST /mcp')
    }
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.write(sseFrame(snapshot()))
      streams.add(res)
      res.on('close', () => streams.delete(res))
      return
    }
    if (req.url === '/mcp' && req.method !== 'POST') return refuse(res, 405, 'bad_method', 'Use POST /mcp')
    if (req.method !== 'POST' || !['/rpc', '/mcp'].includes(req.url)) return refuse(res, 404, 'not_found', 'Use POST /rpc, POST /mcp or GET /events')
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size <= 1e6) return chunks.push(chunk)
      req.pause()
      res.once('finish', () => req.destroy())
      refuse(res, 413, 'bad_params', 'Body is over 1 MB')
    })
    req.on('end', async () => {
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks))
      } catch {
        if (req.url === '/mcp') return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        return refuse(res, 400, 'bad_params', 'Body must be JSON: {method, params}')
      }
      if (req.url === '/mcp') {
        try {
          if (context) context = access.authorize(String(req.headers.authorization || '').replace(/^Bearer /, ''), { route: req.url, method: req.method, params: body })
          const browserContext = context || access.ownerBrowserContext()
          const tools = browserTools({ call: (method, params, toolContext) => call(method, params, { ...toolContext, trusted: false, accessContext: browserContext }), registry })
          const out = await handleMcp(body, { tools: access.tools(browserContext, tools), version: app.getVersion() })
          access.assert(browserContext)
          if (out) return reply(res, 200, out)
        } catch (error) { return refuse(res, 403, error.code || 'forbidden', error.message) }
        res.writeHead(202)
        return res.end()
      }
      const out = await rpc(body?.method, body?.params ?? undefined, { trusted: true })
      reply(res, out.ok ? 200 : 400, out)
    })
  })
  server.listen(0, '127.0.0.1', () => {
    api = { port: server.address().port, token }
    logger.info('api listening', { port: api.port })
    const file = path.join(dataDir, 'api.json')
    fs.rmSync(file, { force: true })
    fs.writeFileSync(file, JSON.stringify(api), { mode: 0o600 })
  })
}

async function start() {
  fs.mkdirSync(dataDir, { recursive: true })
  state = loadState()
  {
    const { shortcuts, globalShortcuts, ai: aiSettings, ...rest } = state.settings
    logger.info('state loaded', { settings: { ...rest, shortcuts: Object.keys(shortcuts ?? {}), globalShortcuts: Object.keys(globalShortcuts ?? {}), ai: { agents: aiSettings?.agents?.map((agent) => agent.name), agent: aiSettings?.agent, model: aiSettings?.model, effort: aiSettings?.effort } }, tabs: state.tabs.length, spaces: state.spaces.length, safeMode, previewMode })
  }
  const legacyShell = fs.existsSync(shellDir) ? shellDir : undefined
  access = createAccess({ state: () => state, changed, emit: pushAi, registry })
  transcripts = createTranscripts({ dir: path.join(dataDir, 'transcripts'), state: () => state, changed, emit: pushAi })
  transcripts.register(registry)
  browserData = createBrowserData({ dir: dataDir, state: () => state, changed, emit: dataEvent, openTab: openProfileTab, dialog, shell, desktopCapturer, getWindow: () => win, getDownloadDirectory: () => app.getPath('downloads') })
  browserData.register(registry)
  ipcMain.on('skiff:permission-state', (e, name) => { e.returnValue = browserData.permissionState(e.sender.session, e.senderFrame?.url, name) })
  pageFeatures = createPageFeatures({ state: () => state, views, runtime, changed: changedSoon, emit: pushAi, createView, destroyView, getWindow: (tab) => tab?.agent ? agentWin : win, isShown: (view) => shown.includes(view), call, registry })
  pageFeatures.register(registry)
  sync = createSync({ dir: path.join(dataDir, 'sync'), state: () => state, changed: syncChanged, safeStorage, emit: pushAi })
  sync.register(registry)
  await sync.start()
  syncServer = createSyncServer({ dir: path.join(dataDir, 'sync-server'), emit: pushAi })
  syncServer.register(registry)
  await syncServer.start()
  powerMonitor.on('resume', () => sync?.reconnect?.())
  components = createComponents({ dir: path.join(dataDir, 'components'), bundledRoot: path.join(__dirname, '..'), legacyShellDir: legacyShell, registry, call, state: () => state, changed, onReplace: replaceSurfaces, onSettingsChanged: (entry) => {
    for (const wc of [...shellContents(), ...ownContents()]) if (trustedFiles.get(wc)?.owner === entry.owner) sendEvent(wc, 'settings.changed', entry)
    notifyHostSettings(entry)
  }, preview: previewComponent, safeMode })
  registerStockComponents()
  components.register(registry)
  await components.start()
  if (process.argv.includes('--component-preview') && process.env.SKIFF_PREVIEW_SOURCE) {
    const staged = await components.stage({ path: process.env.SKIFF_PREVIEW_SOURCE })
    const id = staged.id || staged.manifest.id
    await components.apply({ id })
    const checked = components.check({ id })
    for (const role of Object.keys(checked.manifest.surfaces)) await components.bind({ role, id })
  }
  watchShell()
  vault = createVault({ file: path.join(dataDir, 'passwords.enc'), safeStorage })
  importer = createImporter({
    home: app.getPath('home'), state, changed, getSession, vault, faviconDir,
    confirm: async (profileNames, categories) => {
      if (!win) return false
      const kinds = [categories.passwords && 'saved passwords', categories.logins && 'active website sign-ins'].filter(Boolean).join(' and ')
      const { response } = await dialog.showMessageBox(win, {
        type: 'question', message: `Import ${kinds} from Arc?`,
        detail: `Profiles: ${profileNames.join(', ')}\nSkiff will read only the categories you selected on this Mac. macOS may ask to access Arc's Safe Storage key. Nothing is sent to a server.`,
        buttons: ['Cancel', 'Allow import'], defaultId: 0, cancelId: 0, noLink: true
      })
      return response === 1
    }
  })
  getSession(state.spaces.find((space) => space.id === state.activeSpaceId)?.sessionPartition || 'persist:main')
  purgeIncognitoFiles()
  wipeIncognito()
  ai = createAi({ dir: path.join(dataDir, 'ai'), version: app.getVersion(), state: () => state, changed, favicon: F.storeIcon(faviconDir, 'https://skiff.invalid/agent.svg', Buffer.from(SPARKLE)), api: agentApi, revokeAccess: (selector) => access.revoke(selector), transcripts, pageText, pageGeneration: (id) => runtime.get(id)?.generation, push: pushAi, watching: looking, skills: createAgentSkill({ source: process.env.SKIFF_AGENT_SKILL_SOURCE || undefined }), machines: createMachines({ bb: process.env.SKIFF_BB || undefined }) })
  conversations = createConversations({ bb: process.env.SKIFF_BB || undefined, servers: bbServers, dir: path.join(dataDir, 'conversations'), push: pushConversation })
  extensions.start()
  ipcMain.handle('skiff:call', (e, method, params) => shellCaller.run(e.sender, shellCall, e, method, params))
  async function shellCall(e, method, params) {
    const source = trustedFiles.get(e.sender)
    if (!win || !source || source.invalid || e.senderFrame?.parent || !sameFile(filePath(e.senderFrame?.url), source.file)) return { ok: false, error: { code: 'forbidden', message: 'Only a current registered local surface may call' } }
    if (source.owner !== 'host') {
      try {
        if (components.ownerForFile(source.file) !== source.owner) throw S.err('forbidden', 'This surface generation has been replaced')
        if (/^components\.(?:storage\.(?:read|write|remove)|source\.(?:read|write)|settings\.(?:list|get|set|reset))$/.test(method)) {
          const p = params || {}
          if (p.id !== undefined && source.bridge.hasCapability('host.manage')) return { ok: true, result: (await source.bridge.call(method, p)) ?? null }
          if (p.id !== undefined && p.id !== source.owner) throw S.err('forbidden', 'Component data belongs to its owner')
          const bridge = source.bridge
          const [, group, operation] = method.split('.')
          let result
          if (group === 'source') result = await bridge.source[operation](p.file, p.content)
          else if (group === 'settings') {
            const options = { spaceId: p.spaceId, query: p.query }
            result = operation === 'list' ? await bridge.settings.list(options)
              : operation === 'set' ? await bridge.settings.set(p.key, p.value, options)
                : await bridge.settings[operation](p.key, options)
          } else result = operation === 'write' ? await bridge.storage.write(p.key, p.value, { version: p.version, spaceId: p.spaceId, private: p.private })
            : await bridge.storage[operation](p.key, { version: p.version, spaceId: p.spaceId, private: p.private })
          return { ok: true, result: result ?? null }
        }
        const result = await source.bridge.call(method, params || {})
        return { ok: true, result: result ?? null }
      } catch (error) { return { ok: false, error: { code: error.code || 'forbidden', message: error.message } } }
    }
    return rpc(method, params ?? undefined, { owner: source.owner, trusted: true, surface: roleOf(e.sender) })
  }
  const pageTab = (e) => e.senderFrame && !e.senderFrame.parent && tabOfContents(e.sender.id)
  ipcMain.on('skiff:page-state', (e, payload) => {
    const id = tabOfContents(e.sender.id)
    if (id) pageFeatures.report(id, payload, e)
  })
  ipcMain.on('skiff:link-peek', (e, payload) => {
    const id = pageTab(e)
    if (id && typeof payload?.url === 'string' && /^https?:/.test(payload.url)) rpc('peek.open', { url: payload.url, sourceId: id })
  })
  // A tab's page swipes back or forward. The time of its last swipe lets the page that swipe opens ignore the momentum tail.
  const swipedAt = new WeakMap()
  const canGo = (wc, way) => (way === 'back' ? wc.navigationHistory.canGoBack() : way === 'forward' && wc.navigationHistory.canGoForward())
  ipcMain.handle('skiff:swipe-page', (e) => (pageTab(e) ? { back: canGo(e.sender, 'back'), forward: canGo(e.sender, 'forward'), swipedAt: swipedAt.get(e.sender) || 0 } : null))
  ipcMain.on('skiff:swipe-nav', (e, way) => {
    const id = pageTab(e)
    if (!id || !canGo(e.sender, way)) return
    swipedAt.set(e.sender, Date.now())
    rpc(`tabs.${way}`, { id })
  })
  if (app.isPackaged && process.platform === 'win32') app.setAsDefaultProtocolClient('skiff')
  buildMenu()
  registerGlobalShortcuts()
  startApi()
  screen.on('display-metrics-changed', refitDesk)
  screen.on('display-removed', refitDesk)
  desktops = D.open({ systemPreferences })
  await createWindow()
  desktops?.subscribe(desktopsChanged)
  prefetchIcons()
  app.on('activate', () => { if (!win) createWindow().catch(console.error) })
  if (pendingUrls.length) openExternalUrls(pendingUrls.splice(0)).catch(console.error)
  app.on('second-instance', async (_event, argv) => {
    if (!win) await createWindow().catch(console.error)
    await openExternalUrls(argv.filter(isLink))
  })
  rpc('archive.sweep')
  setInterval(() => rpc('archive.sweep'), 60e3)
  // A working agent tab with no call for two minutes shows as idle (SKIFF_AGENT_IDLE_MS shortens that for tests).
  const idleMs = Number(process.env.SKIFF_AGENT_IDLE_MS) || undefined
  setInterval(() => { if (S.agentSweep(state, Date.now(), idleMs).length) changed() }, 5e3).unref()
  startUpdates()
}

const quitFlow = createQuit({
  quit: () => app.quit(),
  cleanup: async () => {
    quitting = true
    const results = await Promise.allSettled([
      async () => { try { await ai?.stop() } finally { transcripts?.stop(); conversations?.stopAll(); driverAgent.stop() } },
      () => browserData?.stop(),
      () => pageFeatures?.stop(),
      () => access?.stop(),
      () => sync?.stop(),
      () => syncServer?.stop(),
      () => components?.stop(),
      async () => {
        const previewsStopped = await Promise.allSettled([...previews.keys()].map(closePreview))
        for (const result of previewsStopped) if (result.status === 'rejected') console.error(result.reason)
      }
    ].map((stop) => Promise.resolve().then(stop)))
    try { if (state) flush() }
    finally {
      for (const result of results) if (result.status === 'rejected') console.error(result.reason)
      await log.current()?.flush()
    }
  }
})

const readyNotices = new Set()
const supportedUpdates = app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32') && !previewMode
const updates = createUpdates({
  updater: supportedUpdates ? autoUpdater : { on() {} },
  supported: supportedUpdates,
  quit: quitFlow,
  onChange: () => { pushState(); buildMenu() },
  notify: (version) => {
    const notice = new Notification({ title: `Skiff ${version} is ready`, body: 'Restart Skiff to update.' })
    readyNotices.add(notice)
    notice.on('click', () => rpc('updates.install'))
    notice.on('close', () => readyNotices.delete(notice))
    notice.show()
  }
})

function startUpdates() {
  if (!updates.state()) return
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  const check = () => updates.check().catch(console.error)
  check()
  setInterval(check, updates.HOUR)
  app.on('browser-window-focus', () => updates.checkIfStale()?.catch(console.error))
  // Told the moment a release is published; the hourly and focus checks stay as the fallback.
  const watch = createReleaseWatch({
    check: async () => {
      const before = updates.state()
      const after = await updates.check()
      return after.status === 'downloading' || (after.status === 'ready' && after.version !== before?.version)
    }
  })
  watch.start()
  app.on('will-quit', watch.stop)
}

app.on('login', createHttpAuth({ BrowserWindow, ipcMain, fallbackWindow: () => win }))
app.on('certificate-error', certHandler.onCertificateError)
app.on('select-client-certificate', certHandler.onSelectClientCertificate)
ipcMain.on('skiff:js-prompt', jsPrompt)
ipcMain.on('skiff:notification-click', (e) => {
  if (!state) return
  const entry = [...views.entries()].find(([, view]) => view.webContents === e.sender)
  if (!entry) return
  const [tabId] = entry
  if (!S.findTab(state, tabId)) return
  call('tabs.activate', { id: tabId }).catch(console.error)
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
})
createPasskey({ BrowserWindow, ipcMain, fallbackWindow: () => win })

diag.install({ electronApp: app, ipcMain, roleOf, windowRole })
diag.startup({ electronApp: app, dataDir, logDir })

if (app.requestSingleInstanceLock()) {
  app.on('window-all-closed', () => process.platform === 'darwin' || app.quit())
  app.on('before-quit', quitFlow.beforeQuit)
  app.on('will-quit', () => globalShortcut.unregisterAll())
  app.whenReady().then(start).catch(console.error)
} else {
  app.quit()
}
