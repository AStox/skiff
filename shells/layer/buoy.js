'use strict'

// The Buoy: the space, then the tabs themselves as icons (favorites and open tabs, grouped by space on a tinted background, or one pill per space), drawn in a floating window as big as the desk that it moves itself, above other apps.
// Open, the pill itself grows into the command bar's card in the middle of the desk and shrinks back when it closes.
const $ = (id) => document.getElementById(id)
const pill = $('buoy')
const row = $('buoy-row')
const card = $('card')
const bar = $('palette-input')
// Within this distance of a desk edge (or the centre line) the Buoy snaps to it.
const PULL = 24
// The icons fill the pill up to this share of the desk width; the rest go behind a +N.
const DOCK_SHARE = 0.6
// Extra hit-test headroom in the bounce direction for an asking tab icon.
const BOUNCE_PAD = 12
const CARD_WIDTH = 560
// How long the space's name shows after a switch.
const NAME_SHOWN = 1500
// The card keeps this far from the desk's edges.
const CARD_MARGIN = 40
// The pill's growth and its way back; the card's content fades in over the last part and out over the first.
const MORPH = 280
const reduced = matchMedia('(prefers-reduced-motion: reduce)')

let state = null
// Each pill's place by key: 'shared', or a space's id with a pill for each space.
let places = {}
let placesMode = null
let list = null
// The folder or agent the list shows instead of the open tabs.
let listOf = null
let open = false
// The space the name was last shown for, and whether it shows now.
let named = null
let nameShown = false
let nameTimer
// Where the card lies while it is open, in desk pixels; its height follows its content.
let at = null
// Set from the first frame of the card's way back until the pill is home.
let closing = false
let settling
let fade
let blurred
let focusedAt = 0
// The key of the pill a window being dragged is over.
let hiding = null
let noticeText = ''
let noticeTimer
let press = null
let downloadsFadeTimer
const DL_RING_C = 2 * Math.PI * 9
const DL_RECENT_MS = 60000
// Whether the pill was last laid out as a column; null before the first state.
let facing = null
// The extension panel: the card turned into an extension's popup, with a header to drag it by. The popup's own view, in this window but made by the main process, lies over #ext-body.
const EXT_HEAD = 34
const EXT_PAD = 6
const extEl = $('ext')
// { id, width, height } (the popup's own size) while the card is an extension's panel.
let extPanel = null
let extDrag = null
// Where the panel was put, before the desk's edges moved it in for a size it has not kept.
let extWant = null

const activeKey = () => (buoyPerSpace(state) ? state.activeSpaceId : 'shared')

function renderPill() {
  if (!state) return
  const space = paintSpace(state)
  const per = buoyPerSpace(state)
  const key = activeKey()
  const note = hiding === key ? 'Drop to hide' : noticeText
  // Set while hidden too: specs wait on it as the sign that the state has loaded.
  $('buoy-name').textContent = space.name
  $('buoy-name').hidden = true
  $('buoy-notice').textContent = note
  $('buoy-notice').hidden = !note
  $('buoy-main').setAttribute('aria-label', `${space.name}. Open the command bar`)
  $('buoy-main').setAttribute('aria-expanded', String(open))
  const update = state.update?.status === 'ready' ? `Restart to update to Skiff ${state.update.version}` : ''
  $('update-pill').hidden = !update
  $('update-pill').title = update
  $('update-pill').setAttribute('aria-label', update)
  renderBack()
  const dlKey = renderBuoyDownloads()
  pill.classList.toggle('drop', hiding === key)
  pill.classList.toggle('tinted', per)
  pill.dataset.key = key
  syncPlaces()
  const vertical = buoyVertical(state)
  if (vertical !== facing) turn(vertical)
  renderDock($('buoy-dock'), per ? [space] : buoySpaces(state), `${space.name}|${note}|${update}|${dlKey}|${vertical}`)
  renderExtras(vertical)
  for (const more of document.querySelectorAll('.bx-more')) more.setAttribute('aria-expanded', String(!listOf && list === more.closest('.buoy-pill').dataset.key))
  for (const el of document.querySelectorAll('.buoy-folder, .buoy-agent')) el.setAttribute('aria-expanded', String(listOf === (el.dataset.folderId || el.dataset.agentGroup) && list === el.closest('.buoy-pill').dataset.key))
  fit()
  checkTip()
}

// The way back to the tab you were on before this one: an arrow and that tab's icon, always beside the boat.
let backKey = ''
function renderBack() {
  const back = $('buoy-back')
  const tab = state.tabs.find((t) => t.id === state.previousTabId)
  const keys = Object.entries(state.settings.shortcuts || {}).find(([, s]) => s.method === 'tabs.previous')?.[0] || ''
  const label = tab ? `Back to ${tab.needsSpace ? waitingLabel(tab) : tab.title || tab.url}` : ''
  const key = JSON.stringify([label, tab?.url, tab?.favicon, keys, state.settings.hideEars])
  if (key === backKey) return
  backKey = key
  back.hidden = !tab
  if (!tab) return
  back.setAttribute('aria-label', label)
  back.dataset.keys = keys
  back.title = state.settings.hideEars ? '' : `${label}${keys && ` (${keys})`}`
  back.replaceChildren(icon('return'), favicon(tab))
  if (tip.classList.contains('on') && back.matches(':hover')) showTip(back)
}

// Download indicator on the resting Buoy: shows for active downloads and recent ones from the last minute.
function renderBuoyDownloads() {
  const btn = $('buoy-downloads')
  if (!btn) return ''
  const dl = state?.browserData?.downloads
  const now = Date.now()
  const active = dl?.active || 0
  const recentTimes = Array.isArray(dl?.recentCompleted)
    ? dl.recentCompleted.filter((t) => now - t < DL_RECENT_MS)
    : (dl?.completedAt && now - dl.completedAt < DL_RECENT_MS ? [dl.completedAt] : [])
  const completedAt = recentTimes.length ? Math.max(...recentTimes) : (dl?.completedAt || 0)
  const completedAge = completedAt ? now - completedAt : Infinity
  const failedAt = dl?.failedAt || 0
  const failedAge = failedAt ? now - failedAt : Infinity
  const recentDone = !active && completedAge < DL_RECENT_MS && completedAt >= failedAt
  const recentFailed = !active && failedAge < DL_RECENT_MS && failedAt > completedAt
  const recentCount = recentTimes.length
  clearTimeout(downloadsFadeTimer)
  if (!active && (recentDone || recentFailed)) {
    const nextExpiry = recentFailed
      ? DL_RECENT_MS - failedAge
      : Math.min(...recentTimes.map((t) => DL_RECENT_MS - (now - t)))
    downloadsFadeTimer = setTimeout(() => { renderPill() }, Math.max(50, nextExpiry + 20))
  }
  const show = active > 0 || recentDone || recentFailed
  btn.hidden = !show
  if (!show) return ''
  const paused = active > 0 && dl.paused === active
  const indeterminate = active > 0 && (!dl.totalBytes || dl.awaitingSave === active)
  const ratio = active > 0 && dl.totalBytes > 0 ? Math.min(1, dl.receivedBytes / dl.totalBytes) : (recentDone || recentFailed) ? 1 : 0
  btn.classList.toggle('active', active > 0)
  btn.classList.toggle('paused', paused)
  btn.classList.toggle('indeterminate', indeterminate && !paused)
  btn.classList.toggle('done', recentDone)
  btn.classList.toggle('failed', recentFailed)
  btn.style.setProperty('--dl-offset', String((1 - ratio) * DL_RING_C))
  const badgeCount = active > 0 ? active : recentDone ? recentCount : 0
  const count = $('buoy-downloads-count')
  count.hidden = badgeCount <= 1
  count.textContent = badgeCount > 1 ? String(badgeCount) : ''
  const label = active > 0
    ? (dl.awaitingSave > 0 && dl.awaitingSave === active
      ? `Choose where to save ${active === 1 ? 'download' : `${active} downloads`}`
      : paused ? `Downloads paused (${active})`
        : dl.totalBytes > 0 ? `Downloading ${active === 1 ? '1 file' : `${active} files`} · ${Math.round(ratio * 100)}%`
          : `Downloading ${active === 1 ? '1 file' : `${active} files`}`)
    : recentFailed
      ? 'Download failed · Open Downloads'
      : recentCount > 1 ? `${recentCount} downloads complete · Open Downloads` : 'Download complete · Open Downloads'
  btn.title = state.settings.hideEars ? '' : label
  btn.setAttribute('aria-label', label)
  if (tip.classList.contains('on') && btn.matches(':hover')) showTip(btn)
  return `${active}|${recentDone ? recentCount : 0}|${recentFailed ? 1 : 0}`
}

// With a pill per space, the active space's pill is #buoy (the card grows out of it); these are the others.
const extras = new Map()
const resizer = new ResizeObserver(() => { if (state && !open) fit() })
function makeExtra(space) {
  const mark = icon('skiff')
  mark.setAttribute('class', 'buoy-mark')
  const main = h('button', { class: 'bx-main', type: 'button', onclick: () => { if (!press?.moved) enter(space.id) } }, mark)
  const dock = h('span', { class: 'bx-dock', role: 'group', 'aria-label': 'Tabs', hidden: true })
  const row = h('div', { class: 'bx-row' }, main, dock)
  const el = h('div', { class: 'bx buoy-pill tinted', role: 'group', 'data-key': space.id }, row)
  wire(row)
  addGrips(el)
  resizer.observe(row)
  document.body.append(el)
  return { el, row, main, dock }
}
function renderExtras(vertical) {
  const want = buoyPerSpace(state) ? buoySpaces(state).filter((s) => s.id !== state.activeSpaceId) : []
  for (const [key, x] of extras) {
    if (want.some((s) => s.id === key)) continue
    resizer.unobserve(x.row)
    x.el.remove()
    extras.delete(key)
  }
  for (const s of want) {
    if (!extras.has(s.id)) extras.set(s.id, makeExtra(s))
    const x = extras.get(s.id)
    x.el.style.setProperty('--accent', s.color)
    x.el.classList.toggle('vertical', vertical)
    x.el.classList.toggle('drop', hiding === s.id)
    x.el.setAttribute('aria-label', s.name)
    x.main.setAttribute('aria-label', `${s.name}. Switch to it and open the command bar`)
    x.main.title = `${s.name}. Switch to it and open the command bar. Drag to move`
    renderDock(x.dock, [s], String(vertical))
  }
}
// A click on another space's pill: that space becomes the active one and the card grows out of its pill.
async function enter(id) {
  try {
    await skiff.call('spaces.activate', { id })
    state = await skiff.call('state.get')
  } catch { return }
  renderPill()
  openCard('new', { keepSpace: true })
}

const AGENT_WORDS = { working: 'working', idle: 'idle', done: 'done', asking: 'asks for this tab' }
const agentStateOf = (tab) => (agentAsking(tab) ? 'asking' : tab.agentState || 'idle')

// The one mark an icon carries: the speaker, else the unread dot (agent tabs show their state with their border alone, no dot).
function dockMark(tab) {
  if (agentNameOf(tab)) return speaker(tab)
  return speaker(tab) || (tab.bucket === 'unread' || siteNotice(tab) ? h('span', { class: 'buoy-unread', 'aria-hidden': 'true' }) : null)
}

function dockLabel(tab) {
  const name = agentNameOf(tab)
  const notice = siteNotice(tab)
  const word = tab.agentSave && !tab.agentRequest ? 'asks where to save a file' : AGENT_WORDS[agentStateOf(tab)]
  return `${tab.title || tab.url}${name ? `, ${name} ${word}` : ''}${notice ? `, ${notice} unread` : ''}`
}
const askLabel = (tab) => (tab.agentSave && !tab.agentRequest ? `${agentNameOf(tab)} wants to save ${tab.agentSave.filename || 'a file'}` : `${agentNameOf(tab)} wants this tab: ${tab.title || tab.url}`)

// Most urgent first: asking, working, idle, done.
const agentRank = (tab) => ['asking', 'working', 'idle', 'done'].indexOf(agentStateOf(tab))
// The icons an agent's item shows before the rest become a +N.
const AGENT_ICONS = 3

// Each space's favorites, then its open tabs, as icons. The shared pill holds every space as a softly tinted segment (no active space); what does not fit folds into a +N that opens the tab list.
// The tabs that wait for their space stand after the spaces, in none of them, and never fold.
// An agent with two or more tabs in a space is one item there, their icons overlapping; its most urgent tab gives the state.
// Folded first: quiet open tabs (from the last space backwards), then closed favorites, then the rest, each from the last backwards. A tab playing sound never folds.
const dockKeys = new WeakMap()
function renderDock(box, spaces, extra) {
  const row = box.parentElement
  const active = activeTabIdOf(state)
  const front = state.inFront !== false
  const vertical = buoyVertical(state)
  const segmented = !buoyPerSpace(state) && buoySpaces(state).length > 1
  const limit = pillLimit(row.parentElement.dataset.key)
  const items = spaces.flatMap((space) => {
    const mine = visibleTabs(state, space.id)
    const open = mine.filter((t) => !t.favorite && (agentMarked(t) || (!t.userPeek && (isPlain(t) || isOpen(t)))))
    const heldBy = new Map(agentGroups(state, space.id).filter((g) => g.tabs.length > 1).flatMap((g) => g.tabs.map((t) => [t, g])))
    return [
      ...mine.filter((t) => t.favorite).map((tab) => ({ tab, space, group: 0, tabs: [tab] })),
      ...open.filter((t) => !heldBy.has(t) || heldBy.get(t).tabs[0] === t).map((tab) => ({ tab, space, group: 1, tabs: heldBy.get(tab)?.tabs || [tab], held: heldBy.get(tab) }))
    ]
  })
  const waiting = box.id === 'buoy-dock' ? state.tabs.filter((t) => t.needsSpace) : []
  const folders = new Map(spaces.map((space) => [space, buoyFolders(state, space.id)]))
  const key = JSON.stringify([waiting.map((t) => [t.id, t.url]), [...folders].map(([space, fs]) => [space.id, fs.map((f) => [f.id, f.name])]), items.map(({ space: s, group, tabs, held }) => [group, held?.id, s.id, s.name, s.color, tabs.map((t) => [t.id, t.title, t.url, t.favicon, isOpen(t), Boolean(t.protections?.audible), Boolean(t.muted), agentNameOf(t), agentStateOf(t), Boolean(t.agentRequest), t.agentSave?.id, t.agentUnseen, t.bucket === 'unread', siteNotice(t)])]), active, state.previousTabId, front, segmented, limit, extra, Boolean(state.settings.hideEars)])
  if (key === dockKeys.get(box)) return
  dockKeys.set(box, key)
  const quiet = (it) => !agentNameOf(it.tab) && it.tab.id !== active && it.tab.id !== state.previousTabId && !siteNotice(it.tab)
  const quietOpen = (it) => it.group === 1 && quiet(it)
  const closedFav = (it) => it.group === 0 && !isOpen(it.tab)
  const backwards = (list, test) => list.flatMap((s) => items.filter((it) => it.space === s && test(it)).reverse())
  const allSpacesRev = [...spaces].reverse()
  const first = [...backwards(allSpacesRev, quietOpen), ...backwards(allSpacesRev, closedFav)]
  const isAsking = (it) => it.tabs.some((t) => agentStateOf(t) === 'asking')
  const folding = [...first, ...items.filter((it) => !first.includes(it)).reverse()].filter((it) => !it.tabs.some((t) => t.protections?.audible) && !isAsking(it))
  const within = (from) => (segmented ? `, in ${from.name}` : '')
  // The list opens over the item it belongs to.
  const listGroup = (el, id) => {
    const p = row.parentElement.getBoundingClientRect()
    const b = el.getBoundingClientRect()
    buoyAction('group', { id, key: row.parentElement.dataset.key, over: Math.round(vertical ? b.top + b.height / 2 - p.top : b.left + b.width / 2 - p.left) })
  }
  const askMark = () => h('span', { class: 'buoy-ask', 'aria-hidden': 'true' }, '?')
  const button = ({ tab, group, space: from }) => {
    const label = from ? `${dockLabel(tab)}${within(from)}` : waitingLabel(tab)
    const agentPhase = agentNameOf(tab) ? agentStateOf(tab) : ''
    const agentUnseen = agentPhase === 'done' && tab.agentUnseen
    const asking = agentPhase === 'asking'
    const tip = asking ? `${askLabel(tab)}${within(from)}` : null
    const current = front && tab.id === active
    return h('button', {
      class: `buoy-tab${group === 0 ? ' buoy-fav' : ''}${group === 0 && !isOpen(tab) && !agentPhase ? ' closed' : ''}${current ? ' current' : ''}${tab.id === state.previousTabId ? ' previous' : ''}${agentPhase ? ' agent-tab' : ''}${agentPhase === 'working' ? ' agent-working' : ''}${from ? '' : ' waiting'}`, type: 'button', 'data-tab-id': tab.id, 'data-agent-state': agentPhase || null, 'data-agent-unseen': agentUnseen ? '' : null, 'data-tip': tip, title: state.settings.hideEars ? null : (tip || label), 'aria-label': label, 'aria-current': current ? 'true' : null,
      onclick: () => { if (!press?.moved) buoyAction(group === 0 ? 'favorite' : 'pick', { id: tab.id }) },
      oncontextmenu: (event) => tabMenu(event, tab)
    }, favicon(tab), dockMark(tab), asking ? askMark() : null)
  }
  // A click lists the agent's tabs, or goes to the one that waits for an answer.
  const agentButton = ({ held, space: from }) => {
    const { tabs } = held
    const lead = tabs.reduce((best, t) => (agentRank(t) < agentRank(best) ? t : best))
    const phase = agentStateOf(lead)
    const asking = phase === 'asking'
    const label = asking ? `${askLabel(lead)}${within(from)}` : `${held.agent} ${AGENT_WORDS[phase]}, ${tabCount(tabs.length)}: ${tabs.map((t) => t.title || t.url).join(' · ')}${within(from)}`
    const current = front && tabs.some((t) => t.id === active)
    const heard = tabs.find((t) => t.protections?.audible || t.muted)
    const shown = tabs.slice(0, AGENT_ICONS)
    return h('button', {
      class: `buoy-tab buoy-agent agent-tab${current ? ' current' : ''}${tabs.some((t) => t.id === state.previousTabId) ? ' previous' : ''}${phase === 'working' ? ' agent-working' : ''}`, type: 'button', 'data-agent-group': held.id, 'data-agent-state': phase, title: state.settings.hideEars ? null : label, 'aria-label': label, 'aria-current': current ? 'true' : null, 'aria-haspopup': asking ? null : 'dialog',
      onclick: (event) => { if (!press?.moved) asking ? buoyAction('pick', { id: lead.id }) : listGroup(event.currentTarget, held.id) }
    }, ...shown.map((t) => favicon(t)), tabs.length > shown.length && h('span', { class: 'rest', 'aria-hidden': 'true' }, `+${tabs.length - shown.length}`), heard && speaker(heard), asking && askMark())
  }
  const icons = new Map(items.map((it) => [it, it.held ? agentButton(it) : button(it)]))
  const unplaced = waiting.map((tab) => {
    const el = button({ tab, group: 1, space: null })
    el.style.setProperty('--accent', NO_SPACE)
    return el
  })
  const more = (n) => h('button', { id: box.id === 'buoy-dock' ? 'buoy-more' : null, class: 'buoy-tab bx-more', type: 'button', title: `${n} more tabs. Show the tab list`, 'aria-label': `${n} more tabs. Show the tab list`, 'aria-haspopup': 'dialog', onclick: () => { if (!press?.moved) buoyAction('tabs', { key: row.parentElement.dataset.key }) } }, `+${n}`)
  const folderButton = (folder, from) => h('button', {
    class: 'buoy-tab buoy-fav buoy-folder', type: 'button', 'data-folder-id': folder.id, 'aria-haspopup': 'dialog', 'aria-label': `${folder.name}, folder${segmented ? `, in ${from.name}` : ''}`,
    onclick: (event) => { if (!press?.moved) listGroup(event.currentTarget, folder.id) },
    oncontextmenu: (event) => folderMenu(event, folder)
  }, icon('folder'), h('span', { class: 'fname' }, folder.name))
  const segment = (space, inner) => {
    const seg = h('span', { class: 'buoy-seg', role: 'group', 'aria-label': space.name, 'data-space-id': space.id }, ...inner)
    seg.style.setProperty('--accent', space.color)
    return seg
  }
  const draw = (folded) => {
    const gone = new Set(folding.slice(0, folded))
    const parts = []
    for (const space of spaces) {
      const shown = items.filter((it) => it.space === space && !gone.has(it))
      const mine = folders.get(space)
      if (!shown.length && !mine.length) continue
      const favs = [...shown.filter((it) => it.group === 0).map((it) => icons.get(it)), ...mine.map((f) => folderButton(f, space))]
      const tabs = shown.filter((it) => it.group === 1).map((it) => icons.get(it))
      const inner = [...favs, ...(favs.length && tabs.length ? [h('span', { class: 'buoy-sep', 'aria-hidden': 'true' })] : []), ...tabs]
      parts.push(...(segmented ? [segment(space, inner)] : inner))
    }
    parts.push(...unplaced)
    if (folded) parts.push(more([...gone].reduce((n, it) => n + it.tabs.length, 0)))
    box.hidden = !parts.length
    box.replaceChildren(...parts)
  }
  let folded = 0
  draw(folded)
  while (folded < folding.length && (vertical ? row.offsetHeight : row.offsetWidth) > limit) draw(++folded)
}

// Where each pill is kept, by key; read again when the setting turns the one pill into one per space or back.
function syncPlaces() {
  const per = buoyPerSpace(state)
  if (per === placesMode) return
  placesMode = per
  places = readPlaces(state)
}

// The pills turn as a whole: each keeps the sides it was nearest to, now laid out the other way.
function turn(vertical) {
  const first = facing === null
  facing = vertical
  pill.classList.toggle('vertical', vertical)
  if (first) return
  for (const key of Object.keys(places)) {
    if (!places[key]?.ax) continue
    const r = buoyRect(state, places[key])
    places[key] = placeAt(r.x, r.y, r.width, r.height, places[key])
  }
  writePlaces(state, places)
}

// Remembered against the nearest sides, so a smaller desk keeps the Buoy in its corner; centred only along the way it runs. The size is kept for the direction it was measured in.
function placeAt(x, y, width, height, was) {
  const { width: W, height: H } = deskSize(state)
  const vertical = buoyVertical(state)
  const centredX = !vertical && Math.abs(x - (W - width) / 2) < 1
  const centredY = vertical && Math.abs(y - (H - height) / 2) < 1
  const left = x + width / 2 < W / 2
  const top = y + height / 2 < H / 2
  return {
    ax: centredX ? 'c' : left ? 'l' : 'r', x: centredX ? 0 : left ? x : W - x - width,
    ay: centredY ? 'c' : top ? 't' : 'b', y: centredY ? 0 : top ? y : H - y - height,
    width: vertical ? was?.width : width, height: vertical ? height : was?.height,
    maxWidth: was?.maxWidth, maxHeight: was?.maxHeight
  }
}

// How far a pill may run before its icons fold into +N: where its end was dragged to, else a share of the desk; it never gets thicker.
const MIN_LENGTH = 120
function pillLimit(key) {
  const vertical = buoyVertical(state)
  const along = deskSize(state)[vertical ? 'height' : 'width']
  return Math.floor(clamp(places[key]?.[vertical ? 'maxHeight' : 'maxWidth'] ?? along * DOCK_SHARE, MIN_LENGTH, along - 2 * GAP))
}
// The ends a pill resizes from: the one away from the side it keeps to, or both when it is centred.
function freeEnds(place) {
  const side = buoyVertical(state) ? (place?.ay === 'c' ? 'c' : place?.ay || 'b') : (place?.ax || 'l')
  return side === 'c' ? 'both' : side === 'l' || side === 't' ? 'end' : 'start'
}
let sizing = null
function addGrips(el) {
  for (const end of ['start', 'end']) {
    const grip = h('span', { class: 'buoy-grip', 'data-end': end, 'aria-hidden': 'true' })
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !state || open) return
      e.stopPropagation()
      const vertical = buoyVertical(state)
      const key = el.dataset.key
      const r = buoyRects(state, places).find((p) => p.key === key)
      sizing = { id: e.pointerId, key, end, both: el.dataset.ends === 'both', p0: vertical ? e.screenY : e.screenX, from: vertical ? r.height : r.width }
      hideTip()
      document.documentElement.classList.add('resizing', vertical ? 'resizing-v' : 'resizing-h')
      skiff.call('ui.setDesk', { capture: true }).catch(() => {})
    })
    el.append(grip)
  }
}
// On the document, as a move is, since the pointer soon leaves the grip.
document.addEventListener('pointermove', (e) => {
  if (sizing?.id !== e.pointerId) return
  const vertical = buoyVertical(state)
  const along = deskSize(state)[vertical ? 'height' : 'width']
  const d = (vertical ? e.screenY : e.screenX) - sizing.p0
  const length = sizing.from + (sizing.end === 'end' ? d : -d) * (sizing.both ? 2 : 1)
  places[sizing.key] = { ...places[sizing.key], [vertical ? 'maxHeight' : 'maxWidth']: Math.round(clamp(length, MIN_LENGTH, along - 2 * GAP)) }
  renderPill()
})
function endSizing(e) {
  if (sizing?.id !== e.pointerId) return
  sizing = null
  document.documentElement.classList.remove('resizing', 'resizing-v', 'resizing-h')
  writePlaces(state, places)
  skiff.call('ui.setDesk', { capture: false }).catch(() => {})
}
document.addEventListener('pointerup', endSizing)
document.addEventListener('pointercancel', endSizing)

// The window covers the desk and only the pills, or the open card, take clicks, so what lies around them stays clickable.
let shownAt = ''
let movedAt = ''
function fit() {
  syncPlaces()
  const vertical = buoyVertical(state)
  const along = vertical ? 'height' : 'width'
  const perSpace = buoyPerSpace(state)
  const keys = buoyKeys(state)
  let dirty = false
  for (const key of Object.keys(places)) {
    if (keys.includes(key)) continue
    delete places[key]
    dirty = true
  }
  for (const [key, { row: r }] of [[activeKey(), { row }], ...extras]) {
    const size = Math.ceil(vertical ? r.offsetHeight : r.offsetWidth)
    if (places[key]?.[along] === size) continue
    places[key] = { ...places[key], [along]: size }
    dirty = true
  }
  const rects = buoyRects(state, places)
  // A pill of its own is kept where it first stood, so it stays there whatever is placed next to it.
  if (perSpace) {
    for (const r of rects) {
      if (places[r.key]?.ax) continue
      places[r.key] = placeAt(r.x, r.y, r.width, r.height, places[r.key])
      dirty = true
    }
  }
  if (dirty && !press?.moved && !sizing) writePlaces(state, places)
  const { width: W, height: H } = deskSize(state)
  for (const r of rects) {
    const el = r.key === activeKey() ? pill : extras.get(r.key)?.el
    if (!el) continue
    el.classList.toggle('right-half', r.x + r.width / 2 >= W / 2)
    el.classList.toggle('top-half', r.y + r.height / 2 < H / 2)
    el.dataset.ends = freeEnds(places[r.key])
    if (el === pill && (open || closing)) continue
    Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px` })
  }
  sync(rects)
}

const cardRect = () => ({ x: at.x, y: at.y, width: at.width, height: (extPanel ? extEl : card).offsetHeight })
// New windows are placed clear of the open card.
let avoided = ''
function syncAvoid() {
  const avoid = open && at ? cardRect() : null
  const key = JSON.stringify(avoid)
  if (key === avoided) return
  avoided = key
  skiff.call('ui.setDesk', { avoid }).catch(() => {})
}
// Bouncing asking icons leap off the pill toward the desk; keep only their leap clickable without widening the rest of the pill.
function askingHits(rects) {
  if (reduced.matches) return []
  const vertical = buoyVertical(state)
  const { width: W, height: H } = deskSize(state)
  const out = []
  for (const r of rects) {
    const el = r.key === activeKey() ? pill : extras.get(r.key)?.el
    if (!el) continue
    const right = r.x + r.width / 2 >= W / 2
    const upper = r.y + r.height / 2 < H / 2
    for (const btn of el.querySelectorAll('.buoy-tab[data-agent-state="asking"]')) {
      const w = btn.offsetWidth, h = btn.offsetHeight
      if (!w || !h) continue
      const x = r.x + btn.offsetLeft, y = r.y + btn.offsetTop
      if (vertical) out.push(right ? { x: Math.max(0, x - BOUNCE_PAD), y, width: w + BOUNCE_PAD, height: h } : { x, y, width: w + BOUNCE_PAD, height: h })
      else out.push(upper ? { x, y, width: w, height: h + BOUNCE_PAD } : { x, y: Math.max(0, y - BOUNCE_PAD), width: w, height: h + BOUNCE_PAD })
    }
  }
  return out
}
let renamingTab = null
function sync(rects = buoyRects(state, places)) {
  const { width, height } = deskSize(state)
  syncAvoid()
  // The import and rename dialogs are modal over the whole desk.
  const hit = (importer || renamingTab) ? [{ x: 0, y: 0, width, height }] : open ? [cardRect()] : [...rects.map(({ x, y, width, height }) => ({ x, y, width, height })), ...askingHits(rects)]
  const key = JSON.stringify([width, height, hit])
  if (key !== shownAt) {
    shownAt = key
    skiff.call('ui.showOverlay', { name: 'buoy', file: 'buoy.html', bounds: { x: 0, y: 0, width, height }, hit, float: true, focus: Boolean(renamingTab) }).catch(() => {})
  }
  const moved = JSON.stringify(rects)
  if (moved === movedAt) return
  movedAt = moved
  // The frames move their ears out from under them.
  skiff.call('ui.emit', { name: 'buoy-moved', data: places, focus: false }).catch(() => {})
}

function notice(text) {
  noticeText = text
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    noticeText = ''
    renderPill()
  }, 1500)
  renderPill()
}

/* ---------- dragging: the window moves under the pointer, so only screen positions count ---------- */

// Each pill is pressed, dragged and swiped on its own: a press names the pill, and only that one moves.
function wire(rowEl) {
  rowEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !state) return
    const el = rowEl.parentElement
    const key = el.dataset.key
    press = { id: e.pointerId, key, el, p0: { x: e.screenX, y: e.screenY }, r0: buoyRects(state, places).find((r) => r.key === key), moved: false }
  })
  rowEl.addEventListener('wheel', (e) => {
    e.preventDefault()
    if (e.ctrlKey) return
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rowEl.clientWidth : 1
    const delta = swipe.step(e.timeStamp, e.deltaX * unit, e.deltaY * unit)
    if (!delta) return
    const main = rowEl.firstElementChild
    main.classList.remove('swipe-next', 'swipe-prev')
    void main.offsetWidth
    main.classList.add(delta > 0 ? 'swipe-next' : 'swipe-prev')
  }, { passive: false })
  rowEl.firstElementChild.addEventListener('animationend', (e) => e.currentTarget.classList.remove('swipe-next', 'swipe-prev'))
}
const swipe = spaceSwiper(true)
// On the document, since the first move past the threshold can already be off the pill.
document.addEventListener('pointermove', (e) => {
  if (open || press?.id !== e.pointerId) return
  const dx = e.screenX - press.p0.x
  const dy = e.screenY - press.p0.y
  if (!press.moved) {
    if (Math.hypot(dx, dy) < 4) return
    press.moved = true
    hideTip()
    press.el.setPointerCapture(e.pointerId)
    document.documentElement.classList.add('dragging')
    skiff.call('ui.setDesk', { capture: true }).catch(() => {})
  }
  const { width: W, height: H } = deskSize(state)
  const { width, height } = press.r0
  const vertical = buoyVertical(state)
  const pull = (v, targets) => targets.reduce((best, t) => (Math.abs(t - v) < Math.abs(best - v) ? t : best))
  let x = press.r0.x + dx
  let y = press.r0.y + dy
  const sx = pull(x, vertical ? [GAP, W - GAP - width] : [GAP, (W - width) / 2, W - GAP - width])
  const sy = pull(y, vertical ? [GAP, (H - height) / 2, H - GAP - height] : [GAP, H - GAP - height])
  if (Math.abs(sx - x) <= PULL) x = sx
  if (Math.abs(sy - y) <= PULL) y = sy
  places[press.key] = placeAt(clamp(x, GAP, W - GAP - width), clamp(y, GAP, H - GAP - height), width, height, places[press.key])
  fit()
})
function release(e) {
  if (press?.id !== e.pointerId) return
  const moved = press.moved
  if (moved) {
    document.documentElement.classList.remove('dragging')
    writePlaces(state, places)
    skiff.call('ui.setDesk', { capture: false }).catch(() => {})
    // The click that follows a drag must not also open the card or pick a favorite.
    setTimeout(() => { press = null })
  } else setTimeout(() => { press = null })
}
document.addEventListener('pointerup', release)
document.addEventListener('pointercancel', release)

/* ---------- the tab's name: with hideEars the icon under the pointer names its tab on a label that slides out of the pill ---------- */

// Gaps between icons stay inside the grace, so the label never flickers.
const TIP_GRACE = 80
const TIP_GAP = 6
const TIP_SLIDE = 8
const tip = $('buoy-tip')
let tipTimer

const tipIdle = () => !state?.settings.hideEars || open || closing || pill.classList.contains('morphing') || press?.moved || sizing
const tabIcon = (el) => el.closest?.('.buoy-tab:is([data-tab-id], .buoy-agent), #buoy-back, #buoy-downloads')

function hideTip() {
  clearTimeout(tipTimer)
  tip.classList.remove('on')
}

// Toward the middle of the desk, where a card from the same pill would open, and lined up with the icon.
function showTip(button) {
  clearTimeout(tipTimer)
  if (tipIdle()) return hideTip()
  const owner = button.closest('.buoy-pill')
  const { above, beside } = anchor(state, 0, 0, owner.dataset.key)
  const { width: W, height: H } = deskSize(state)
  const p = owner.getBoundingClientRect()
  const b = button.getBoundingClientRect()
  tip.firstElementChild.textContent = button.dataset.tip || button.getAttribute('aria-label')
  tip.lastElementChild.replaceChildren(...(button.dataset.keys ? button.dataset.keys.split('+').map((key) => h('kbd', { class: key === '`' && 'tick' }, key)) : []))
  const { width, height } = tip.getBoundingClientRect()
  const side = beside === 'right' ? 1 : beside === 'left' ? -1 : 0
  const gap = button.dataset.agentState === 'asking' ? TIP_GAP + 2 : TIP_GAP
  const x = beside ? (side > 0 ? p.right + gap : p.left - gap - width) : b.left + b.width / 2 - width / 2
  const y = beside ? b.top + b.height / 2 - height / 2 : above ? p.top - gap - height : p.bottom + gap
  const fresh = !tip.classList.contains('on')
  tip.style.setProperty('--tip-x', `${-side * TIP_SLIDE}px`)
  tip.style.setProperty('--tip-y', `${beside ? 0 : (above ? 1 : -1) * TIP_SLIDE}px`)
  Object.assign(tip.style, { left: `${Math.round(clamp(x, GAP, W - GAP - width))}px`, top: `${Math.round(clamp(y, GAP, H - GAP - height))}px` })
  if (fresh) void tip.offsetWidth
  tip.classList.add('on')
}

// A redrawn dock replaces the icon under the pointer without saying it left.
function checkTip() {
  if (!tip.classList.contains('on')) return
  if (tipIdle()) return hideTip()
  clearTimeout(tipTimer)
  tipTimer = setTimeout(() => { if (!document.querySelector('.buoy-tab:is([data-tab-id], .buoy-agent):hover, #buoy-back:hover, #buoy-downloads:hover')) hideTip() }, 200)
}

function settleAsking(el) {
  if (!el || el.dataset.agentState !== 'asking' || el.classList.contains('settled')) return
  const from = getComputedStyle(el).transform
  el.classList.add('settled')
  if (!reduced.matches && from && from !== 'none') el.animate([{ transform: from }, { transform: 'translate(0, 0)' }], { duration: 150, easing: 'cubic-bezier(.22, 1, .36, 1)' })
}
function unsettleAsking(el) {
  if (!el || !el.classList.contains('settled') || el.matches(':hover, :focus-visible')) return
  el.classList.remove('settled')
}

document.addEventListener('pointerover', (e) => {
  const button = tabIcon(e.target)
  if (!button) return
  settleAsking(button)
  showTip(button)
})
document.addEventListener('pointerout', (e) => {
  const button = tabIcon(e.target)
  if (!button) return
  if (!button.contains(e.relatedTarget)) unsettleAsking(button)
  clearTimeout(tipTimer)
  tipTimer = setTimeout(hideTip, TIP_GRACE)
})
document.addEventListener('focusin', (e) => settleAsking(tabIcon(e.target)))
document.addEventListener('focusout', (e) => unsettleAsking(tabIcon(e.target)))

wire(row)
addGrips(pill)
$('buoy-main').addEventListener('click', () => { if (!press?.moved) openCard('new') })
$('buoy-back').addEventListener('click', () => { if (!press?.moved) buoyAction('previous') })
$('buoy-downloads').addEventListener('click', () => {
  if (press?.moved) return
  if (open) {
    clearBar()
    grab()
  } else openCard('new')
  toggleDownloads(true)
})
$('update-pill').addEventListener('click', () => { if (!press?.moved) skiff.call('updates.install').catch((error) => notice(error.message || 'Update failed')) })
appearance.addEventListener('change', renderPill)
reduced.addEventListener('change', () => { if (state) fit() })
resizer.observe(row)
// The card's height follows its content, and so does the area that takes clicks.
// A card that grew past the desk's bottom moves up rather than off it.
function keepOnDesk() {
  const { width: W, height: H } = deskSize(state)
  const { height } = cardRect()
  const x = extPanel ? clamp(at.x, GAP, W - GAP - at.width) : at.x
  const y = extPanel ? clamp(at.y, GAP, H - GAP - height) : Math.max(CARD_MARGIN, Math.min(at.y, H - CARD_MARGIN - height))
  if (x === at.x && y === at.y) return
  Object.assign(at, { x, y })
  Object.assign(pill.style, { left: `${x}px`, top: `${y}px` })
  if (extPanel) skiff.call('extensions.movePopup', viewSpot()).catch(() => {})
}
const keeping = new ResizeObserver(() => {
  if (!open || settling) return
  keepOnDesk()
  sync()
})
keeping.observe(card)
keeping.observe(extEl)

/* ---------- the card: the pill grown into the command bar and the panel's content, in the middle of the desk ---------- */

// Offsets of an element from the pill's corner, which the card shares while it is laid out.
const corner = (el) => {
  const a = el.getBoundingClientRect()
  const b = pill.getBoundingClientRect()
  return { left: `${a.x - b.x}px`, top: `${a.y - b.y}px` }
}

// A caller from another app puts Skiff in front first, as the panel did; the card then takes the keyboard.
async function grab() {
  try {
    const { front } = await skiff.call('ui.inFront')
    if (!front) await skiff.call('ui.raise')
    if (open) await skiff.call('ui.showOverlay', { name: 'buoy', file: 'buoy.html', bounds: { x: 0, y: 0, ...deskSize(state) }, hit: [(importer || renamingTab) ? { x: 0, y: 0, ...deskSize(state) } : cardRect()], float: true, focus: true })
  } catch {}
}

function openCard(mode = 'new', { keepSpace = false } = {}) {
  if (open) return
  // A page that has just loaded has not heard the state yet.
  if (!state) return void skiff.call('state.get').then((first) => { state ||= first; openCard(mode, { keepSpace }) }, () => {})
  // Cmd+T / Option+Space opens on the space of whichever tab was last viewed.
  if (!keepSpace && !isPrivateSpace(state, state.activeSpaceId)) {
    const cur = activeTabOf(state)
    if (cur?.spaceId && cur.spaceId !== state.activeSpaceId) {
      state = { ...state, activeSpaceId: cur.spaceId }
      skiff.call('spaces.activate', { id: cur.spaceId }).catch(() => {})
    }
  }
  open = true
  closing = false
  clearTimeout(settling)
  settling = null
  fade?.cancel()
  pill.classList.remove('ext')
  buoyAction('card')
  // The whole desk comes back with the card.
  if (state.deskOnly) skiff.call('ui.setDesk', { only: null }).catch(() => {})
  resetPanel()
  const { width: W, height: H } = deskSize(state)
  const width = sizeCard()
  openBar(mode)
  const height = card.offsetHeight
  at = { x: Math.round((W - width) / 2), y: Math.round((H - height) / 2), width }
  syncAvoid()
  const from = pill.getBoundingClientRect()
  const mark = corner(card.querySelector('.palette-field .buoy-mark'))
  renderPill()
  grab()
  if (reduced.matches) {
    Object.assign(pill.style, { left: `${at.x}px`, top: `${at.y}px`, width: '', height: '' })
    pill.classList.add('open')
    bar.focus()
    Object.assign($('buoy-logo').style, mark)
    fade = pill.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 })
    return
  }
  pill.classList.add('morphing')
  Object.assign(pill.style, { width: `${from.width}px`, height: `${from.height}px` })
  void pill.offsetWidth
  pill.classList.add('open')
  bar.focus()
  Object.assign(pill.style, { left: `${at.x}px`, top: `${at.y}px`, width: `${width}px`, height: `${height}px` })
  Object.assign($('buoy-logo').style, mark)
  settling = setTimeout(arrive, MORPH + 30)
}

// back: the card closes with the keyboard going back to the desk; a blur has lost it to another app, which stays in front.
function closeCard(back = true) {
  if (!open) return
  if (extPanel) {
    extPanel = null
    skiff.call('extensions.closePopup').catch(() => {})
  }
  open = false
  syncAvoid()
  closing = true
  clearTimeout(settling)
  settling = null
  bar.blur()
  const r = buoyRects(state, places).find((p) => p.key === activeKey())
  const done = () => {
    closing = false
    pill.classList.remove('morphing', 'open', 'ext')
    Object.assign(pill.style, { left: `${r.x}px`, top: `${r.y}px`, width: '', height: '' })
    $('buoy-logo').removeAttribute('style')
  }
  if (reduced.matches) {
    fade = pill.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 90 })
    fade.onfinish = () => {
      done()
      fade = pill.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 110 })
    }
  } else {
    Object.assign(pill.style, { width: `${pill.offsetWidth}px`, height: `${pill.offsetHeight}px` })
    pill.classList.add('morphing')
    void pill.offsetWidth
    pill.classList.remove('open')
    Object.assign(pill.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` })
    $('buoy-logo').removeAttribute('style')
    settling = setTimeout(() => {
      settling = null
      done()
    }, MORPH + 30)
  }
  renderPill()
  sync()
  skiff.call(back ? 'ui.raise' : 'ui.focusPage').catch(() => {})
}

// The width the command bar's card has on this desk.
function sizeCard() {
  const { width: W, height: H } = deskSize(state)
  const width = Math.min(CARD_WIDTH, W - 2 * GAP)
  document.documentElement.style.setProperty('--card-width', `${width}px`)
  document.documentElement.style.setProperty('--card-max', `${H - 2 * CARD_MARGIN}px`)
  return width
}

// The card changes what it holds (change() returns the place and size it has then) inside the one box that moves and resizes to it.
function morph(change) {
  const from = pill.getBoundingClientRect()
  clearTimeout(settling)
  settling = null
  fade?.cancel()
  if (reduced.matches) {
    const to = change()
    Object.assign(pill.style, { left: `${to.x}px`, top: `${to.y}px`, width: '', height: '' })
    fade = pill.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 })
    return
  }
  Object.assign(pill.style, { left: `${from.x}px`, top: `${from.y}px`, width: `${from.width}px`, height: `${from.height}px` })
  pill.classList.add('morphing')
  void pill.offsetWidth
  const to = change()
  Object.assign(pill.style, { left: `${to.x}px`, top: `${to.y}px`, width: `${to.width}px`, height: `${to.height}px` })
  settling = setTimeout(arrive, MORPH + 30)
}

function arrive() {
  clearTimeout(settling)
  settling = null
  pill.classList.remove('morphing')
  Object.assign(pill.style, { width: '', height: '' })
  keepOnDesk()
  sync()
}

/* ---------- the extension panel ---------- */

const viewSpot = () => ({ x: at.x + EXT_PAD, y: at.y + EXT_HEAD })

// Asks for the popup where the panel was last put, else where the card is, else the middle; the panel itself shows when the main process says the popup is there.
function openExtension(id) {
  if (!state) return
  const { width: W, height: H } = deskSize(state)
  const from = readStore('extension-panel') || (open && at) || { x: (W - POPUP_SIZE.width) / 2, y: (H - POPUP_SIZE.height) / 2 }
  const width = Math.min(POPUP_SIZE.width, W - 2 * GAP - 2 * EXT_PAD)
  const height = Math.min(POPUP_SIZE.height, H - 2 * CARD_MARGIN - EXT_HEAD - EXT_PAD)
  skiff.call('extensions.popup', { id, bounds: { x: Math.round(from.x) + EXT_PAD, y: Math.round(from.y) + EXT_HEAD, width, height } }).catch((error) => notice(error.message || 'That panel could not open.'))
}

// The popup is there, or has a new size: the card becomes its panel, or the panel follows the size at once.
function showExtension({ id, bounds: b }) {
  if (!state) return
  const was = extPanel
  if (!open) openCard('new')
  if (!open) return
  if (was && settling) arrive()
  const { width: W, height: H } = deskSize(state)
  const width = b.width + 2 * EXT_PAD
  const height = EXT_HEAD + b.height + EXT_PAD
  // Only a popup that has just opened says where it goes; later the panel is where it was put.
  if (!was) extWant = { x: b.x - EXT_PAD, y: b.y - EXT_HEAD }
  const entry = ui.extensions.find((e) => e.id === id)
  extPanel = { id, width: b.width, height: b.height }
  $('ext-name').textContent = entry?.name || 'Extension'
  $('ext-icon').replaceChildren(extensionMark(entry || { name: '' }))
  at = { x: clamp(extWant.x, GAP, W - GAP - width), y: clamp(extWant.y, GAP, H - GAP - height), width }
  const layout = () => {
    pill.classList.add('ext')
    document.documentElement.style.setProperty('--card-width', `${width}px`)
    Object.assign($('ext-body').style, { width: `${b.width}px`, height: `${b.height}px` })
    syncAvoid()
    return { x: at.x, y: at.y, width, height }
  }
  if (was) {
    layout()
    Object.assign(pill.style, { left: `${at.x}px`, top: `${at.y}px` })
  } else morph(layout)
  if (at.x + EXT_PAD !== b.x || at.y + EXT_HEAD !== b.y) skiff.call('extensions.movePopup', viewSpot()).catch(() => {})
}

// The panel turns back into the command bar, in the middle of the desk; the popup closes.
function backToBar(mode = 'new') {
  if (!extPanel) return
  extPanel = null
  skiff.call('extensions.closePopup').catch(() => {})
  grab()
  morph(() => {
    pill.classList.remove('ext')
    const { width: W, height: H } = deskSize(state)
    const width = sizeCard()
    resetPanel()
    openBar(mode)
    const height = card.offsetHeight
    at = { x: Math.round((W - width) / 2), y: Math.round((H - height) / 2), width }
    Object.assign($('buoy-logo').style, corner(card.querySelector('.palette-field .buoy-mark')))
    syncAvoid()
    return { x: at.x, y: at.y, width, height }
  })
}

$('ext-back').addEventListener('click', () => backToBar())
$('ext-close').addEventListener('click', () => closeCard())
// The header moves the panel and the popup's view with it; each move asks the main process for the view, never for the whole overlay.
$('ext-head').addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !extPanel || e.target.closest('button')) return
  extDrag = { id: e.pointerId, p0: { x: e.screenX, y: e.screenY }, at0: { x: at.x, y: at.y } }
  e.currentTarget.setPointerCapture(e.pointerId)
  document.documentElement.classList.add('dragging')
  skiff.call('ui.setDesk', { capture: true }).catch(() => {})
})
document.addEventListener('pointermove', (e) => {
  if (extDrag?.id !== e.pointerId) return
  const { width: W, height: H } = deskSize(state)
  at.x = clamp(extDrag.at0.x + e.screenX - extDrag.p0.x, GAP, W - GAP - at.width)
  at.y = clamp(extDrag.at0.y + e.screenY - extDrag.p0.y, GAP, H - GAP - cardRect().height)
  Object.assign(pill.style, { left: `${at.x}px`, top: `${at.y}px` })
  skiff.call('extensions.movePopup', viewSpot()).catch(() => {})
})
function endExtDrag(e) {
  if (extDrag?.id !== e.pointerId) return
  extDrag = null
  document.documentElement.classList.remove('dragging')
  extWant = { x: at.x, y: at.y }
  writeStore('extension-panel', extWant)
  skiff.call('ui.setDesk', { capture: false }).catch(() => {})
  sync()
}
document.addEventListener('pointerup', endExtDrag)
document.addEventListener('pointercancel', endExtDrag)
skiff.on('extension-panel', (data) => {
  if (data) return showExtension(data)
  if (extPanel) closeCard(false)
})
// Cmd+Shift+U: the first extension with a popup.
skiff.on('extension-popup', () => {
  skiff.call('extensions.list').then((list) => {
    const entry = (list || []).find((e) => e.popup)
    if (entry) openExtension(entry.id)
    else notice('No extension has a panel.')
  }).catch(() => {})
})

// Cmd+T, Cmd+S and the pill itself open and close the card; the other keys open it in their own mode, or move a card that is open to it.
const toggle = () => (!open ? openCard('new') : extPanel ? backToBar() : closeCard())
function reveal(mode) {
  if (!open) return openCard(mode)
  if (extPanel) return backToBar(mode)
  grab()
  if (mode === 'ask') return ask.on ? bar.focus() : enterAsk()
  openBar(mode)
}
skiff.on('new-tab', toggle)
skiff.on('toggle-sidebar', toggle)
skiff.on('focus-address', () => reveal('edit'))
skiff.on('ask-agent', () => reveal('ask'))
// Exposé and the tab list take over the desk.
skiff.on('expose', (data) => {
  if (data?.forwarded || data?.close) return
  closeCard(false)
})
// Anywhere else a press or the keyboard going elsewhere closes it; the keyboard coming back within a moment is not leaving.
document.addEventListener('pointerdown', (e) => {
  if (open && !extPanel && !renamingTab && !e.target.closest('#buoy')) closeCard()
})
addEventListener('focus', () => { focusedAt = performance.now() })
addEventListener('blur', () => {
  const lost = performance.now()
  clearTimeout(blurred)
  blurred = setTimeout(() => {
    if (open && !extPanel && focusedAt < lost) closeCard(false)
  }, 80)
})

skiff.on('buoy-state', (data) => {
  list = data?.list || null
  listOf = data?.of || null
  renderPill()
})
skiff.on('buoy-notice', (data) => { if (data?.text) notice(String(data.text)) })
// A window dragged over the Buoy is hidden when it is let go there.
skiff.on('desk-guides', (data) => {
  const over = data?.overBuoy || null
  if (over === hiding) return
  hiding = over
  renderPill()
})
skiff.on('state', (next) => {
  const moved = open && state && state.activeSpaceId !== next.activeSpaceId
  const was = moved && (activeTab()?.url || '')
  state = next
  renderPill()
  if (open) renderPanel()
  if (extPanel) keepOnDesk()
  if (moved) redrawPalette(was)
})
skiff.call('state.get').then((first) => {
  state ||= first
  renderPill()
}).catch(() => {
  $('buoy-name').textContent = 'Skiff'
  showError('Skiff could not load your spaces. Reload the shell or restart Skiff to try again.')
})
