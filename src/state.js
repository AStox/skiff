'use strict'
const crypto = require('node:crypto')

const settingsCatalog = require('./settings-catalog')

const ORDER_STEP = 1000
const COLORS = ['#4f6bed', '#7c5ce0', '#d6336c', '#c2700e', '#2f9e5b', '#5f6b7a']

function ensureOrder(items) {
  if (items.some((x) => !Number.isFinite(x.order))) items.forEach((x, i) => { x.order = (i + 1) * ORDER_STEP })
}

function nextOrder(items) {
  ensureOrder(items)
  return items.reduce((max, x) => (x.order > max ? x.order : max), 0) + ORDER_STEP
}

function orderAt(items, index) {
  const prev = items[index - 1]?.order
  const next = items[index + 1]?.order
  const hasPrev = index === 0 || Number.isFinite(prev)
  const hasNext = index === items.length - 1 || Number.isFinite(next)
  if (hasPrev && hasNext) {
    if (items.length === 1) { items[0].order = ORDER_STEP; return }
    if (index === 0) { items[0].order = next - ORDER_STEP; return }
    if (index === items.length - 1) { items[index].order = prev + ORDER_STEP; return }
    if (next - prev >= 1e-6) { items[index].order = (prev + next) / 2; return }
  }
  items.forEach((x, i) => { x.order = (i + 1) * ORDER_STEP })
}
const mac = process.platform === 'darwin'
const SHORTCUTS = {
  'CmdOrCtrl+T': { method: 'ui.emit', params: { name: 'new-tab' } },
  'CmdOrCtrl+L': { method: 'ui.emit', params: { name: 'focus-address' } },
  'CmdOrCtrl+,': { method: 'ui.emit', params: { name: 'toggle-settings' } },
  'CmdOrCtrl+W': { method: 'tabs.close' },
  'CmdOrCtrl+Shift+T': { method: 'archive.restore' },
  'CmdOrCtrl+Shift+N': { method: 'incognito.toggle' },
  'CmdOrCtrl+Shift+C': { method: 'tabs.copyUrl' },
  'CmdOrCtrl+Shift+U': { method: 'ui.emit', params: { name: 'extension-popup' } },
  'CmdOrCtrl+R': { method: 'tabs.reload' },
  'CmdOrCtrl+[': { method: 'tabs.back' },
  'CmdOrCtrl+]': { method: 'tabs.forward' },
  'Ctrl+Tab': { method: 'tabs.cycle', params: { delta: 1 } },
  'Ctrl+Shift+Tab': { method: 'tabs.cycle', params: { delta: -1 } },
  'Ctrl+`': { method: 'tabs.previous' },
  'CmdOrCtrl+Alt+Right': { method: 'spaces.cycle', params: { delta: 1 } },
  'CmdOrCtrl+Alt+Left': { method: 'spaces.cycle', params: { delta: -1 } },
  'CmdOrCtrl+Alt+I': { method: 'ui.devtools', params: { target: 'page' } },
  [mac ? 'Cmd+Left' : 'Alt+Left']: { method: 'tabs.back' },
  [mac ? 'Cmd+Right' : 'Alt+Right']: { method: 'tabs.forward' },
  'CmdOrCtrl+Shift+R': { method: 'tabs.reload', params: { ignoreCache: true } },
  'CmdOrCtrl+Shift+]': { method: 'tabs.cycle', params: { delta: 1 } },
  'CmdOrCtrl+Shift+[': { method: 'tabs.cycle', params: { delta: -1 } },
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`CmdOrCtrl+${n}`, { method: 'tabs.select', params: { index: n === 9 ? -1 : n - 1 } }])),
  'CmdOrCtrl+=': { method: 'tabs.zoom', params: { delta: 1 } },
  'CmdOrCtrl+Plus': { method: 'tabs.zoom', params: { delta: 1 } },
  'CmdOrCtrl+-': { method: 'tabs.zoom', params: { delta: -1 } },
  'CmdOrCtrl+0': { method: 'tabs.zoom', params: { delta: 0 } },
  'CmdOrCtrl+P': { method: 'tabs.print' },
  'CmdOrCtrl+S': { method: 'ui.emit', params: { name: 'toggle-sidebar' } },
  'CmdOrCtrl+J': { method: 'ui.emit', params: { name: 'ask-agent' } },
  'CmdOrCtrl+Shift+J': { method: 'ui.emit', params: { name: 'toggle-downloads' } },
  ...Object.fromEntries([['Left', 'left'], ['Right', 'right'], ['Up', 'top'], ['Down', 'bottom'], ['Enter', 'fill'], ['C', 'center']].map(([key, layout]) => [`${mac ? 'Ctrl+Alt' : 'Ctrl+Super'}+${key}`, { method: 'desk.tile', params: { layout } }]))
}
// System-wide: these fire while another app is in front, so the handler raises Skiff before running the method.
const GLOBAL_SHORTCUTS = {
  'Alt+Space': { method: 'ui.emit', params: { name: 'new-tab' } }
}
const MARGIN = 8
// Arranged layouts leave this strip round the desk; the shell paints it in the active space's colour.
const EDGE = 2
const OFFSET = 28
const HOSTS = 200
const AI = { agents: [], agent: '', model: '', effort: '', machine: '' }
const CHAT = /^skiff:\/\/chat\/c[0-9a-f]{12}$/
// Who may drive a tab, and where that stands. Only the agent's name and the user's take over are saved; the rest is runtime, and a restored tab is idle.
// A bb thread id, as an agent running in bb names its conversation (BB_THREAD_ID).
const THREAD = /^thr_[A-Za-z0-9_-]{1,64}$/
const threadOf = (value) => {
  if (typeof value !== 'string' || !THREAD.test(value)) throw bad('thread must be a bb thread id like thr_abc123')
  return value
}
const AGENT_RUNTIME = ['agentState', 'agentControl', 'agentAt', 'agentUnseen', 'agentSummary', 'agentRequest']
const AGENT_IDLE_MS = 120000

// The codes a command fails with; any other error reaches a caller as `internal`.
const CODES = ['unknown_method', 'bad_params', 'not_found', 'forbidden', 'unauthorized', 'cancelled', 'timeout', 'component_error', 'command_collision', 'bad_schema', 'bad_result', 'user_has_control', 'devtools_attached', 'unavailable']
const err = (code, message) => Object.assign(new Error(message), { code })
const bad = (message) => err('bad_params', message)
const newId = (prefix) => prefix + crypto.randomBytes(4).toString('hex')
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

const findSpace = (s, id) => s.spaces.find((x) => x.id === id)
const findTab = (s, id) => s.tabs.find((x) => x.id === id)
const activeTab = (s) => findTab(s, s.activeTabId)
const isPlain = (t) => !t.favorite && !t.folderId
const BUCKETS = ['favorites', 'unread', 'active', 'progress', 'folders', 'done']
const bucketOf = (t) => (t.favorite ? 'favorites' : t.folderId ? 'folders' : t.status || 'active')
const mark = (tab, status, now) => {
  tab.status = status
  if (status === 'done') tab.doneAt = now
  else delete tab.doneAt
}
const unmark = (tab) => {
  delete tab.status
  delete tab.doneAt
}
// Trails affect list visibility, not independently live Layer windows.
const visibleTabs = (s, spaceId = s.activeSpaceId) => {
  const tabs = s.tabs.filter((t) => t.spaceId === spaceId && !t.userPeek)
  const trail = (parentId) => tabs.filter((t) => isPlain(t) && t.parentId === parentId).flatMap((t) => [t, ...(t.trailCollapsed ? [] : trail(t.id))])
  return [...tabs.filter((t) => t.favorite), ...tabs.filter((t) => t.folderId && !t.favorite), ...trail(undefined)]
}
const isIncognito = (s, spaceId) => !!findSpace(s, spaceId)?.incognito
// One desk holds every ordinary space's windows; the incognito space has a desk of its own.
const sameDesk = (s, a, b) => isIncognito(s, a) === isIncognito(s, b)
// The window a tab's window splits in Full: its trail parent, or deskParentId, which keeps the split when a move to another space ends the trail.
const deskParentOf = (t) => t.deskParentId || t.parentId
// z is one order across the spaces of a desk; windows saved with equal z from separate spaces fall back to last use.
const byZ = (a, b) => a.desk.z - b.desk.z || a.lastActiveAt - b.lastActiveAt
const deskTabs = (s, spaceId = s.activeSpaceId) => s.tabs.filter((t) => t.desk && sameDesk(s, t.spaceId, spaceId)).sort(byZ)
// An agent's tab is on the desk only once the user showed it, even if it was opened where there was no desk to give it a window.
// Visibility is strictly per-tab, never controlled by which space was last picked for creating new tabs.
const isShown = (s, tab) => (tab.desk ? !tab.desk.hidden : (s.activeTabId === tab.id || (isPlain(tab) && !tab.agent)))
// s.desktops {current, list: [{id, number}]} is runtime state, set only where macOS desktops are known; without it every tab is on the one desktop.
const onDesktop = (s, tab) => !s.desktops || tab.desktopId === s.desktops.current
const here = (s) => (s.desktops ? { desktopId: s.desktops.current } : {})
const desktopNumber = (s, id) => s.desktops?.list.find((d) => d.id === id)?.number ?? null
// Back to front: unplaced ordinary tabs in tab order, then placed ones by z, the active tab last. Covers every space on the desk spaceId is on.
function shownTabs(s, spaceId = s.activeSpaceId) {
  const tabs = s.tabs.filter((t) => sameDesk(s, t.spaceId, spaceId) && !t.userPeek && onDesktop(s, t) && isShown(s, t))
  const active = tabs.find((t) => t.id === s.activeTabId)
  return [...tabs.filter((t) => !t.desk), ...tabs.filter((t) => t.desk).sort(byZ)].filter((t) => t !== active).concat(active || [])
}
const deskVisibleTabs = (s, spaceId = s.activeSpaceId) => s.spaces.filter((sp) => sameDesk(s, sp.id, spaceId)).flatMap((sp) => visibleTabs(s, sp.id))
// recentTabs: the tabs that were active before this one, latest first. Runtime only; ids of closed tabs stay until they fall off the end.
function setActiveTab(s, tab, { syncSpace = true } = {}) {
  if (s.activeTabId && s.activeTabId !== tab?.id) s.recentTabs = [s.activeTabId, ...(s.recentTabs || []).filter((id) => id !== s.activeTabId && id !== tab?.id)].slice(0, 50)
  delete s.tabWalk
  s.activeTabId = tab ? tab.id : null
  if (tab) {
    s.activeTabBySpace[tab.spaceId] = tab.id
    if (syncSpace && !tab.needsSpace) s.activeSpaceId = tab.spaceId
    if (!isIncognito(s, tab.spaceId)) {
      s.ordinaryActiveTabId = tab.id
      if (s.desktops) {
        s.activeTabByDesktop ||= {}
        s.activeTabByDesktop[s.desktops.current] = tab.id
      }
    }
  } else if (s.desktops && !isIncognito(s, s.activeSpaceId) && s.activeTabByDesktop) {
    delete s.activeTabByDesktop[s.desktops.current]
  }
}
function pickFrontShown(s, deskSpaceId, exclude = null) {
  const candidates = s.tabs.filter((t) => t !== exclude && sameDesk(s, t.spaceId, deskSpaceId) && !t.userPeek && onDesktop(s, t) && isShown(s, t))
  if (!candidates.length) return null
  const placed = candidates.filter((t) => t.desk).sort(byZ)
  if (placed.length) return placed.at(-1)
  return candidates.sort((a, b) => (a.lastActiveAt || 0) - (b.lastActiveAt || 0)).at(-1)
}
const normalSpace = (s) => [findSpace(s, s.activeSpaceId), ...s.spaces].find((x) => x && !x.incognito)
const origin = (url) => (URL.canParse(url) ? new URL(url).origin : '')
const hostOf = (url) => (URL.canParse(url) ? new URL(url).host : '')

function getSpace(s, id) {
  const space = findSpace(s, id)
  if (!space) throw err('not_found', `No space ${id}`)
  return space
}

function getTab(s, id) {
  const tab = id === undefined ? activeTab(s) : findTab(s, id)
  if (!tab) throw err('not_found', id === undefined ? 'No active tab' : `No tab ${id}`)
  return tab
}

// What a tab can show that is a page: a web address, a document a page made itself (blob:), or a blank window its opener fills in later.
const isPage = (url) => /^(?:https?:|blob:|about:blank)/i.test(url)
// The last two live only in that window: nothing can load them again, so such a tab is never archived, saved or moved to another session.
const lasting = (url) => !/^(?:blob|about):/i.test(url)
const isViewSource = (u) => u.protocol === 'view-source:' && /^view-source:https?:\/\//i.test(u.href)
function webUrl(url) {
  if (!URL.canParse(url)) throw bad(`Not a URL: ${url}`)
  const u = new URL(url)
  if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'chrome-extension:' && !isViewSource(u)) throw bad(`Only http and https URLs can be opened, not ${u.protocol}`)
  return u.href
}

const HOST = /^(localhost|\[[0-9a-f:]+\]|[\w-]+(\.[\w-]+)+)(:\d+)?([/?#].*)?$/i
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])([:/?#]|$)/i
const SCHEME = /^[a-z][a-z0-9+.-]*:/i

function resolveInput(text, searchUrl) {
  const t = typeof text === 'string' ? text.trim() : ''
  if (!t) throw bad('url must be a non-empty string')
  let url
  if (!/\s/.test(t)) {
    if (HOST.test(t)) url = (LOOPBACK.test(t) ? 'http://' : 'https://') + t
    else if (SCHEME.test(t)) url = t
  }
  if (url && URL.canParse(url)) return new URL(url).href
  return searchUrl.replace('%s', () => encodeURIComponent(t))
}

const GOOGLE = 'https://www.google.com/search?q=%s'
const navUrl = (s, text) => webUrl(resolveInput(text, s.settings.searchUrl))

const chatOf = (item) => (CHAT.test(item.url) && isObject(item.chat) && typeof item.chat.agent === 'string' && (item.chat.sessionId === null || typeof item.chat.sessionId === 'string') ? { agent: item.chat.agent.slice(0, 40), ...(typeof item.chat.machine === 'string' && item.chat.machine && { machine: item.chat.machine.slice(0, 200) }), sessionId: item.chat.sessionId?.slice(0, 500) ?? null } : null)

// The first agent setting was a single {command}; it becomes an agent named after the command's program.
// The fast driver's choices: which agent, and its account, model and effort; an empty or missing one means Skiff picks (see driver-agent.js).
const DRIVER_KEYS = ['agent', 'account', 'model', 'effort']
function driverSettings(raw) {
  if (!isObject(raw) || Object.keys(raw).some((key) => !DRIVER_KEYS.includes(key))) throw bad(`driver takes only ${DRIVER_KEYS.join(', ')}`)
  const out = {}
  for (const key of DRIVER_KEYS) {
    if (raw[key] === undefined || raw[key] === '') continue
    if (typeof raw[key] !== 'string' || raw[key].length > 200) throw bad(`driver.${key} must be a string of at most 200 characters`)
    out[key] = raw[key]
  }
  return out
}

function loadAi(raw) {
  if (isObject(raw) && typeof raw.command === 'string' && raw.agents === undefined) {
    const command = raw.command.trim().slice(0, 500)
    const name = command.split(/\s+/)[0].split('/').pop().replace(/['"]/g, '').slice(0, 40) || 'Agent'
    return command ? { ...AI, agents: [{ name, command }], agent: name } : { ...AI }
  }
  try {
    return aiSettings(raw)
  } catch {
    return { ...AI }
  }
}

function load(raw = {}) {
  const s = {
    userPeek: null,
    folders: [],
    profiles: [],
    linkRules: [],
    splitBySpace: {},
    spaces: (Array.isArray(raw.spaces) ? raw.spaces : []).filter((x) => !x.incognito),
    activeSpaceId: raw.activeSpaceId,
    activeTabId: typeof raw.activeTabId === 'string' ? raw.activeTabId : null,
    tabs: (Array.isArray(raw.tabs) ? raw.tabs : []).filter((t) => !t.userPeek),
    activeTabBySpace: { ...raw.activeTabBySpace },
    archive: Array.isArray(raw.archive) ? raw.archive : [],
    collapsed: { ...raw.collapsed },
    settings: { autoArchiveHour: 5, searchUrl: GOOGLE, historyRetentionDays: 90, downloadAskWhere: false, downloadDirectory: '', agentAutoArchive: true, hideEars: true, buoyPerSpace: false, memorySaver: false, memorySaverMinutes: 30, transcriptRecovery: false, transcriptRetentionDays: 30, ...raw.settings, ai: loadAi(raw.settings?.ai), driver: (() => { try { return driverSettings(raw.settings?.driver ?? {}) } catch { return {} } })(), shortcuts: { ...SHORTCUTS, ...raw.settings?.shortcuts }, globalShortcuts: { ...GLOBAL_SHORTCUTS, ...raw.settings?.globalShortcuts } },
    window: { width: 1280, height: 800, ...raw.window },
    deskHosts: Object.fromEntries(Object.entries(isObject(raw.deskHosts) ? raw.deskHosts : {}).map(([host, rect]) => [host, deskRect(rect)]).filter(([, rect]) => rect).slice(-HOSTS))
  }
  // Before settings version 1 a saved DuckDuckGo URL is the old untouched default, not a choice
  if (!(s.settings.version >= 1) && s.settings.searchUrl === 'https://duckduckgo.com/?q=%s') s.settings.searchUrl = GOOGLE
  s.settings.version = 1
  // The hours-idle rule became a daily hour; a saved zero or less meant "never archive".
  if ('autoArchiveHours' in s.settings) {
    if (!(s.settings.autoArchiveHours > 0) && raw.settings.autoArchiveHour === undefined) s.settings.autoArchiveHour = -1
    delete s.settings.autoArchiveHours
  }
  delete s.settings.shell
  delete s.settings.browserIdentity
  for (const id of ['tabLayout', 'buoyOrientation']) if (!settingsCatalog.get(id).enum.includes(s.settings[id])) s.settings[id] = settingsCatalog.get(id).default
  const j = s.settings.shortcuts['CmdOrCtrl+J']
  if (j?.method === 'ui.emit' && j.params?.name === 'toggle-ai') s.settings.shortcuts['CmdOrCtrl+J'] = SHORTCUTS['CmdOrCtrl+J']
  if (s.settings.shortcuts['CmdOrCtrl+Shift+N']?.method === 'incognito.open' && !s.settings.shortcuts['CmdOrCtrl+Shift+N'].params) s.settings.shortcuts['CmdOrCtrl+Shift+N'] = SHORTCUTS['CmdOrCtrl+Shift+N']
  if (!s.spaces.length) s.spaces.push({ id: newId('s'), name: 'Home', color: COLORS[0] })
  for (const space of s.spaces) {
    if (space.background !== undefined) space.background = background(space.background) || null
    if (space.order !== undefined && !Number.isFinite(space.order)) delete space.order
  }
  if (!findSpace(s, s.activeSpaceId)) s.activeSpaceId = s.spaces[0].id
  for (const tab of s.tabs) {
    if (tab.order !== undefined && !Number.isFinite(tab.order)) delete tab.order
    if (!Number.isSafeInteger(tab.desktopId)) delete tab.desktopId
    const control = tab.agentControl === 'user' ? 'user' : 'agent'
    for (const key of AGENT_RUNTIME) delete tab[key]
    const agent = typeof tab.agent === 'string' ? tab.agent.trim().slice(0, 40) : ''
    if (agent && !tab.chat && /^https?:/.test(tab.url)) Object.assign(tab, { agent, agentState: 'idle', agentControl: control, agentAt: 0 })
    else { delete tab.agent; delete tab.agentHanded }
    if (typeof tab.customTitle === 'string' && tab.customTitle.trim()) tab.customTitle = tab.customTitle.trim().slice(0, 300)
    else delete tab.customTitle
    if (!tab.agent || !THREAD.test(tab.agentThread)) delete tab.agentThread
    // The conversation is open unless folded (agentPanel false).
    if (!tab.agentThread || tab.agentPanel !== false) delete tab.agentPanel
  }
  for (const item of [...s.tabs, ...s.archive]) {
    const chat = chatOf(item)
    if (chat) item.chat = chat
    else delete item.chat
    delete item.browserIdentity
  }
  s.tabs = s.tabs.filter((t) => findSpace(s, t.spaceId) && (/^(?:https?|view-source:https?):/.test(t.url) || t.chat))
  s.archive = s.archive.filter((a) => !/^skiff:/.test(a.url) || a.chat)
  for (const tab of s.tabs) tab.sessionPartition ||= findSpace(s, tab.spaceId)?.sessionPartition || 'persist:main'
  loadOrganization(s, raw)
  for (const tab of s.tabs) {
    if (!isPlain(tab)) unmark(tab)
    else if (!(tab.status === 'unread' || (tab.status === 'done' && Number.isFinite(tab.doneAt)))) mark(tab, 'active')
  }
  for (const tab of s.tabs) {
    if (tab.desk === undefined) continue
    const d = isObject(tab.desk) && deskRect(tab.desk)
    if (d && Number.isFinite(tab.desk.z)) tab.desk = { ...d, z: tab.desk.z, ...(tab.desk.hidden === true && { hidden: true }) }
    else delete tab.desk
  }
  // Windows of other spaces now share the desk: ones never given a window of their own stay off it until shown, so an upgrade does not open every page at once.
  for (const tab of s.tabs) {
    if (!tab.desk && isPlain(tab) && !tab.agent && tab.spaceId !== s.activeSpaceId && !isIncognito(s, tab.spaceId)) tab.desk = { ...defaultDesk(s, tab), z: 0, hidden: true }
  }
  for (const item of [...s.tabs, ...s.archive]) if (!/^\.\.\/favicons\/[0-9a-f]{24}\.\w+$/.test(item.favicon)) item.favicon = ''
  for (const tab of s.tabs) {
    const parent = findTab(s, tab.parentId)
    if (!parent || parent.spaceId !== tab.spaceId || !isPlain(parent) || !isPlain(tab)) delete tab.parentId
    const deskParent = findTab(s, tab.deskParentId)
    if (!deskParent || !sameDesk(s, deskParent.spaceId, tab.spaceId) || !isPlain(deskParent) || !isPlain(tab)) delete tab.deskParentId
  }
  for (const [key, of] of [['parentId', (t) => t.parentId], ['deskParentId', deskParentOf]]) {
    for (const tab of s.tabs) {
      const seen = new Set([tab.id])
      for (let t = findTab(s, of(tab)); t; t = findTab(s, of(t))) {
        if (seen.has(t.id)) { delete tab[key]; break }
        seen.add(t.id)
      }
    }
  }
  for (const [spaceId, tabId] of Object.entries(s.activeTabBySpace)) {
    if (!s.tabs.some((t) => t.spaceId === spaceId && t.id === tabId)) delete s.activeTabBySpace[spaceId]
  }
  if (!findTab(s, s.activeTabId)) s.activeTabId = s.activeTabBySpace[s.activeSpaceId] || null
  if (s.activeTabId) s.ordinaryActiveTabId = s.activeTabId
  for (const [spaceId, split] of Object.entries(isObject(raw.splitBySpace) ? raw.splitBySpace : {})) {
    try {
      if (split.ids?.every((id) => findTab(s, id)?.spaceId === spaceId)) setSplit(s, split)
    } catch { /* Invalid saved pairs must not hide otherwise valid tabs. */ }
  }
  return s
}

function release(s, tab) {
  if (s.activeTabBySpace[tab.spaceId] === tab.id) delete s.activeTabBySpace[tab.spaceId]
  if (s.ordinaryActiveTabId === tab.id) delete s.ordinaryActiveTabId
  if (s.activeTabByDesktop) {
    for (const [d, id] of Object.entries(s.activeTabByDesktop)) if (id === tab.id) delete s.activeTabByDesktop[d]
  }
  if (s.activeTabId !== tab.id) return
  // Closing the tab you are in never lands you on an agent's tab, and picks across every space sharing this desk & desktop.
  const list = deskVisibleTabs(s, tab.spaceId).filter((t) => (isPlain(t) || t === tab) && (t === tab || !t.agent) && (!s.desktops || t.desktopId === tab.desktopId))
  // On the desk the window beneath comes forward, the opener first, so no other window changes place.
  const beneath = tab.desk && shownTabs(s, tab.spaceId).filter((t) => t !== tab && t.desk && !t.agent)
  const next = (beneath?.find((t) => t.id === tab.parentId) || beneath?.at(-1)) || list[list.indexOf(tab) + 1] || list[list.indexOf(tab) - 1] || null
  setActiveTab(s, next)
  if (next) look(s)
}

function detach(s, tab) {
  for (const child of s.tabs.filter((t) => t.parentId === tab.id)) {
    if (tab.parentId) child.parentId = tab.parentId
    else delete child.parentId
  }
  for (const child of s.tabs.filter((t) => t.deskParentId === tab.id)) {
    if (deskParentOf(tab)) child.deskParentId = deskParentOf(tab)
    else delete child.deskParentId
  }
  delete tab.parentId
  delete tab.deskParentId
}

function dropTab(s, tab) {
  cleanupSplit(s, tab.id)
  if (s.userPeek === tab.id) s.userPeek = null
  release(s, tab)
  detach(s, tab)
  s.tabs.splice(s.tabs.indexOf(tab), 1)
}

// Returns whether the archive has it.
function archiveTab(s, tab, now) {
  dropTab(s, tab)
  if (!lasting(tab.url)) return false
  s.archive.unshift({ id: tab.id, spaceId: tab.spaceId, url: tab.url, title: tab.title, favicon: tab.favicon, sessionPartition: tab.sessionPartition, ...(tab.profileId && { profileId: tab.profileId }), arcSourceId: tab.arcSourceId, arcSourceKind: tab.arcSourceKind, chat: tab.chat, ...(tab.needsSpace && { needsSpace: true }), archivedAt: now })
  // ponytail: flat cap of 500, oldest entries dropped; page or cap per space if the archive becomes a real history
  s.archive.length = Math.min(s.archive.length, 500)
  return true
}

function color(value) {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw bad('color must look like #rrggbb')
  return value
}

// Only typed color data crosses into CSS. null records an explicit manual override.
function background(value) {
  if (!isObject(value)) return undefined
  const validColor = (v) => typeof v === 'string' && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(v)
  const stops = (v) => Array.isArray(v) && v.length <= 16 && v.every(validColor)
  const result = {}
  for (const appearance of ['light', 'dark']) {
    const layer = value[appearance]
    if (layer === undefined) continue
    if (!isObject(layer) || !validColor(layer.color)) return undefined
    result[appearance] = { color: layer.color }
    if (layer.colors !== undefined) {
      if (!stops(layer.colors) || !layer.colors.length || !stops(layer.overlayColors) ||
          !Number.isFinite(layer.intensity) || layer.intensity < 0 || layer.intensity > 1) return undefined
      Object.assign(result[appearance], { colors: [...layer.colors], overlayColors: [...layer.overlayColors], intensity: layer.intensity })
    }
  }
  return Object.keys(result).length ? result : undefined
}

function name(value) {
  if (typeof value !== 'string' || !value.trim()) throw bad('name must be a non-empty string')
  return value.trim().slice(0, 60)
}

function folder(value = '') {
  if (typeof value !== 'string') throw bad('folder must be a string')
  return value.trim().slice(0, 80)
}

function getFolder(s, id) {
  const value = s.folders.find((x) => x.id === id)
  if (!value) throw err('not_found', `No folder ${id}`)
  return value
}

function folderPath(s, value) {
  const parts = [value.name]
  for (let parent = s.folders.find((x) => x.id === value.parentId); parent; parent = s.folders.find((x) => x.id === parent.parentId)) parts.unshift(parent.name)
  return parts.join(' / ')
}

function refreshFolderLabels(s) {
  s.collapsed = {}
  for (const value of s.folders) if (value.collapsed) s.collapsed[`${value.spaceId}/${folderPath(s, value)}`] = true
  for (const tab of s.tabs) {
    const value = s.folders.find((x) => x.id === tab.folderId && x.spaceId === tab.spaceId)
    if (value) tab.folder = folderPath(s, value)
    else if (tab.folderId) { delete tab.folderId; delete tab.folder; if (!tab.favorite) mark(tab, 'active') }
  }
}

function ensureFolder(s, spaceId, label) {
  if (!label) return null
  return s.folders.find((x) => x.spaceId === spaceId && folderPath(s, x) === label) || createFolder(s, { spaceId, name: label })
}

function createFolder(s, p) {
  const parent = p.parentId ? getFolder(s, p.parentId) : null
  const spaceId = getSpace(s, p.spaceId ?? parent?.spaceId ?? s.activeSpaceId).id
  if (parent && parent.spaceId !== spaceId) throw bad('Parent folder must be in the same space')
  const label = folder(p.name)
  if (!label) throw bad('Folder name must not be empty')
  const value = { id: newId('f'), name: label, spaceId, parentId: parent?.id || null, collapsed: false, order: nextOrder(s.folders) }
  s.folders.push(value)
  return value
}

function updateFolder(s, p) {
  const value = getFolder(s, p.id)
  const next = {}
  if (p.name !== undefined) {
    next.name = folder(p.name)
    if (!next.name) throw bad('Folder name must not be empty')
  }
  if (p.collapsed !== undefined) {
    if (typeof p.collapsed !== 'boolean') throw bad('collapsed must be true or false')
    next.collapsed = p.collapsed
  }
  if (p.favorite !== undefined) {
    if (typeof p.favorite !== 'boolean') throw bad('favorite must be true or false')
    if (p.favorite) next.favorite = true
    else delete value.favorite
  }
  Object.assign(value, next)
  refreshFolderLabels(s)
  return value
}

function moveFolder(s, p) {
  const value = getFolder(s, p.id)
  const parent = p.parentId === undefined ? (p.spaceId && p.spaceId !== value.spaceId ? null : s.folders.find((x) => x.id === value.parentId)) : p.parentId === null ? null : getFolder(s, p.parentId)
  const spaceId = getSpace(s, p.spaceId ?? parent?.spaceId ?? value.spaceId).id
  if (parent && parent.spaceId !== spaceId) throw bad('Parent folder must be in the destination space')
  for (let item = parent; item; item = s.folders.find((x) => x.id === item.parentId)) if (item.id === value.id) throw bad('Folders cannot contain themselves')
  if (p.index !== undefined && (!Number.isInteger(p.index) || p.index < 0)) throw bad('index must be a non-negative integer')
  if (isIncognito(s, spaceId) !== isIncognito(s, value.spaceId)) throw bad('Folders cannot move into or out of incognito')
  const descendants = new Set([value.id])
  for (let size = -1; size !== descendants.size;) {
    size = descendants.size
    for (const item of s.folders) if (descendants.has(item.parentId)) descendants.add(item.id)
  }
  if (spaceId !== value.spaceId) {
    for (const tab of s.tabs.filter((t) => descendants.has(t.folderId))) {
      cleanupSplit(s, tab.id)
      release(s, tab)
      detach(s, tab)
      tab.spaceId = spaceId
    }
    for (const item of s.folders) if (descendants.has(item.id)) item.spaceId = spaceId
  }
  value.parentId = parent?.id || null
  if (p.index !== undefined) {
    s.folders.splice(s.folders.indexOf(value), 1)
    const peers = s.folders.filter((x) => x.spaceId === spaceId && x.parentId === value.parentId)
    const before = peers[p.index]
    const insertAt = before ? s.folders.indexOf(before) : s.folders.length
    s.folders.splice(insertAt, 0, value)
    orderAt(s.folders, insertAt)
    // Lists place populated folders at their first tab, preserving legacy mixed pin order.
    const moving = s.tabs.filter((tab) => descendants.has(tab.folderId))
    const remaining = s.tabs.filter((tab) => !descendants.has(tab.folderId))
    const positions = new Map()
    remaining.forEach((tab, index) => {
      let group = s.folders.find((f) => f.id === tab.folderId && f.spaceId === spaceId)
      while (group && group.parentId !== value.parentId) group = s.folders.find((f) => f.id === group.parentId)
      if (!group) return
      const position = positions.get(group.id)
      if (position) position.last = index
      else positions.set(group.id, { first: index, last: index })
    })
    const next = peers.slice(p.index).find((f) => positions.has(f.id))
    const previous = peers.slice(0, p.index).reverse().find((f) => positions.has(f.id))
    if (moving.length && (next || previous)) {
      const at = next ? positions.get(next.id).first : positions.get(previous.id).last + 1
      remaining.splice(at, 0, ...moving)
      s.tabs.splice(0, s.tabs.length, ...remaining)
      s.tabs.forEach((x, i) => { x.order = (i + 1) * ORDER_STEP })
    }
  }
  refreshFolderLabels(s)
  return value
}

function removeFolder(s, p) {
  const value = getFolder(s, p.id)
  for (const item of s.folders) if (item.parentId === value.id) item.parentId = value.parentId
  for (const tab of s.tabs.filter((t) => t.folderId === value.id)) {
    if (value.parentId) tab.folderId = value.parentId
    else { delete tab.folderId; delete tab.folder; if (!tab.favorite) mark(tab, 'active') }
  }
  s.folders.splice(s.folders.indexOf(value), 1)
  refreshFolderLabels(s)
  return null
}

function setTrailCollapsed(s, p) {
  const tab = userTab(s, p.id)
  if (!isPlain(tab)) throw bad('Only ordinary tabs have trails')
  if (typeof p.collapsed !== 'boolean') throw bad('collapsed must be true or false')
  if (p.collapsed) tab.trailCollapsed = true
  else delete tab.trailCollapsed
  return tab
}

function getProfile(s, id) {
  const profile = s.profiles.find((x) => x.id === id)
  if (!profile) throw err('not_found', `No profile ${id}`)
  return profile
}

function ensureProfile(s, partition) {
  if (!/^persist:[a-zA-Z0-9._-]+$/.test(partition)) throw bad('Profile partition must be persistent')
  let profile = s.profiles.find((x) => x.partition === partition)
  if (!profile) {
    const id = partition === 'persist:main' ? 'main' : 'p' + crypto.createHash('sha256').update(partition).digest('hex').slice(0, 16)
    profile = { id, name: partition === 'persist:main' ? 'Default' : partition.slice(8), partition }
    s.profiles.push(profile)
  }
  return profile
}

function createProfile(s, p) {
  const profile = { id: newId('p'), name: name(p.name), partition: `persist:${newId('profile-')}` }
  s.profiles.push(profile)
  return profile
}

function updateProfile(s, p) {
  const profile = getProfile(s, p.id)
  profile.name = name(p.name)
  return profile
}

function assignProfile(s, p) {
  const space = getSpace(s, p.spaceId ?? s.activeSpaceId)
  const profile = getProfile(s, p.profileId)
  if (space.incognito) throw bad('Incognito cannot use a persistent profile')
  space.profileId = profile.id
  space.sessionPartition = profile.partition
  return space
}

function removeProfile(s, p) {
  const profile = getProfile(s, p.id)
  if (profile.partition === 'persist:main') throw bad('The default profile cannot be removed')
  const fallback = ensureProfile(s, 'persist:main')
  for (const space of s.spaces) if (space.profileId === profile.id) assignProfile(s, { spaceId: space.id, profileId: fallback.id })
  for (const tab of [...s.tabs, ...s.archive]) if (tab.profileId === profile.id) delete tab.profileId
  s.linkRules = s.linkRules.filter((x) => x.profileId !== profile.id)
  s.profiles.splice(s.profiles.indexOf(profile), 1)
  return null
}

function linkHost(value) {
  if (typeof value !== 'string' || !value || value !== value.trim()) throw bad('host must be an exact hostname or *.suffix')
  const wildcard = value.startsWith('*.')
  const host = wildcard ? value.slice(2) : value
  if (!wildcard && /^\[[0-9a-f:]+\]$/i.test(host)) {
    try { return new URL(`https://${host}`).hostname } catch { throw bad('Invalid IPv6 hostname') }
  }
  if (!host || /[\\/:?#@\s*%]/.test(host)) throw bad('host must not include a scheme, port, path or credentials')
  let normalized
  try { normalized = new URL(`https://${host}`).hostname } catch { throw bad('Invalid hostname') }
  if (!normalized || normalized.endsWith('.') || normalized.length > 253 || normalized.split('.').some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) throw bad('Invalid hostname')
  if (wildcard && (!normalized.includes('.') || /^[0-9.]+$/.test(normalized))) throw bad('Wildcard must name a domain suffix')
  return (wildcard ? '*.' : '') + normalized
}

function setLinkRule(s, p) {
  const previous = p.id === undefined ? null : s.linkRules.find((x) => x.id === p.id)
  if (p.id !== undefined && !previous) throw err('not_found', `No link rule ${p.id}`)
  const host = linkHost(p.host)
  const space = getSpace(s, p.spaceId)
  if (space.incognito) throw bad('External links cannot target incognito')
  const profile = p.profileId === undefined || p.profileId === null ? null : getProfile(s, p.profileId)
  if (s.linkRules.some((x) => x !== previous && x.host === host)) throw bad('A rule for this host already exists')
  const value = { id: previous?.id || newId('r'), host, spaceId: space.id, ...(profile && { profileId: profile.id }) }
  if (previous) s.linkRules.splice(s.linkRules.indexOf(previous), 1, value)
  else s.linkRules.push(value)
  return value
}

function removeLinkRule(s, p) {
  const index = s.linkRules.findIndex((x) => x.id === p.id)
  if (index < 0) throw err('not_found', `No link rule ${p.id}`)
  s.linkRules.splice(index, 1)
  return null
}

function routeLink(s, p) {
  const url = webUrl(p.url)
  const parsed = new URL(url)
  if (!['http:', 'https:'].includes(parsed.protocol)) throw bad('External links must use http or https')
  const host = parsed.hostname.toLowerCase()
  const candidates = s.linkRules.filter((rule) => rule.host === host || rule.host.startsWith('*.') && host.endsWith(rule.host.slice(1)) && host !== rule.host.slice(2))
  candidates.sort((a, b) => Number(a.host.startsWith('*.')) - Number(b.host.startsWith('*.')) || b.host.length - a.host.length)
  const rule = candidates[0]
  const space = rule ? getSpace(s, rule.spaceId) : normalSpace(s)
  const profile = s.profiles.find((x) => x.id === (rule?.profileId || space.profileId))
  const needsSpace = !rule && s.spaces.filter((x) => !x.incognito).length > 1
  return { url, spaceId: space.id, ...(profile && { profileId: profile.id }), sessionPartition: rule?.profileId ? profile.partition : space.sessionPartition || 'persist:main', ...(needsSpace && { needsSpace }) }
}

function splitRatio(value = .5) {
  if (!Number.isFinite(value) || value < .1 || value > .9) throw bad('ratio must be between 0.1 and 0.9')
  return value
}

function setSplit(s, p, now) {
  if (!Array.isArray(p.ids) || p.ids.length !== 2 || !p.ids.every((id) => typeof id === 'string' && id) || p.ids[0] === p.ids[1]) throw bad('Split needs two distinct tab IDs')
  const tabs = p.ids.map((id) => getTab(s, id))
  if (tabs.some((t) => t.agent || t.userPeek || t.chat || t.needsSpace || !/^https?:/.test(t.url)) || tabs[0].spaceId !== tabs[1].spaceId) throw bad('Split needs two web tabs in the same space')
  const spaceId = tabs[0].spaceId
  const activeId = p.activeId ?? (p.ids.includes(s.activeTabBySpace[spaceId]) ? s.activeTabBySpace[spaceId] : p.ids[0])
  if (!p.ids.includes(activeId)) throw bad('activeId must belong to the split')
  const split = { ids: [...p.ids], ratio: splitRatio(p.ratio), activeId }
  s.splitBySpace[spaceId] = split
  if (now !== undefined) activateTab(s, { id: activeId }, now)
  return split
}

function resizeSplit(s, p) {
  const spaceId = getSpace(s, p.spaceId ?? s.activeSpaceId).id
  const split = s.splitBySpace[spaceId]
  if (!split) throw err('not_found', 'No split in this space')
  if (p.ratio === undefined) throw bad('ratio is required')
  split.ratio = splitRatio(p.ratio)
  return split
}

function clearSplit(s, p = {}) {
  const spaceId = getSpace(s, p.spaceId ?? s.activeSpaceId).id
  delete s.splitBySpace[spaceId]
  return null
}

function cleanupSplit(s, id) {
  for (const [spaceId, split] of Object.entries(s.splitBySpace)) if (split.ids.includes(id)) delete s.splitBySpace[spaceId]
}

function createPeek(s, p, now) {
  const source = getTab(s, p.sourceId)
  if (source.agent || source.userPeek || source.chat || source.needsSpace) throw bad('Peek source must be a user web tab')
  if (!sameDesk(s, source.spaceId, s.activeSpaceId)) throw bad('Peek source must be on the current desk')
  const url = webUrl(p.url)
  if (!/^https?:/.test(url)) throw bad('Peek requires an http or https URL')
  if (s.userPeek) dismissPeek(s, {})
  const tab = { id: newId('t'), spaceId: source.spaceId, sourceId: source.id, sessionPartition: source.sessionPartition, ...(source.profileId && { profileId: source.profileId }), userPeek: true, url, title: url, favicon: '', favorite: false, createdAt: now, lastActiveAt: now, ...here(s) }
  s.tabs.push(tab)
  s.userPeek = tab.id
  return tab
}

function promotePeek(s, p = {}, now) {
  const tab = getTab(s, p.id ?? s.userPeek)
  if (!tab.userPeek) throw bad('Tab is not a link peek')
  delete tab.userPeek
  delete tab.sourceId
  s.userPeek = null
  if (s.desktops) tab.desktopId = s.desktops.current
  if (s.deskSize) tab.desk = { ...newDesk(s, tab), z: 0 }
  return activateTab(s, { id: tab.id }, now)
}

function dismissPeek(s, p = {}) {
  if (p.id === undefined && !s.userPeek) return null
  const tab = getTab(s, p.id ?? s.userPeek)
  if (!tab.userPeek) throw bad('Tab is not a link peek')
  dropTab(s, tab)
  return { closed: tab.id }
}

function loadOrganization(s, raw) {
  const records = Array.isArray(raw.profiles) ? raw.profiles : []
  for (const p of records) {
    if (!isObject(p) || typeof p.id !== 'string' || !p.id || typeof p.name !== 'string' || !p.name.trim() || !/^persist:[a-zA-Z0-9._-]+$/.test(p.partition) || s.profiles.some((x) => x.id === p.id || x.partition === p.partition)) continue
    s.profiles.push({ id: p.id, name: name(p.name), partition: p.partition })
  }
  ensureProfile(s, 'persist:main')
  for (const space of s.spaces) {
    const assigned = s.profiles.find((x) => x.id === space.profileId)
    const profile = /^persist:[a-zA-Z0-9._-]+$/.test(space.sessionPartition) ? ensureProfile(s, space.sessionPartition) : assigned || ensureProfile(s, 'persist:main')
    space.profileId = profile.id
    space.sessionPartition = profile.partition
  }
  for (const tab of [...s.tabs, ...s.archive]) {
    const partition = tab.sessionPartition || findSpace(s, tab.spaceId)?.sessionPartition || 'persist:main'
    tab.sessionPartition = partition
    const profile = s.profiles.find((x) => x.partition === partition) || (!Array.isArray(raw.profiles) && /^persist:[a-zA-Z0-9._-]+$/.test(partition) ? ensureProfile(s, partition) : null)
    if (profile) tab.profileId = profile.id
    else delete tab.profileId
    if (tab.trailCollapsed !== true) delete tab.trailCollapsed
  }
  for (const f of Array.isArray(raw.folders) ? raw.folders : []) {
    if (!isObject(f) || typeof f.id !== 'string' || !f.id || typeof f.name !== 'string' || !f.name || !findSpace(s, f.spaceId) || s.folders.some((x) => x.id === f.id)) continue
    s.folders.push({ id: f.id, name: f.name, spaceId: f.spaceId, parentId: typeof f.parentId === 'string' ? f.parentId : null, collapsed: f.collapsed === true, ...(f.favorite === true && { favorite: true }), ...(Number.isFinite(f.order) && { order: f.order }), ...(f.arcSourceId && { arcSourceId: f.arcSourceId }) })
  }
  for (const f of s.folders) {
    const seen = new Set([f.id])
    for (let id = f.parentId; id;) {
      const parent = s.folders.find((x) => x.id === id)
      if (!parent || parent.spaceId !== f.spaceId || seen.has(id)) { f.parentId = null; break }
      seen.add(id)
      id = parent.parentId
    }
  }
  for (const tab of s.tabs) {
    const wasPinned = tab.pinned === true
    delete tab.pinned
    if (tab.favorite) { delete tab.folderId; delete tab.folder; continue }
    let value = s.folders.find((x) => x.id === tab.folderId && x.spaceId === tab.spaceId)
    if (!value && typeof tab.folder === 'string' && tab.folder) {
      // A legacy label is one literal name, not a guessed hierarchy.
      value = s.folders.find((x) => x.spaceId === tab.spaceId && folderPath(s, x) === tab.folder)
      if (!value) { value = { id: newId('f'), name: tab.folder, spaceId: tab.spaceId, parentId: null, collapsed: false }; s.folders.push(value) }
    }
    if (value) tab.folderId = value.id
    else {
      delete tab.folderId
      delete tab.folder
      if (wasPinned) tab.favorite = true
    }
  }
  for (const [key, collapsed] of Object.entries(Array.isArray(raw.folders) ? {} : s.collapsed)) {
    if (!collapsed) continue
    const space = s.spaces.find((x) => key.startsWith(`${x.id}/`))
    if (space) {
      const value = ensureFolder(s, space.id, key.slice(space.id.length + 1))
      if (value) value.collapsed = true
    }
  }
  refreshFolderLabels(s)
  for (const rule of Array.isArray(raw.linkRules) ? raw.linkRules : []) {
    try {
      if (!isObject(rule) || typeof rule.id !== 'string' || !rule.id || s.linkRules.some((x) => x.id === rule.id)) continue
      const value = setLinkRule(s, { ...rule, id: undefined })
      value.id = rule.id
    } catch { /* Ignore invalid destinations rather than routing externally into private state. */ }
  }
}

function delta(value) {
  if (!Number.isInteger(value)) throw bad('delta must be an integer')
  return value
}

function createSpace(s, p) {
  const space = { id: newId('s'), name: name(p.name), color: p.color === undefined ? COLORS[s.spaces.length % COLORS.length] : color(p.color), order: nextOrder(s.spaces.filter((x) => !x.incognito)) }
  const profile = p.profileId === undefined ? s.profiles.find((x) => x.partition === 'persist:main') : getProfile(s, p.profileId)
  if (profile) Object.assign(space, { profileId: profile.id, sessionPartition: profile.partition })
  s.spaces.push(space)
  return space
}

function updateSpace(s, p) {
  const space = getSpace(s, p.id)
  const next = {}
  if (p.name !== undefined) next.name = name(p.name)
  if (p.color !== undefined) {
    next.color = color(p.color)
    next.background = null
  }
  return Object.assign(space, next)
}

function moveSpace(s, p) {
  const space = getSpace(s, p.id)
  if (!Number.isInteger(p.index)) throw bad('index must be an integer')
  const index = Math.max(0, Math.min(s.spaces.length - 1, p.index))
  s.spaces.splice(s.spaces.indexOf(space), 1)
  s.spaces.splice(index, 0, space)
  if (!space.incognito) {
    const normal = s.spaces.filter((x) => !x.incognito)
    orderAt(normal, normal.indexOf(space))
  }
  return space
}

function removeSpace(s, p, now) {
  const space = getSpace(s, p.id)
  if (!space.incognito && s.spaces.filter((x) => !x.incognito).length === 1) throw bad('The last space cannot be removed')
  const i = s.spaces.indexOf(space)
  for (const tab of s.tabs.filter((t) => t.spaceId === space.id)) (space.incognito || tab.userPeek ? dropTab : archiveTab)(s, tab, now)
  s.spaces.splice(i, 1)
  delete s.activeTabBySpace[space.id]
  delete s.splitBySpace[space.id]
  s.folders = s.folders.filter((x) => x.spaceId !== space.id)
  s.linkRules = s.linkRules.filter((x) => x.spaceId !== space.id)
  for (const key of Object.keys(s.collapsed)) if (key.startsWith(`${space.id}/`)) delete s.collapsed[key]
  if (s.activeSpaceId === space.id) {
    const fallbackSpace = s.spaces[Math.max(0, i - 1)].id
    if (space.incognito) {
      const remembered = s.desktops && s.activeTabByDesktop?.[s.desktops.current]
      const candidate = findTab(s, remembered) || findTab(s, s.ordinaryActiveTabId)
      const restored = (candidate && !isIncognito(s, candidate.spaceId) && !candidate.userPeek && onDesktop(s, candidate) && isShown(s, candidate) ? candidate : null) || pickFrontShown(s, fallbackSpace)
      s.activeSpaceId = restored?.spaceId || fallbackSpace
      setActiveTab(s, restored, { syncSpace: false })
      if (restored) look(s)
    } else {
      s.activeSpaceId = activeTab(s)?.spaceId || fallbackSpace
    }
  }
  return null
}

// Spaces only choose which space new tabs open in (and show in the command bar); switching between ordinary spaces never changes the active or visible tabs.
// Incognito still keeps its own isolated desk.
function activateSpace(s, p) {
  const spaceId = getSpace(s, p.id).id
  const crossing = !sameDesk(s, s.activeSpaceId, spaceId)
  if (!crossing) {
    s.activeSpaceId = spaceId
    return null
  }
  if (s.userPeek && !sameDesk(s, getTab(s, s.userPeek).spaceId, spaceId)) dismissPeek(s, {})
  const leavingIncognito = isIncognito(s, s.activeSpaceId)
  const prev = activeTab(s)
  if (!leavingIncognito && prev && !isIncognito(s, prev.spaceId)) {
    s.ordinaryActiveTabId = prev.id
    if (s.desktops) {
      s.activeTabByDesktop ||= {}
      s.activeTabByDesktop[s.desktops.current] = prev.id
    }
  }
  s.activeSpaceId = spaceId
  if (p.show !== false) {
    let next = null
    if (leavingIncognito) {
      const remembered = s.desktops && s.activeTabByDesktop?.[s.desktops.current]
      const candidate = findTab(s, remembered) || findTab(s, s.ordinaryActiveTabId)
      next = (candidate && !isIncognito(s, candidate.spaceId) && !candidate.userPeek && onDesktop(s, candidate) && isShown(s, candidate) ? candidate : null) || pickFrontShown(s, spaceId)
    } else {
      next = pickFrontShown(s, spaceId)
    }
    setActiveTab(s, next, { syncSpace: false })
    if (next) look(s)
  }
  return null
}

function cycleSpace(s, p) {
  const n = s.spaces.length
  const i = s.spaces.findIndex((x) => x.id === s.activeSpaceId)
  activateSpace(s, { id: s.spaces[(((i + delta(p.delta)) % n) + n) % n].id })
  return null
}

// A persistent partition, so the built-in blocker runs there; the main process wipes its site data when the space closes and at every start.
const INCOGNITO_PARTITION = 'persist:incognito'

function openIncognito(s) {
  let space = s.spaces.find((x) => x.incognito)
  if (!space) s.spaces.push(space = { id: newId('s'), name: 'Incognito', color: '#5f6b7a', incognito: true, sessionPartition: INCOGNITO_PARTITION })
  activateSpace(s, { id: space.id })
  return space
}

// The live tab objects that are saved: not a link peek, a tab of the incognito space or a page no address leads back to.
function storedTabs(s) {
  const gone = new Set(s.spaces.filter((x) => x.incognito).map((x) => x.id))
  return s.tabs.filter((t) => !gone.has(t.spaceId) && !t.userPeek && lasting(t.url))
}

function persistable(s) {
  const gone = new Set(s.spaces.filter((x) => x.incognito).map((x) => x.id))
  const keep = (map) => Object.fromEntries(Object.entries(map).filter(([key]) => !gone.has(key.split('/')[0])))
  const { deskSize, deskTop, deskFramed, deskAvoid, desktops, userPeek, activeTabByDesktop, ordinaryActiveTabId, recentTabs, tabWalk, ...rest } = s
  // A tab is saved without its open-intent; an agent tab with its agent's name, and the user's hold on it if they took it over (a restart must not hand it back), only.
  const stored = (t) => {
    if (t.agent === undefined && !t.intent) return t
    const { intent, ...saved } = t
    return Object.fromEntries(Object.entries(saved).filter(([key]) => !AGENT_RUNTIME.includes(key) || (key === 'agentControl' && t.agentControl === 'user')))
  }
  const savedTabs = storedTabs(s)
  const savedActive = savedTabs.some((t) => t.id === s.activeTabId) ? s.activeTabId : (savedTabs.some((t) => t.id === s.ordinaryActiveTabId) ? s.ordinaryActiveTabId : null)
  return { ...rest, spaces: s.spaces.filter((x) => !x.incognito), tabs: savedTabs.map(stored), folders: s.folders.filter((f) => !gone.has(f.spaceId)), splitBySpace: keep(s.splitBySpace), activeSpaceId: normalSpace(s).id, activeTabId: savedActive, activeTabBySpace: keep(s.activeTabBySpace), collapsed: keep(s.collapsed) }
}

// In a desk window (s.deskSize set) a favorite or pinned tab becomes a window when activated and stays one until hidden.
function activateTab(s, p, now) {
  const tab = getTab(s, p.id)
  if (tab.userPeek) {
    if (!sameDesk(s, tab.spaceId, s.activeSpaceId)) throw bad('Peek must remain on the current desk')
    s.userPeek = tab.id
    return tab
  }
  if (s.userPeek && s.activeTabId !== tab.id) dismissPeek(s, {})
  for (let parent = findTab(s, tab.parentId); parent; parent = findTab(s, parent.parentId)) delete parent.trailCollapsed
  const split = s.splitBySpace[tab.spaceId]
  if (split?.ids.includes(tab.id)) split.activeId = tab.id
  if (!tab.desk && !isPlain(tab) && s.deskSize) tab.desk = { ...defaultDesk(s, tab), z: 0 }
  if (tab.desk) {
    delete tab.desk.hidden
    front(s, tab)
  }
  // macOS has no way to switch desktops, so a tab from another one comes here instead.
  if (s.desktops) tab.desktopId = s.desktops.current
  const previous = activeTab(s)
  if (previous) previous.lastActiveAt = now
  activateSpace(s, { id: tab.needsSpace ? normalSpace(s).id : tab.spaceId, show: false })
  setActiveTab(s, tab)
  tab.lastActiveAt = now
  look(s)
  return tab
}

// chat {id, agent, title, favicon} makes a conversation tab; only the agent core passes it.
// agent makes a tab the agent may drive: an ordinary tab of the space, never activated (on the desk it starts hidden).
// needsSpace makes a link from another app wait until the user picks its space (moveTab): nothing of it loads, and its spaceId only stands in, so it never selects that space.
// opened marks a window a page opened itself, whose address may also be about:blank or blob:; only the window core passes it.
function createTab(s, p, now, chat) {
  const url = chat ? `skiff://chat/${chat.id}` : p.opened ? p.url : navUrl(s, p.url)
  const agent = p.agent === undefined ? '' : agentName(p.agent)
  const spaceId = p.spaceId === undefined ? (agent ? normalSpace(s).id : s.activeSpaceId) : getSpace(s, p.spaceId).id
  const parent = agent ? null : s.tabs.find((t) => t.id === p.parentId)
  const space = getSpace(s, spaceId)
  if (agent && space.incognito) throw bad('Agent tabs cannot open in the incognito space')
  const profile = p.profileId === undefined ? s.profiles.find((x) => x.id === space.profileId) : getProfile(s, p.profileId)
  if (space.incognito && p.profileId !== undefined) throw bad('Incognito tabs cannot use persistent profiles')
  const partition = p.profileId !== undefined ? profile.partition : space.sessionPartition || profile?.partition || 'persist:main'
  const tab = { id: newId('t'), spaceId, sessionPartition: partition, ...(profile?.partition === partition && { profileId: profile.id }), url, title: chat ? chat.title : url, favicon: chat ? chat.favicon : '', favorite: false, status: chat || p.needsSpace ? 'active' : 'progress', ...(p.needsSpace && { needsSpace: true }), order: nextOrder(s.tabs), lastActiveAt: now, createdAt: now, ...here(s), ...(chat && { chat: { agent: chat.agent, ...(chat.machine && { machine: chat.machine }), sessionId: null } }), ...(isObject(p.intent) && { intent: p.intent }), ...(agent && { agent, agentState: 'working', agentControl: 'agent', agentAt: now }), ...(agent && p.thread !== undefined && { agentThread: threadOf(p.thread) }) }
  if (parent && parent.spaceId === spaceId && isPlain(parent)) tab.parentId = parent.id
  s.tabs.push(tab)
  if (s.deskSize) {
    tab.desk = { ...(agent ? defaultDesk(s, tab) : newDesk(s, tab)), z: 0, ...(agent && { hidden: true }) }
    if (agent || p.activate === false) behind(s, tab)
    else front(s, tab)
  }
  if (p.activate !== false && !agent) activateTab(s, { id: tab.id }, now)
  return tab
}

const userTab = (s, id) => {
  const tab = getTab(s, id)
  if (tab.userPeek) throw bad('Unpromoted peeks cannot be moved, filed in a folder or made favorites')
  return tab
}

function unloadTab(s, p) {
  const tab = getTab(s, p.id)
  if (tab.userPeek) throw bad('Unpromoted peeks cannot be unloaded')
  cleanupSplit(s, tab.id)
  if (tab.desk) tab.desk.hidden = true
  if (s.activeTabBySpace[tab.spaceId] === tab.id) delete s.activeTabBySpace[tab.spaceId]
  if (s.ordinaryActiveTabId === tab.id) delete s.ordinaryActiveTabId
  if (s.activeTabByDesktop) {
    for (const [d, id] of Object.entries(s.activeTabByDesktop)) if (id === tab.id) delete s.activeTabByDesktop[d]
  }
  if (s.activeTabId === tab.id) {
    const next = s.tabs.filter((t) => t !== tab && isPlain(t) && !t.agent && sameDesk(s, t.spaceId, tab.spaceId) && (!s.desktops || t.desktopId === tab.desktopId) && isShown(s, t)).sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0] || null
    setActiveTab(s, next)
    if (next) look(s)
  }
  return { unloaded: tab.id }
}

function closeTab(s, p, now) {
  const tab = getTab(s, p.id)
  if (tab.userPeek) return dismissPeek(s, { id: tab.id })
  if (isIncognito(s, tab.spaceId)) {
    dropTab(s, tab)
    return { closed: tab.id }
  }
  if (isPlain(tab)) return archiveTab(s, tab, now) ? { archived: tab.id } : { closed: tab.id }
  releaseAgent(tab)
  return unloadTab(s, p)
}

function renameTab(s, p, now) {
  const tab = getTab(s, p.id)
  const title = typeof p.title === 'string' ? p.title.trim().slice(0, 300) : ''
  if (title) { tab.customTitle = title; tab.title = title }
  else { delete tab.customTitle; tab.title = tab.url }
  tab.lastActiveAt = now
  return tab
}

function navigateTab(s, p, now) {
  const tab = getTab(s, p.id)
  const url = navUrl(s, p.url)
  delete tab.chat
  delete tab.intent
  return Object.assign(tab, { url, title: tab.customTitle || url, favicon: origin(url) === origin(tab.url) ? tab.favicon : '', lastActiveAt: now })
}

// A tab takes the session of the space it lands in, so a Dev tab moved to Work has Work's sign-ins.
function joinSession(s, tab, space) {
  const partition = space.sessionPartition || 'persist:main'
  if ((tab.sessionPartition || 'persist:main') === partition || !lasting(tab.url)) return false
  tab.sessionPartition = partition
  if (space.profileId) tab.profileId = space.profileId
  else delete tab.profileId
  return true
}

function moveTab(s, p, now) {
  const tab = getTab(s, p.id)
  if (!tab.userPeek) userTab(s, p.id)
  else if (p.spaceId === undefined) throw bad('A link peek moves only to a space, which makes it a tab there')
  if (p.index !== undefined && !(Number.isInteger(p.index) && p.index >= 0)) throw bad('index must be a non-negative integer')
  if (p.spaceId !== undefined && (getSpace(s, p.spaceId).id !== tab.spaceId || tab.needsSpace)) {
    if (isIncognito(s, p.spaceId) !== isIncognito(s, tab.spaceId)) throw bad('Tabs cannot move into or out of the incognito space')
    const destinationFolder = tab.folderId ? ensureFolder(s, p.spaceId, tab.folder) : null
    const opener = deskParentOf(tab)
    const opened = s.tabs.filter((t) => deskParentOf(t) === tab.id)
    const wasActive = s.activeTabId === tab.id
    const oldSpaceId = tab.spaceId
    cleanupSplit(s, tab.id)
    if (!wasActive) release(s, tab)
    else if (s.activeTabBySpace[oldSpaceId] === tab.id) delete s.activeTabBySpace[oldSpaceId]
    detach(s, tab)
    // The spaces share one desk, so the move leaves the trail but moves no window: the tab stays split from its opener, and the tabs opened from it stay split from it.
    if (opener) tab.deskParentId = opener
    for (const child of opened) child.deskParentId = tab.id
    tab.spaceId = p.spaceId
    if (wasActive) {
      s.activeSpaceId = p.spaceId
      s.activeTabBySpace[p.spaceId] = tab.id
    }
    if (destinationFolder) tab.folderId = destinationFolder.id
    joinSession(s, tab, getSpace(s, p.spaceId))
    if (tab.needsSpace) {
      delete tab.needsSpace
      if (isPlain(tab)) mark(tab, 'progress', now)
    }
  }
  s.tabs.splice(s.tabs.indexOf(tab), 1)
  const peers = s.tabs.filter((t) => t.spaceId === tab.spaceId && Boolean(t.favorite) === Boolean(tab.favorite) && (t.folderId || '') === (tab.folderId || '') && t.parentId === tab.parentId)
  const before = p.index === undefined ? undefined : peers[p.index]
  const at = before ? s.tabs.indexOf(before) : peers.length ? s.tabs.indexOf(peers.at(-1)) + 1 : s.tabs.length
  s.tabs.splice(at, 0, tab)
  orderAt(s.tabs, at)
  tab.lastActiveAt = now
  return tab.userPeek ? promotePeek(s, { id: tab.id }, now) : tab
}

function setFavorite(s, p, now) {
  const tab = userTab(s, p.id)
  if (typeof p.favorite !== 'boolean') throw bad('favorite must be true or false')
  if (p.favorite) {
    detach(s, tab)
    delete tab.folderId
    delete tab.folder
    unmark(tab)
  } else if (tab.favorite) mark(tab, 'active', now)
  return Object.assign(tab, { favorite: p.favorite, lastActiveAt: now })
}

function setFolder(s, p, now) {
  const tab = userTab(s, p.id)
  const label = p.folder !== undefined ? folder(p.folder) : ''
  const group = p.folderId ? getFolder(s, p.folderId) : (label ? ensureFolder(s, tab.spaceId, label) : null)
  if (group && group.spaceId !== tab.spaceId) throw bad('Folder must be in the tab space')
  const wasInFolder = Boolean(tab.folderId)
  if (group) {
    detach(s, tab)
    if (tab.favorite) setFavorite(s, { id: tab.id, favorite: false }, now)
    unmark(tab)
    tab.folderId = group.id
    tab.folder = folderPath(s, group)
  } else {
    delete tab.folderId
    delete tab.folder
    if (wasInFolder && !tab.favorite) mark(tab, 'active', now)
  }
  tab.lastActiveAt = now
  return tab
}

// Moves by hand; progress is only ever set by a page or chat starting to work, and folders need setFolder.
function setBucket(s, p, now) {
  const tab = userTab(s, p.id)
  if (!['favorites', 'unread', 'active', 'done'].includes(p.bucket)) throw bad('bucket must be one of favorites, unread, active, done')
  if (bucketOf(tab) === p.bucket) return tab
  if (p.bucket === 'favorites') return setFavorite(s, { id: tab.id, favorite: true }, now)
  if (tab.favorite) setFavorite(s, { id: tab.id, favorite: false }, now)
  if (tab.folderId) setFolder(s, { id: tab.id, folderId: null }, now)
  mark(tab, p.bucket, now)
  return tab
}

// Showing the active tab ends its wait: unread and done become active, and a finished agent's note is read. Returns whether it changed.
function look(s) {
  const tab = activeTab(s)
  if (!tab) return false
  const seen = tab.agentUnseen === true
  delete tab.agentUnseen
  if (tab.status !== 'unread' && tab.status !== 'done') return seen
  mark(tab, 'active')
  return true
}

const agentName = (value) => {
  const name = typeof value === 'string' ? value.trim().slice(0, 40) : ''
  if (!name) throw bad('agent must be a non-empty string')
  return name
}

// A tab an agent could drive at all: a web page of a normal space.
function agentTarget(s, id) {
  if (typeof id !== 'string') throw bad('A tab id is required')
  const tab = getTab(s, id)
  if (tab.chat || tab.userPeek || isIncognito(s, tab.spaceId)) throw bad('Agents can only use web tabs of a normal space')
  if (tab.needsSpace) throw bad('The user has not picked a space for this link yet')
  return tab
}

// The rule for every agent call, owner CLI included: an agent drives only the tab it opened or one handed to it, and never one the user has taken over.
// Returns the tab, now working; the caller's call counts as the agent's activity.
function agentCall(s, p, now, { finishing = false } = {}) {
  const agent = agentName(p.agent)
  const tab = agentTarget(s, p.tabId ?? p.id)
  if (tab.agent !== agent) throw err('forbidden', `Tab ${tab.id} is not ${agent}'s: open a tab with tabs.create {agent} or ask for this one with agent.requestTab`)
  if (finishing) return tab
  if (tab.agentControl === 'user') throw err('user_has_control', 'The user has taken over this tab. Stop using it and wait until they give it back.')
  tab.agentState = 'working'
  tab.agentAt = now
  delete tab.agentUnseen
  delete tab.agentSummary
  return tab
}

function handToAgent(s, p, now) {
  const agent = agentName(p.agent)
  const tab = agentTarget(s, p.id)
  // A tab the agent did not open is the user's: finishing releases it instead of archiving it. Saved with the tab.
  const thread = p.thread === undefined ? '' : threadOf(p.thread)
  if (!tab.agent) tab.agentHanded = true
  Object.assign(tab, { agent, agentState: 'idle', agentControl: 'agent', agentAt: now })
  for (const key of ['agentUnseen', 'agentSummary', 'agentRequest', 'agentThread', 'agentPanel']) delete tab[key]
  if (thread) tab.agentThread = thread
  return tab
}

// What finishing does to a tab: archive it, release a handed tab back to the user, or (with the setting off, or the user holding the tab) show it done.
function agentEnd(s, tab) {
  if (!tab?.agent || !s.settings.agentAutoArchive || tab.agentControl === 'user') return 'done'
  return tab.agentHanded ? 'release' : 'archive'
}

// The tab is an ordinary one again.
function releaseAgent(tab) {
  for (const key of ['agent', 'agentHanded', 'agentThread', 'agentPanel', ...AGENT_RUNTIME]) delete tab[key]
  return tab
}

// The agent asks for a tab it does not own; the answer is agentAnswer. Asking for its own tab changes nothing.
function agentRequest(s, p) {
  const agent = agentName(p.agent)
  const tab = agentTarget(s, p.tabId ?? p.id)
  if (tab.agent === agent) return { tab, granted: true }
  if (tab.agentRequest) throw bad(`${tab.agentRequest.agent} is already asking to use this tab`)
  tab.agentRequest = { agent, ...(p.thread !== undefined && { thread: threadOf(p.thread) }) }
  return { tab, granted: false }
}

function agentAnswer(s, p, now) {
  const tab = agentTarget(s, p.id)
  if (!tab.agentRequest) throw bad('No agent is asking to use this tab')
  if (typeof p.allow !== 'boolean') throw bad('allow must be true or false')
  const { agent, thread } = tab.agentRequest
  delete tab.agentRequest
  if (p.allow) handToAgent(s, { id: tab.id, agent, ...(thread && { thread }) }, now)
  return { tab, agent, ...(thread && { thread }), allowed: p.allow }
}

function agentControl(s, p, now, control) {
  const tab = agentTarget(s, p.id)
  if (!tab.agent) throw bad('No agent is using this tab')
  tab.agentControl = control
  // Handing the tab back leaves the agent's next call to start work again.
  if (control === 'agent') Object.assign(tab, { agentState: 'idle', agentAt: now })
  // The conversation folds away while the user has the page, and opens again when they give it back.
  if (tab.agentThread && control === 'user') tab.agentPanel = false
  else delete tab.agentPanel
  return tab
}
const takeOver = (s, p, now) => agentControl(s, p, now, 'user')
const giveBack = (s, p, now) => agentControl(s, p, now, 'agent')

// The conversation beside an agent tab, open (the default) or folded into its rail (agentPanel false). Only a tab whose agent named its conversation has one.
const panelOpen = (tab) => Boolean(tab?.agentThread) && tab.agentPanel !== false
function setAgentPanel(s, p) {
  const tab = getTab(s, p.id)
  if (!tab.agentThread) throw bad(`Tab ${tab.id} has no agent conversation`)
  if (typeof p.open !== 'boolean') throw bad('open must be true or false')
  if (p.open) delete tab.agentPanel
  else tab.agentPanel = false
  return tab
}

// An agent tab's frame is thicker than a plain one and its page that much smaller: an edge of AGENT_EDGE all round, and on one side (settings.agentSide, left by default) the rail, or the conversation when it is open.
// width is the window's page width without them. shells/layer/common.js has the same numbers.
const AGENT_EDGE = 10
const AGENT_RAIL = 44
const agentPanelWidth = (width) => Math.round(Math.min(360, Math.max(240, width * 0.38)))
// side: settings.agentSide, the frame's side the rail and conversation are on; left unless it says right.
function agentInsets(tab, width, side) {
  if (!tab?.agent) return null
  const panel = panelOpen(tab) ? agentPanelWidth(width) : AGENT_RAIL
  return { top: AGENT_EDGE, bottom: AGENT_EDGE, left: side === 'right' ? AGENT_EDGE : panel, right: side === 'right' ? panel : AGENT_EDGE }
}

// The agent is done with a tab. watching: the user is looking at it, so there is nothing unseen. keep: it shows as done for now, whatever the setting says.
function agentFinish(s, p, now, watching = false, keep = false) {
  const tab = agentCall(s, p, now, { finishing: true })
  const summary = p.summary === undefined ? '' : typeof p.summary === 'string' ? p.summary.trim().slice(0, 200) : null
  if (summary === null) throw bad('summary must be a string')
  const end = keep ? 'done' : agentEnd(s, tab)
  if (end === 'release') return releaseAgent(tab)
  if (end === 'archive') return tab
  Object.assign(tab, { agentState: 'done', agentAt: now })
  if (summary) tab.agentSummary = summary
  else delete tab.agentSummary
  if (watching) delete tab.agentUnseen
  else {
    tab.agentUnseen = true
    // Its done state carries no mark of its own, so the ordinary unread dot says it is waiting.
    if (tab.status === 'active') mark(tab, 'unread', now)
  }
  return tab
}

// A working tab with no agent call for AGENT_IDLE_MS is idle. Returns the ids that changed.
function agentSweep(s, now, idleMs = AGENT_IDLE_MS) {
  const idle = s.tabs.filter((t) => t.agentState === 'working' && now - t.agentAt > idleMs)
  for (const tab of idle) tab.agentState = 'idle'
  return idle.map((t) => t.id)
}

// A web page finished loading: seen if the user is watching it, else unread. Only a tab still in progress moves.
function settle(s, id, watching) {
  const tab = findTab(s, id)
  if (tab?.status !== 'progress' || tab.chat) return false
  mark(tab, watching ? 'active' : 'unread')
  return true
}

// A chat is working (busy) or has stopped, or is waiting for a permission answer (not busy): progress while busy, then seen or unread.
function chatState(s, tabId, busy, watching) {
  const tab = s.tabs.find((t) => t.id === tabId)
  if (!tab?.chat || !isPlain(tab)) return false
  if (busy) {
    if (tab.status === 'progress') return false
    mark(tab, 'progress')
  } else if (tab.status === 'progress') mark(tab, watching ? 'active' : 'unread')
  else return false
  return true
}

function setCollapsed(s, p) {
  const spaceId = p.spaceId === undefined ? s.activeSpaceId : getSpace(s, p.spaceId).id
  if (typeof p.collapsed !== 'boolean') throw bad('collapsed must be true or false')
  const group = p.folderId ? getFolder(s, p.folderId) : ensureFolder(s, spaceId, folder(p.folder))
  if (!group) throw bad('folder must be a non-empty string')
  group.collapsed = p.collapsed
  refreshFolderLabels(s)
  return null
}

// ponytail: folder tabs are skipped because the state does not know which are loaded
const cycleList = (s) => deskVisibleTabs(s).filter((t) => !t.folderId && onDesktop(s, t))

function cycleTab(s, p, now) {
  const d = delta(p.delta)
  const list = cycleList(s)
  const n = list.length
  if (!n) return null
  const i = list.indexOf(activeTab(s))
  const next = i < 0 ? (d < 0 ? n - 1 : 0) : (((i + d) % n) + n) % n
  return activateTab(s, { id: list[next].id }, now)
}

// A press this soon after the last one goes on to the tab before that, as holding Alt+Tab does; a later one goes back to where the first press started.
const WALK_MS = 700
function walkTabs(s, now) {
  const walk = s.tabWalk && now - s.tabWalk.at < WALK_MS ? s.tabWalk : { ids: [s.activeTabId, ...(s.recentTabs || [])], index: 0 }
  // Not a closed or hidden tab, and none of another macOS desktop, which would be pulled over to this one.
  const open = (id) => {
    const tab = findTab(s, id)
    return tab && id !== s.activeTabId && !tab.userPeek && sameDesk(s, tab.spaceId, s.activeSpaceId) && onDesktop(s, tab) && isShown(s, tab)
  }
  const next = walk.ids.findIndex((id, i) => i > walk.index && open(id))
  return { ids: walk.ids, index: next < 0 ? walk.ids.findIndex(open) : next }
}

// The tab the next previousTab call shows, or null.
function previousTabId(s, now) {
  const { ids, index } = walkTabs(s, now)
  return ids[index] ?? null
}

function previousTab(s, p, now) {
  const { ids, index } = walkTabs(s, now)
  if (index < 0) return null
  const tab = activateTab(s, { id: ids[index] }, now)
  // The tabs walked past keep their places.
  s.recentTabs = ids.filter((id) => id && id !== tab.id)
  s.tabWalk = { ids, index, at: now }
  return tab
}

function selectTab(s, p, now) {
  if (!Number.isInteger(p.index)) throw bad('index must be an integer')
  const list = cycleList(s)
  const tab = list[p.index < 0 ? list.length + p.index : p.index]
  return tab ? activateTab(s, { id: tab.id }, now) : null
}

function deskRect(p) {
  const rect = isObject(p) ? { x: p.x, y: p.y, width: p.width, height: p.height } : {}
  return Object.values(rect).every(Number.isFinite) && rect.width >= 240 && rect.height >= 160 ? rect : null
}

// In Full a split group (its root and every shown window under it) rises together, keeping its own order with the raised window on top.
function splitGroup(s, tab) {
  const shown = shownTabs(s, tab.spaceId).filter((t) => t.desk)
  const rootOf = (t) => {
    for (let parent = shown.find((p) => p.id === deskParentOf(t)); parent; parent = shown.find((p) => p.id === deskParentOf(t))) t = parent
    return t
  }
  const root = rootOf(tab)
  return shown.filter((t) => rootOf(t) === root)
}

function front(s, tab) {
  const rest = s.settings.tabLayout !== 'free' ? splitGroup(s, tab).filter((t) => t !== tab).sort(byZ) : []
  let z = Math.max(0, ...deskTabs(s, tab.spaceId).filter((t) => t !== tab && !rest.includes(t)).map((t) => t.desk.z))
  for (const t of [...rest, tab]) t.desk.z = ++z
}

// A window opened in the background goes directly beneath the active one, never above it.
function behind(s, tab) {
  const order = deskTabs(s, tab.spaceId).filter((t) => t !== tab)
  const active = order.findIndex((t) => s.activeTabId === t.id)
  order.splice(active < 0 ? order.length : active, 0, tab)
  order.forEach((t, i) => { t.desk.z = i + 1 })
}

function placeDesk(s, p) {
  const tab = getTab(s, p.id)
  const rect = deskRect(p)
  if (!rect) throw bad('x, y, width and height must be numbers, width at least 240 and height at least 160')
  // An arranged window keeps its own rect, so a drag or tile in a non-Free layout snaps back and Free finds it where it was.
  const arranged = s.settings.tabLayout !== 'free' && tab.desk
  const { x, y, width, height } = arranged || rect
  tab.desk = { x, y, width, height, z: 0 }
  front(s, tab)
  const host = hostOf(tab.url)
  if (!arranged && host && !tab.agent && !isIncognito(s, tab.spaceId)) {
    delete s.deskHosts[host]
    s.deskHosts[host] = rect
    for (const old of Object.keys(s.deskHosts).slice(0, -HOSTS)) delete s.deskHosts[old]
  }
  return tab
}

function deskOf(s) {
  if (!s.deskSize) throw err('not_found', 'No desk window is open')
  return { ...s.deskSize, top: s.deskTop || 0 }
}

// Window rects in an 8px margin with 8px gaps, each leaving its frame's top inset free above it.
function deskLayouts(s) {
  const { width: W, height: H, top: T } = deskOf(s)
  const m = MARGIN
  const box = ([l, r], [t, b]) => ({ x: Math.round(l), y: Math.round(t), width: Math.max(240, Math.round(r) - Math.round(l)), height: Math.max(160, Math.round(b) - Math.round(t)) })
  const col = (n, i, span = 1) => {
    const w = (W - (n + 1) * m) / n
    return [m + i * (w + m), m + (i + span) * (w + m) - m]
  }
  const half = (H - 3 * m - 2 * T) / 2
  const full = [m + T, H - m]
  const upper = [m + T, m + T + half]
  const lower = [H - m - half, H - m]
  const w = W * 0.6
  const h = H * 0.75
  return {
    fill: box(col(1, 0), full),
    center: box([(W - w) / 2, (W + w) / 2], [T + (H - T - h) / 2, T + (H - T + h) / 2]),
    left: box(col(2, 0), full),
    right: box(col(2, 1), full),
    top: box(col(1, 0), upper),
    bottom: box(col(1, 0), lower),
    'left-third': box(col(3, 0), full),
    'center-third': box(col(3, 1), full),
    'right-third': box(col(3, 2), full),
    'left-two-thirds': box(col(3, 0, 2), full),
    'right-two-thirds': box(col(3, 1, 2), full),
    'top-left': box(col(2, 0), upper),
    'top-right': box(col(2, 1), upper),
    'bottom-left': box(col(2, 0), lower),
    'bottom-right': box(col(2, 1), lower)
  }
}

function tileDesk(s, p) {
  const layouts = deskLayouts(s)
  if (typeof p.layout !== 'string' || !Object.hasOwn(layouts, p.layout)) throw bad(`layout must be one of ${Object.keys(layouts).join(', ')}`)
  return placeDesk(s, { id: p.id, ...layouts[p.layout] })
}

// Arranged windows sit 1px apart: their frames paint that pixel as a solid seam (html.tiled in shell.css).
const SEAM = 1

// Rect of every shown window of the active space by tab id, as the desk draws it in this layout mode; free is each window's own rect.
// Full, Nest and Dolls: a window with no shown parent and no window opened from it takes the whole desk inside its EDGE strip, like a browser tab. Nest and Dolls are nestedLayout below.
// Full: a window with no shown parent takes the whole desk inside its EDGE strip. Its first child halves its cell along the longer side and the parent keeps the first half for good;
// each later child halves the cell of the child before it, so the windows opened from one page share the other half.
// A window's frame inset is taken from the top of its cell. `tiled` marks a window that shares the area, so its frame goes under every page.
function arrange(s, mode) {
  const shown = new Set(shownTabs(s))
  const tabs = s.tabs.filter((t) => shown.has(t) && t.desk)
  const rects = Object.fromEntries(tabs.map((t) => [t.id, { x: t.desk.x, y: t.desk.y, width: t.desk.width, height: t.desk.height }]))
  if (!['full', 'nest', 'dolls'].includes(mode) || !s.deskSize || !tabs.length) return rects
  const { width: W, height: H, top: T } = deskOf(s)
  const area = { x: EDGE, y: EDGE, w: Math.round(W - 2 * EDGE), h: Math.round(H - 2 * EDGE) }
  if (mode !== 'full') return nestedLayout(s, mode, tabs, rects, area, T)
  const fits = (c) => c.w >= 240 && c.h - T >= 160
  const halve = (cell) => {
    const across = cell.w >= cell.h
    const half = Math.floor(((across ? cell.w : cell.h) - SEAM) / 2)
    const halves = across
      ? [{ ...cell, w: half }, { ...cell, x: cell.x + half + SEAM, w: cell.w - half - SEAM }]
      : [{ ...cell, h: half }, { ...cell, y: cell.y + half + SEAM, h: cell.h - half - SEAM }]
    return halves.every(fits) ? halves : null
  }
  const place = (tab, cell) => {
    const children = tabs.filter((t) => deskParentOf(t) === tab.id)
    const cells = []
    for (const child of children) {
      const last = cells.at(-1) || cell
      const halves = halve(last)
      // ponytail: a cell too small to halve is shared like browser tabs; a smaller minimum or a third axis would pack more windows
      if (!halves) cells.push(last)
      else {
        if (cells.length) cells[cells.length - 1] = halves[0]
        else cell = halves[0]
        cells.push(halves[1])
      }
    }
    children.forEach((child, i) => place(child, cells[i]))
    rects[tab.id] = { x: cell.x, y: cell.y + T, width: cell.w, height: cell.h - T, ...((cell.w !== area.w || cell.h !== area.h) && { tiled: true }) }
  }
  const ids = new Set(tabs.map((t) => t.id))
  for (const tab of tabs.filter((t) => !ids.has(deskParentOf(t)))) place(tab, area)
  return rects
}

// Nest and Dolls: the windows opened from a page live inside its window. A window that holds others is drawn with a rim round it, a shade deeper for each level, so who opened what is the shape itself.
const PAD = 6
// The smallest window a Nest shares its place down to; past that the newest windows lie hidden under the ones shown.
const NEST_W = 150
const NEST_H = 104
// Dolls: how far each child is set into its parent, as shares of the desk spread over the levels (nearer parents get more); from FAR levels up a parent is only its rim.
const DOLL_X = 0.3
const DOLL_Y = 0.24
const FAR = 4
// The other windows opened from the same page stand behind the one shown, each this much of its top edge in view, at most PEEKS of them.
const PEEK = 7
const PEEKS = 3

// Lengths summing to len, in proportion to weights, none under min.
function allot(len, weights, min) {
  const out = weights.map(() => 0)
  let free = weights.map((_, i) => i)
  let rest = len
  while (free.length) {
    const sum = free.reduce((n, i) => n + weights[i], 0)
    const low = free.filter((i) => (rest * weights[i]) / sum < min)
    if (!low.length) { for (const i of free) out[i] = (rest * weights[i]) / sum; break }
    for (const i of low) { out[i] = min; rest -= min }
    free = free.filter((i) => !low.includes(i))
  }
  const whole = out.map(Math.floor)
  whole[whole.length - 1] += len - whole.reduce((a, b) => a + b, 0)
  return whole
}

// Fills rects for both nested modes. Each window of a group (a page and every window under it) gets: group (its page's id) and rank, its order back to front within the group;
// depth; nested; rim, the rect its frame fills when a rim is drawn round it; covered, for a window that lies hidden under the one in front of it.
// Nest: a window takes the start of its place along the longer side and the windows opened from it share the rest, each inside a rim of its own; the first rim touches its parent's page and sibling rims overlap by PAD, so the band between two pages is one PAD, as wide as the rim round them. side is the edge of a rim on which its parent's page lies; tiled, so frames go under every page.
// Dolls: only the trail from the page to the window last used in the group is open, each child set into its parent from the top and left; that window holds the child it last showed in its corner.
function nestedLayout(s, mode, tabs, rects, area, T) {
  const ids = new Set(tabs.map((t) => t.id))
  const kidsOf = (id) => tabs.filter((t) => deskParentOf(t) === id)
  const under = (t) => kidsOf(t.id).flatMap((k) => [k, ...under(k)])
  const shrink = (b, by) => ({ x: b.x + by, y: b.y + by, w: b.w - 2 * by, h: b.h - 2 * by })
  const pageOf = (c) => ({ x: c.x, y: c.y + T, w: c.w, h: c.h - T })
  const rectOf = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.w), height: Math.round(r.h) })
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
  const activeId = s.activeTabId
  let rank = 0
  for (const root of tabs.filter((t) => !ids.has(deskParentOf(t)))) {
    const members = [root, ...under(root)]
    if (members.length === 1) {
      rects[root.id] = rectOf(pageOf(area))
      continue
    }
    const focus = members.find((t) => t.id === activeId) || members.reduce((a, b) => (b.lastActiveAt >= a.lastActiveAt ? b : a))
    const path = []
    for (let t = focus; t; t = t === root ? null : tabs.find((p) => p.id === deskParentOf(t))) path.unshift(t)
    // Drawn back to front: hidden windows first, then the open ones in the order put.
    const hidden = []
    const open = []
    const put = (t, page, extra) => open.push([t, { ...rectOf(page), depth: 0, ...extra }])
    const hide = (list, extra) => { for (const t of list) hidden.push([t, extra]) }
    if (mode === 'nest') {
      const onPath = new Set(path)
      const weight = (t) => 1 + under(t).length
      const nest = (t, box, depth, side) => {
        const inner = depth ? shrink(box, PAD) : box
        const kids = kidsOf(t.id)
        let page = inner
        let room = null
        let across = false
        if (kids.length) {
          across = inner.w >= inner.h * 1.15
          const L = across ? inner.w : inner.h
          const minPage = across ? 120 : 90 + T
          const minRoom = across ? NEST_W : NEST_H + T
          if ((across ? inner.h >= NEST_H + T : inner.w >= NEST_W) && L - minPage >= minRoom) {
            const share = clamp(1 / (1 + kids.reduce((n, k) => n + weight(k), 0)), 0.22, 0.6)
            const len = clamp(Math.round(L * share), minPage, L - minRoom)
            page = across ? { ...inner, w: len } : { ...inner, h: len }
            room = across ? { x: inner.x + len, y: inner.y, w: inner.w - len, h: inner.h } : { x: inner.x, y: inner.y + len, w: inner.w, h: inner.h - len }
          }
        }
        put(t, pageOf(page), { depth, ...(depth && { rim: rectOf(box), side }) })
        if (!room) return hide(under(t))
        const down = room.h > room.w
        const len = down ? room.h : room.w
        const min = down ? NEST_H + T : NEST_W
        let n = kids.length
        while (n > 1 && n * min - (n - 1) * PAD > len) n--
        let keep = kids.slice(0, n)
        // The window on the way to the one in use is never the one left out.
        const onWay = kids.find((k) => onPath.has(k))
        if (onWay && !keep.includes(onWay)) keep = [...keep.slice(0, n - 1), onWay]
        for (const k of kids) if (!keep.includes(k)) hide([k, ...under(k)])
        const lens = allot(len + (keep.length - 1) * PAD, keep.map(weight), min)
        const from = across ? 'left' : 'top'
        let at = down ? room.y : room.x
        keep.forEach((k, i) => {
          nest(k, down ? { x: room.x, y: at, w: room.w, h: lens[i] } : { x: at, y: room.y, w: lens[i], h: room.h }, depth + 1, from)
          at += lens[i] - PAD
        })
      }
      nest(root, area, 0)
    } else {
      const k = path.length - 1
      const share = (j) => 0.62 ** (j - 1)
      let sum = 0
      for (let j = 1; j <= Math.min(k, FAR - 1); j++) sum += share(j)
      // Newest nearest; each one further back sits higher and narrower, so its top edge shows above the one in front.
      const peek = (others, box, room, depth) => {
        const n = Math.min(PEEKS, others.length, Math.floor(room / PEEK))
        for (const o of others.slice(n)) hide([o, ...under(o)])
        for (let j = n; j >= 1; j--) {
          const o = others[j - 1]
          const rim = { x: box.x + 12 * j, y: box.y - PEEK * j, w: box.w - 24 * j, h: box.h }
          put(o, pageOf(shrink(rim, PAD)), { depth, rim: rectOf(rim) })
          hide(under(o))
        }
      }
      let box = area
      path.forEach((t, i) => {
        const inner = i ? shrink(box, PAD) : box
        const page = pageOf(inner)
        if (k - i >= FAR) hide([t], { depth: i, ...(i && { rim: rectOf(box) }) })
        else put(t, page, { depth: i, ...(i && { rim: rectOf(box) }) })
        if (i < k) {
          const j = k - i
          // A far parent is only its rim, so it costs no more than that.
          const left = j >= FAR ? 0 : clamp(Math.round((area.w * DOLL_X * share(j)) / sum), 14, 170)
          const top = j >= FAR ? 0 : clamp(Math.round((area.h * DOLL_Y * share(j)) / sum), 0, 120)
          const next = { x: page.x + left, y: page.y + top, w: page.w - left, h: page.h - top }
          peek(kidsOf(t.id).filter((c) => c !== path[i + 1]).reverse(), next, top, i + 1)
          box = next
          return
        }
        const kids = kidsOf(t.id)
        if (!kids.length) return
        if (page.w < 330 || page.h < 260 + T) return hide(under(t))
        // The child whose branch was used last.
        const used = (c) => Math.max(...[c, ...under(c)].map((x) => x.lastActiveAt))
        const shownKid = kids.reduce((a, b) => (used(b) >= used(a) ? b : a))
        const w = clamp(Math.round(page.w * 0.38), 240, page.w - 80)
        const h = clamp(Math.round(page.h * 0.42), 160 + T, page.h - 70)
        const tuck = { x: page.x + page.w - w - 16, y: page.y + page.h - h - 16, w, h }
        peek(kids.filter((c) => c !== shownKid).reverse(), tuck, 40, i + 1)
        put(shownKid, pageOf(shrink(tuck, PAD)), { depth: i + 1, rim: rectOf(tuck), tucked: true })
        hide(under(shownKid))
      })
    }
    // A hidden window lies under the one that hides it: its nearest open ancestor in Nest, the window in use in Dolls, which nothing covers.
    const placed = new Map(open.map(([t, r]) => [t.id, r]))
    const coverOf = (t) => {
      if (mode === 'dolls') return placed.get(focus.id)
      for (let p = t; p; p = tabs.find((x) => x.id === deskParentOf(p))) if (placed.has(p.id)) return placed.get(p.id)
      return placed.get(root.id)
    }
    const tiled = mode === 'nest' ? { tiled: true } : {}
    for (const [t, extra] of hidden) {
      const { x, y, width, height } = coverOf(t)
      rects[t.id] = { x, y, width, height, depth: 0, ...extra, covered: true, nested: true, group: root.id, rank: rank++, ...tiled }
    }
    for (const [t, r] of open) rects[t.id] = { ...r, nested: true, group: root.id, rank: rank++, ...tiled }
  }
  return rects
}

// The desk page rectangle inside the EDGE strip and below the ear strip for full/nest/dolls layouts.
function arrangedArea(s) {
  if (!s.deskSize) return null
  const { width: W, height: H, top: T } = deskOf(s)
  return { x: EDGE, y: EDGE + T, width: Math.round(W - 2 * EDGE), height: Math.round(H - 2 * EDGE) - T }
}

const rectCovers = (a, b) => Boolean(a && b && a.x <= b.x && a.y <= b.y && a.x + a.width >= b.x + b.width && a.y + a.height >= b.y + b.height)

// Marks completely occluded desk views (pages, and frames when ears are hidden or fully covered) so the window never stacks hidden WebContentsViews underneath the active tab.
function cullPlaced(placed, { hideEars = false, fullArea = null, fullFrameArea = null, splitArea = null } = {}) {
  const out = placed.map((p) => ({ ...p, hidePage: false, hideFrame: false }))
  const covers = []
  const coveredGroups = new Set()
  const frameCovered = (p) => Boolean(p.frame && covers.some((c) => (!c.group || c.group !== p.group) && (rectCovers(c.opaque, p.frame) || (hideEars && c.frame && rectCovers(c.frame, p.frame)))))
  for (let i = out.length - 1; i >= 0; i--) {
    const p = out[i]
    const pageRect = p.opaque || p.bounds
    if (p.covered) {
      p.hidePage = true
      p.hideFrame = !p.rim || frameCovered(p)
      continue
    }
    const pageCover = covers.find((c) => (!c.group || c.group !== p.group) && rectCovers(c.opaque, pageRect))
    if (pageCover) {
      p.hidePage = true
      p.hideFrame = frameCovered(p)
      continue
    }
    if (p.preview) continue
    covers.push({ opaque: pageRect, frame: p.frame || null, group: null })
    if (p.group === '__split__' && splitArea && !coveredGroups.has('__split__')) {
      coveredGroups.add('__split__')
      covers.push({ opaque: splitArea, frame: null, group: '__split__' })
    } else if (p.group && fullArea && !coveredGroups.has(p.group)) {
      coveredGroups.add(p.group)
      covers.push({ opaque: fullArea, frame: fullFrameArea || null, group: p.group })
    }
  }
  return out
}

// The largest rectangle of the desk that no rect overlaps: its sides lie on desk edges or rect edges, so trying every pair of those suffices.
function largestGap(W, H, rects) {
  const xs = [...new Set([0, W, ...rects.flatMap((r) => [r.x, r.x + r.width])])].filter((x) => x >= 0 && x <= W).sort((a, b) => a - b)
  let best = null
  for (const [i, l] of xs.entries()) {
    for (const r of xs.slice(i + 1)) {
      const cuts = rects.filter((o) => o.x < r && o.x + o.width > l).map((o) => [o.y, o.y + o.height]).sort((a, b) => a[0] - b[0])
      let y = 0
      for (const [top, bottom] of [...cuts, [H, H]]) {
        const height = Math.min(top, H) - y
        if (height > 0 && (r - l) * height > (best ? best.width * best.height : 0)) best = { x: l, y, width: r - l, height }
        y = Math.max(y, bottom)
      }
    }
  }
  return best
}

// A new window goes where its host's windows were last put (28px down and right of one showing there), else into the largest free part of the desk, else to the cascade.
// s.deskAvoid, the open Buoy card, is never covered when any part of the desk beside it can hold a window.
function newDesk(s, tab) {
  const rect = placeNew(s, tab)
  const avoid = s.deskAvoid
  if (!avoid || !meets({ ...rect, y: rect.y - (s.deskTop || 0), height: rect.height + (s.deskTop || 0) }, avoid)) return rect
  const { width: W, height: H, top: T } = deskOf(s)
  const others = shownTabs(s, tab.spaceId).filter((t) => t !== tab).map((t) => t.desk || defaultDesk(s, t))
  const framed = (r) => ({ x: r.x, y: r.y - T, width: r.width, height: r.height + T })
  for (const rects of [[...others.map(framed), avoid], [avoid]]) {
    const gap = largestGap(W, H, rects)
    if (gap && gap.width - 2 * MARGIN >= 240 && gap.height - 2 * MARGIN - T >= 160) {
      const width = Math.min(rect.width, gap.width - 2 * MARGIN)
      const height = Math.min(rect.height, gap.height - 2 * MARGIN - T)
      return { x: Math.round(gap.x + (gap.width - width) / 2), y: Math.round(gap.y + T + (gap.height - T - height) / 2), width, height }
    }
  }
  return rect
}
const meets = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

function placeNew(s, tab) {
  const { width: W, height: H, top: T } = deskOf(s)
  const others = shownTabs(s, tab.spaceId).filter((t) => t !== tab).map((t) => t.desk || defaultDesk(s, t))
  const last = s.deskHosts[hostOf(tab.url)]
  if (last) {
    const width = Math.min(last.width, Math.max(240, W))
    const height = Math.min(last.height, Math.max(160, H))
    let rect = { x: Math.max(0, Math.min(last.x, W - width)), y: Math.max(0, Math.min(last.y, H - height)), width, height }
    const taken = (r) => others.some((o) => o.x === r.x && o.y === r.y && o.width === r.width && o.height === r.height)
    // Each step down and right gives up what would leave the desk, down to the smallest window.
    for (let i = 0; taken(rect) && i < 50; i++) {
      const x = rect.x + OFFSET
      const y = rect.y + OFFSET
      rect = { x, y, width: Math.max(240, Math.min(rect.width, W - x)), height: Math.max(160, Math.min(rect.height, H - y)) }
    }
    return rect
  }
  const gap = largestGap(W, H, others.map((o) => ({ x: o.x, y: o.y - T, width: o.width, height: o.height + T })))
  if (gap && gap.width - 2 * MARGIN >= 520 && gap.height - 2 * MARGIN >= 360) return { x: gap.x + MARGIN, y: gap.y + MARGIN + T, width: gap.width - 2 * MARGIN, height: gap.height - 2 * MARGIN - T }
  return defaultDesk(s, tab)
}

function hideDesk(s, p) {
  const tab = getTab(s, p.id)
  if (tab.userPeek) { dismissPeek(s, { id: tab.id }); return tab }
  cleanupSplit(s, tab.id)
  tab.desk = { ...(tab.desk || { ...defaultDesk(s, tab), z: 0 }), hidden: true }
  if (s.activeTabBySpace[tab.spaceId] === tab.id) delete s.activeTabBySpace[tab.spaceId]
  if (s.ordinaryActiveTabId === tab.id) delete s.ordinaryActiveTabId
  if (s.activeTabByDesktop) {
    for (const [d, id] of Object.entries(s.activeTabByDesktop)) if (id === tab.id) delete s.activeTabByDesktop[d]
  }
  if (s.activeTabId === tab.id) {
    const next = shownTabs(s, tab.spaceId).filter((t) => t !== tab && !t.agent).at(-1) || null
    setActiveTab(s, next)
    if (next) look(s)
  }
  return tab
}

function showDesk(s, p, now) {
  if (typeof p.id !== 'string') throw bad('id must be a tab id')
  return activateTab(s, p, now)
}

// tabs.thumbnails: the tabs to capture in the order asked, null for an incognito tab while another space shows, and the image width.
function thumbnailTabs(s, p) {
  if (!Array.isArray(p.ids) || p.ids.length > 24 || !p.ids.every((id) => typeof id === 'string')) throw bad('ids must be a list of at most 24 tab ids')
  const width = p.width ?? 480
  if (!Number.isFinite(width) || width < 16 || width > 3840) throw bad('width must be a number from 16 to 3840')
  const tabs = p.ids.map((id) => {
    const tab = findTab(s, id)
    if (!tab) throw bad(`No tab ${id}`)
    return isIncognito(s, tab.spaceId) && tab.spaceId !== s.activeSpaceId ? null : tab
  })
  return { tabs, width: Math.round(width) }
}

// Centred, then 28px down and right per place in the space's tab order, wrapping before it leaves the desk.
function defaultDesk(s, tab) {
  const { width, height } = s.deskSize || s.window
  const w = Math.max(240, Math.round(width * 0.62))
  const h = Math.max(160, Math.round(height * 0.74))
  const steps = Math.max(1, Math.floor(Math.min(width - w, height - h) / 2 / 28) + 1)
  const n = Math.max(0, visibleTabs(s, tab.spaceId).indexOf(tab)) % steps
  return { x: Math.round((width - w) / 2) + 28 * n, y: Math.round((height - h) / 2) + 28 * n, width: w, height: h }
}

// Adopt the desktop list {current, list} (null where there is none): a tab on a desktop that no longer exists joins the current one, and moving to another desktop restores whatever tab was active there across all ordinary spaces (never trapped by the previous desktop's space).
function setDesktops(s, info, now) {
  if (!info?.list?.length) {
    delete s.desktops
    delete s.activeTabByDesktop
    return
  }
  const prevDesktop = s.desktops?.current
  const moved = Boolean(s.desktops && prevDesktop !== info.current)
  const prev = activeTab(s)
  if (moved && prev && prevDesktop !== undefined) {
    prev.lastActiveAt = now
    if (!isIncognito(s, prev.spaceId) && prev.desktopId === prevDesktop) {
      s.activeTabByDesktop ||= {}
      s.activeTabByDesktop[prevDesktop] = prev.id
    }
  }
  s.desktops = { current: info.current, list: info.list.map(({ id, number }) => ({ id, number })) }
  const liveDesktops = new Set(s.desktops.list.map((d) => d.id))
  for (const tab of s.tabs) if (!liveDesktops.has(tab.desktopId)) tab.desktopId = info.current
  if (s.activeTabByDesktop) {
    for (const [d, id] of Object.entries(s.activeTabByDesktop)) {
      if (!liveDesktops.has(Number(d)) || !findTab(s, id)) delete s.activeTabByDesktop[d]
    }
  }
  if (prev && sameDesk(s, prev.spaceId, s.activeSpaceId) && onDesktop(s, prev) && isShown(s, prev)) return
  if (!moved && !prev) return
  if (prev) prev.lastActiveAt = now
  const remembered = !isIncognito(s, s.activeSpaceId) && s.activeTabByDesktop?.[info.current]
  const candidate = remembered && findTab(s, remembered)
  const next = (candidate && sameDesk(s, candidate.spaceId, s.activeSpaceId) && !candidate.userPeek && onDesktop(s, candidate) && isShown(s, candidate) ? candidate : null)
    || pickFrontShown(s, s.activeSpaceId)
  setActiveTab(s, next)
}

function restore(s, p, now) {
  const i = p.id === undefined ? 0 : s.archive.findIndex((a) => a.id === p.id)
  const entry = s.archive[i]
  if (!entry) throw err('not_found', p.id === undefined ? 'The archive is empty' : `No archived tab ${p.id}`)
  s.archive.splice(i, 1)
  const spaceId = findSpace(s, entry.spaceId) ? entry.spaceId : normalSpace(s).id
  const tab = { id: entry.id, spaceId, sessionPartition: entry.sessionPartition || 'persist:main', ...(entry.profileId && { profileId: entry.profileId }), arcSourceId: entry.arcSourceId, arcSourceKind: entry.arcSourceKind, url: entry.url, title: entry.title, favicon: entry.favicon, favorite: false, status: entry.chat || entry.needsSpace ? 'active' : 'progress', ...(entry.needsSpace && { needsSpace: true }), order: nextOrder(s.tabs), lastActiveAt: now, createdAt: now, ...here(s), ...(entry.chat && { chat: entry.chat }) }
  s.tabs.push(tab)
  if (s.deskSize) tab.desk = { ...newDesk(s, tab), z: 0 }
  return activateTab(s, { id: tab.id }, now)
}

function removeArchived(s, p) {
  const i = s.archive.findIndex((a) => a.id === p.id)
  if (i < 0) throw err('not_found', `No archived tab ${p.id}`)
  s.archive.splice(i, 1)
  return null
}

function clearArchive(s) {
  s.archive = []
  return null
}

// Each day at autoArchiveHour o'clock, local time, the ordinary tabs go to the archive: every active, unread or done tab not shown
// (or driven by its agent) since the latest such hour, so a Skiff that was closed or asleep then catches up at the next sweep.
// Progress tabs, favorites, pinned tabs, the tabs on show and pages the archive could not bring back stay. A negative hour turns it off.
// loading lists the ids of pages still loading; a progress page that is not one of them (never loaded) is unread.
function sweep(s, p, now) {
  const hour = s.settings.autoArchiveHour
  const since = new Date(now)
  since.setHours(hour, 0, 0, 0)
  if (since > now) since.setDate(since.getDate() - 1)
  const loading = new Set(p.loading)
  const settled = s.tabs.filter((t) => t.status === 'progress' && !t.chat && !loading.has(t.id))
  for (const tab of settled) mark(tab, 'unread')
  const activeOnOtherDesktop = new Set(Object.values(s.activeTabByDesktop || {}))
  const idle = (t) => !t.userPeek && t.agentState !== 'working' && !s.splitBySpace[t.spaceId]?.ids.includes(t.id) && s.activeTabId !== t.id && !activeOnOtherDesktop.has(t.id)
  const old = hour >= 0 ? s.tabs.filter((t) => idle(t) && lasting(t.url) && ['active', 'unread', 'done'].includes(bucketOf(t)) && !isIncognito(s, t.spaceId) && Math.max(t.lastActiveAt, t.agentAt || 0) < since) : []
  for (const tab of old) archiveTab(s, tab, now)
  return { archived: old.map((t) => t.id), settled: settled.map((t) => t.id) }
}

function importSetup(s, setup, now) {
  const added = { spaces: 0, favorites: 0, pinned: 0, tabs: 0, already: 0 }
  const touched = new Set()
  const partition = setup.sessionPartition || 'persist:main'
  const profile = ensureProfile(s, partition)
  const imported = (item, kind) => item.sourceId && s.tabs.find((t) => t.arcSourceId === item.sourceId && t.arcSourceKind === kind && t.sessionPartition === partition)
  const add = (kind, item, fields, same) => {
    let url
    let old = imported(item, kind)
    if (!old) {
      try {
        url = webUrl(item.url)
      } catch {
        return false
      }
      old = s.tabs.find((t) => t.url === url && (t.sessionPartition || 'persist:main') === partition && same(t))
    }
    if (old) {
      added.already++
      touched.add(old.spaceId)
      return false
    }
    s.tabs.push({ id: newId('t'), url, title: item.title, favicon: '', sessionPartition: partition, profileId: profile.id, ...(item.sourceId && { arcSourceId: item.sourceId, arcSourceKind: kind }), favorite: false, lastActiveAt: now, createdAt: now, ...fields })
    added[kind]++
    touched.add(fields.spaceId)
    return true
  }
  let first
  for (const from of setup.spaces) {
    const title = name(from.name)
    let space = s.spaces.find((x) => (x.arcSourceId && x.arcSourceId === from.sourceId || x.name === title) && (x.sessionPartition || 'persist:main') === partition)
    if (!space) {
      const olds = [...from.pinned.map((t) => imported(t, 'pinned')), ...from.tabs.map((t) => imported(t, 'tabs'))]
      if (olds.length && olds.every(Boolean)) {
        for (const old of olds) {
          added.already++
          touched.add(old.spaceId)
        }
        continue
      }
      space = createSpace(s, from)
      space.sessionPartition = partition
      space.profileId = profile.id
      if (from.sourceId) space.arcSourceId = from.sourceId
      const theme = background(from.background)
      if (theme) space.background = theme
      added.spaces++
    }
    first ||= space
    // Source identity and unchanged accent protect edits that predate override markers.
    if (space.background === undefined && from.sourceId && space.arcSourceId === from.sourceId &&
        typeof from.color === 'string' && space.color.toLowerCase() === from.color.toLowerCase()) {
      const theme = background(from.background)
      if (theme) space.background = theme
    }
    const here = (t) => !t.favorite && t.spaceId === space.id
    const known = new Set(s.folders.map((f) => f.id))
    const importedFolders = new Map()
    // Arc emits parents before children, with identities independent of their display paths.
    for (const item of from.folders || []) {
      const parent = importedFolders.get(item.parentSourceId)
      const label = parent ? `${folderPath(s, parent)} / ${item.name}` : item.name
      let value = s.folders.find((f) => f.arcSourceId === item.sourceId)
      if (!value) {
        const destination = parent?.spaceId || space.id
        value = s.folders.find((f) => f.spaceId === destination && !f.arcSourceId && folderPath(s, f) === label)
        if (value) Object.assign(value, { name: item.name, parentId: parent?.id || null })
        else value = createFolder(s, { spaceId: destination, name: item.name, parentId: parent?.id })
        value.name = item.name
        value.arcSourceId = item.sourceId
        if (!known.has(value.id)) value.collapsed = true
      }
      importedFolders.set(item.sourceId, value)
    }
    for (const item of from.pinned) {
      const value = importedFolders.get(item.folderSourceId) || ensureFolder(s, space.id, folder(item.folder))
      const group = value ? folderPath(s, value) : ''
      const destination = value?.spaceId || space.id
      const fields = value ? { spaceId: destination, folderId: value.id, folder: group } : { spaceId: destination, favorite: true }
      const fresh = add('pinned', item, fields, (t) => t.spaceId === destination && (value ? !t.favorite && t.folderId === value.id : t.favorite))
      if (fresh && value && !known.has(value.id)) value.collapsed = true
    }
    refreshFolderLabels(s)
    for (const item of from.tabs) add('tabs', item, { spaceId: space.id }, here)
  }
  // ponytail: Arc shares favorites across all spaces of a profile; here they land in the profile's first space
  for (const item of setup.favorites) add('favorites', item, { spaceId: (first || normalSpace(s)).id, favorite: true }, (t) => t.favorite)
  return { ...added, spaceIds: [...touched] }
}

// Partial objects merge into current; agents [{name, command}] at most 10, names unique ignoring case; agent '' or one of the names; machine '' (this one) or a bb machine id.
function aiSettings(value, current = AI) {
  if (!isObject(value)) throw bad('ai must be an object')
  const next = { ...current, ...value }
  if (!Array.isArray(next.agents) || next.agents.length > 10) throw bad('ai.agents must be a list of at most 10 agents')
  const agents = next.agents.map((a) => {
    const name = typeof a?.name === 'string' ? a.name.trim() : ''
    const command = typeof a?.command === 'string' ? a.command.trim() : ''
    if (!name || name.length > 40) throw bad('Each agent needs a name of at most 40 characters')
    if (!command || command.length > 500) throw bad('Each agent needs a command of at most 500 characters')
    return { name, command }
  })
  if (new Set(agents.map((a) => a.name.toLowerCase())).size < agents.length) throw bad('Agent names must be unique')
  // Removing the chosen agent without naming another falls back to the first.
  const agent = value.agent === undefined && !agents.some((a) => a.name === next.agent) ? agents[0]?.name || '' : next.agent
  if (agent !== '' && !agents.some((a) => a.name === agent)) throw bad(`No agent named ${agent}`)
  for (const key of ['model', 'effort', 'machine']) if (typeof next[key] !== 'string' || next[key].length > 200) throw bad(`ai.${key} must be a string of at most 200 characters`)
  return { agents, agent, model: next.model, effort: next.effort, machine: next.machine }
}

function setSettings(s, p) {
  const next = {}
  if (p.tabLayout !== undefined) next.tabLayout = settingsCatalog.validate('tabLayout', p.tabLayout)
  if (p.buoyOrientation !== undefined) next.buoyOrientation = settingsCatalog.validate('buoyOrientation', p.buoyOrientation)
  if (p.agentSide !== undefined) next.agentSide = settingsCatalog.validate('agentSide', p.agentSide)
  if (p.driver !== undefined) next.driver = driverSettings({ ...s.settings.driver, ...(isObject(p.driver) ? p.driver : { bad: true }) })
  for (const key of ['downloadAskWhere', 'agentAutoArchive', 'hideEars', 'buoyPerSpace', 'memorySaver', 'transcriptRecovery']) {
    if (p[key] === undefined) continue
    if (typeof p[key] !== 'boolean') throw bad(`${key} must be true or false`)
    next[key] = p[key]
  }
  for (const key of ['historyRetentionDays', 'memorySaverMinutes', 'transcriptRetentionDays']) {
    if (p[key] === undefined) continue
    const min = key === 'historyRetentionDays' ? 0 : 1
    const max = key === 'memorySaverMinutes' ? 10080 : 3650
    if (!Number.isInteger(p[key]) || p[key] < min || p[key] > max) throw bad(`${key} must be an integer between ${min} and ${max}`)
    next[key] = p[key]
  }
  if (p.downloadDirectory !== undefined) {
    if (typeof p.downloadDirectory !== 'string' || p.downloadDirectory.includes('\0') || p.downloadDirectory.length > 4096) throw bad('downloadDirectory must be a path string')
    next.downloadDirectory = p.downloadDirectory
  }
  if (p.autoArchiveHour !== undefined) next.autoArchiveHour = settingsCatalog.validate('autoArchiveHour', p.autoArchiveHour)
  if (p.searchUrl !== undefined) {
    if (typeof p.searchUrl !== 'string' || !p.searchUrl.includes('%s')) throw bad('searchUrl must contain %s')
    webUrl(p.searchUrl)
    next.searchUrl = p.searchUrl
  }
  for (const key of ['shortcuts', 'globalShortcuts']) {
    if (p[key] === undefined) continue
    const ok = isObject(p[key]) && Object.values(p[key]).every((v) => isObject(v) && typeof v.method === 'string' && (v.params === undefined || isObject(v.params)))
    if (!ok) throw bad(`${key} must map an accelerator to {method, params?}`)
    next[key] = p[key]
  }
  if (p.ai !== undefined) next.ai = aiSettings(p.ai, s.settings.ai)
  return Object.assign(s.settings, next)
}

const hiddenDesk = (s, tab) => (s.deskSize ? { ...defaultDesk(s, tab), z: 0, hidden: true } : undefined)

module.exports = {
  INCOGNITO_PARTITION, CODES, err, isObject, load, resolveInput, webUrl, isPage, lasting, findTab, activeTab, getTab, visibleTabs, isIncognito, persistable, storedTabs, deskTabs, shownTabs, onDesktop, desktopNumber, setDesktops,
  background, hiddenDesk,
  createSpace, updateSpace, moveSpace, removeSpace, activateSpace, cycleSpace, openIncognito,
  createFolder, updateFolder, moveFolder, removeFolder, setTrailCollapsed, refreshFolderLabels,
  createProfile, updateProfile, removeProfile, assignProfile, setLinkRule, removeLinkRule, routeLink,
  setSplit, resizeSplit, clearSplit, createPeek, promotePeek, dismissPeek,
  createTab, closeTab, unloadTab, renameTab, activateTab, navigateTab, moveTab, setFavorite, setFolder, setBucket, bucketOf, look, settle, chatState, setCollapsed, cycleTab, WALK_MS, previousTabId, previousTab, selectTab,
  placeDesk, tileDesk, deskLayouts, arrange, arrangedArea, cullPlaced, hideDesk, showDesk, defaultDesk, thumbnailTabs, restore, removeArchived, clearArchive, sweep, setSettings, importSetup,
  agentCall, handToAgent, agentEnd, releaseAgent, agentRequest, agentAnswer, takeOver, giveBack, agentFinish, agentSweep, setAgentPanel, agentInsets
}
