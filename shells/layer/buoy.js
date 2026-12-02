'use strict'

// The Buoy: the space, then the tabs themselves as icons (this space's favorites and open tabs, then every other space's tabs after a hairline and a dot in that space's colour), drawn in a floating window as big as the desk that it moves itself, above other apps.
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
const CARD_WIDTH = 560
// How long the space's name shows after a switch.
const NAME_SHOWN = 1500
// The card keeps this far from the desk's edges.
const CARD_MARGIN = 40
// The pill's growth and its way back; the card's content fades in over the last part and out over the first.
const MORPH = 280
const reduced = matchMedia('(prefers-reduced-motion: reduce)')

let state = null
let place = readStore('buoy')
let list = false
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
let hiding = false
let noticeText = ''
let noticeTimer
let press = null
let dockKey = ''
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

function renderPill() {
  if (!state) return
  const space = paintSpace(state)
  const note = hiding ? 'Drop to hide' : noticeText
  if (named !== space.id) {
    if (named) {
      nameShown = true
      clearTimeout(nameTimer)
      nameTimer = setTimeout(() => {
        nameShown = false
        renderPill()
      }, NAME_SHOWN)
    }
    named = space.id
  }
  // Set while hidden too: specs wait on it as the sign that the state has loaded.
  $('buoy-name').textContent = space.name
  $('buoy-name').hidden = !nameShown
  $('buoy-notice').textContent = note
  $('buoy-notice').hidden = !note
  $('buoy-main').setAttribute('aria-label', `${space.name}. Open the command bar`)
  $('buoy-main').setAttribute('aria-expanded', String(open))
  const update = state.update?.status === 'ready' ? `Restart to update to Skiff ${state.update.version}` : ''
  $('update-pill').hidden = !update
  $('update-pill').title = update
  $('update-pill').setAttribute('aria-label', update)
  pill.classList.toggle('drop', hiding)
  const vertical = buoyVertical(state)
  if (vertical !== facing) turn(vertical)
  renderDock(space, `${nameShown}|${space.name}|${note}|${update}|${vertical}`)
  $('buoy-more')?.setAttribute('aria-expanded', String(list))
  fit()
}

const AGENT_WORDS = { working: 'working', idle: 'idle', done: 'done', asking: 'asks for this tab' }
const agentStateOf = (tab) => (tab.agentRequest ? 'asking' : tab.agentState || 'idle')

// The one mark an icon carries: the agent's state, else the speaker, else the unread dot (the page's own notice counts too).
function dockMark(tab) {
  if (agentNameOf(tab)) {
    const phase = agentStateOf(tab)
    return h('span', { class: 'agent-dot', 'data-state': phase, 'data-unseen': phase === 'done' && tab.agentUnseen, 'aria-hidden': 'true' })
  }
  return speaker(tab) || (tab.bucket === 'unread' || siteNotice(tab) ? h('span', { class: 'buoy-unread', 'aria-hidden': 'true' }) : null)
}

function dockLabel(tab, by = tab) {
  const name = agentNameOf(by)
  const notice = siteNotice(tab)
  return `${tab.title || tab.url}${name ? `, ${name} ${AGENT_WORDS[agentStateOf(by)]}` : ''}${notice ? `, ${notice} unread` : ''}`
}

// Most urgent first: asking, working, idle, done and unseen, done.
const riderRank = (t) => ({ asking: 0, working: 1, idle: 2 })[agentStateOf(t)] ?? (t.agentUnseen ? 3 : 4)

// The space's favorites and open tabs, then each other space's tabs behind its colour dot, as icons; what does not fit folds into a +N that opens the tab list.
// An agent tab on the host of exactly one favorite of its space rides on that favorite's icon instead of having its own.
// Folded first: other spaces' tabs without an agent, then open tabs of this space without an agent, then favorites that are not open, then the rest, each from the last backwards.
function renderDock(space, extra) {
  const active = state.activeTabBySpace[space.id]
  const vertical = buoyVertical(state)
  const limit = Math.floor(deskSize(state)[vertical ? 'height' : 'width'] * DOCK_SHARE)
  const mine = visibleTabs(state, space.id)
  const favs = mine.filter((t) => t.favorite)
  const tabs = mine.filter((t) => !t.favorite && !t.userPeek && (isPlain(t) || isOpen(t)))
  const carrier = new Map(tabs.flatMap((t) => {
    const host = hostOf(t.url)
    const same = agentMarked(t) && host ? favs.filter((f) => hostOf(f.url) === host) : []
    return same.length === 1 ? [[t, same[0]]] : []
  }))
  const item = (group) => (tab) => ({ tab, group, riders: group === 0 ? tabs.filter((t) => carrier.get(t) === tab).sort((a, b) => riderRank(a) - riderRank(b)) : [] })
  const others = state.spaces.filter((s) => s.id !== space.id)
  const items = [
    ...favs.map(item(0)),
    ...tabs.filter((t) => !carrier.has(t)).map(item(1)),
    ...others.flatMap((s, i) => visibleTabs(state, s.id)
      .filter((t) => agentMarked(t) || (!t.userPeek && (isPlain(t) || isOpen(t))))
      .map((t) => ({ ...item(2 + i)(t), space: s })))
  ]
  const spaceOf = (it) => (it.space ? [it.space.id, it.space.name, it.space.color] : null)
  const key = JSON.stringify([items.map((it) => { const { tab: t, group, riders } = it; return [group, spaceOf(it), t.id, t.title, t.url, t.favicon, isOpen(t), Boolean(t.protections?.audible), agentNameOf(t), agentStateOf(t), t.agentUnseen, t.bucket === 'unread', siteNotice(t), riders.map((r) => [r.id, agentNameOf(r), agentStateOf(r), r.agentUnseen])] }), active, limit, extra])
  if (key === dockKey) return
  dockKey = key
  const quiet = (it) => !agentNameOf(it.tab) && it.tab.id !== active && !siteNotice(it.tab)
  const away = items.filter((it) => it.space && quiet(it))
  const first = items.filter((it) => it.group === 1 && quiet(it))
  const second = items.filter((it) => it.group === 0 && !isOpen(it.tab) && !it.riders.length)
  const folding = [...away.reverse(), ...first.reverse(), ...second.reverse(), ...items.filter((it) => !away.includes(it) && !first.includes(it) && !second.includes(it)).reverse()]
  const button = ({ tab, group, riders, space: from }) => {
    const rider = riders[0]
    const label = `${dockLabel(tab, rider)}${from ? `, in ${from.name}` : ''}`
    const bring = Boolean(rider)
    const working = agentNameOf(rider || tab) && agentStateOf(rider || tab) === 'working'
    const current = tab.id === active || riders.some((r) => r.id === active)
    return h('button', {
      class: `buoy-tab${group === 0 ? ' buoy-fav' : ''}${group === 0 && !isOpen(tab) && !rider ? ' closed' : ''}${current ? ' current' : ''}${working ? ' agent-working' : ''}`, type: 'button', 'data-tab-id': tab.id, 'data-agent-tab-id': rider?.id, title: label, 'aria-label': label, 'aria-current': current ? 'true' : null,
      onclick: () => { if (!press?.moved) buoyAction(group === 0 && !bring ? 'favorite' : 'pick', { id: bring ? rider.id : tab.id }) }
    }, favicon(tab), dockMark(rider || tab))
  }
  const icons = new Map(items.map((it) => [it, button(it)]))
  const more = (n) => h('button', { id: 'buoy-more', class: 'buoy-tab', type: 'button', title: `${n} more tabs. Show the tab list`, 'aria-label': `${n} more tabs. Show the tab list`, 'aria-haspopup': 'dialog', onclick: () => { if (!press?.moved) buoyAction('tabs') } }, `+${n}`)
  const box = $('buoy-dock')
  const draw = (folded) => {
    const gone = new Set(folding.slice(0, folded))
    const parts = []
    for (const group of [0, 1, ...others.map((s, i) => 2 + i)]) {
      const shown = items.filter((it) => it.group === group && !gone.has(it))
      if (!shown.length) continue
      if (parts.length) parts.push(h('span', { class: 'buoy-sep', 'aria-hidden': 'true' }))
      if (group >= 2) {
        const marker = h('span', { class: 'buoy-space', 'aria-hidden': 'true' })
        marker.style.setProperty('background', shown[0].space.color)
        parts.push(marker)
      }
      parts.push(...shown.map((it) => icons.get(it)))
    }
    if (folded) parts.push(more(folded))
    box.hidden = !parts.length
    box.replaceChildren(...parts)
  }
  let folded = 0
  draw(folded)
  while (folded < folding.length && (vertical ? row.offsetHeight : row.offsetWidth) > limit) draw(++folded)
}

// The pill turns as a whole: it keeps the sides it was nearest to, now laid out the other way.
function turn(vertical) {
  const first = facing === null
  facing = vertical
  pill.classList.toggle('vertical', vertical)
  if (first || !place) return
  const r = buoyRect(state, place)
  place = placeAt(r.x, r.y, r.width, r.height)
  writeStore('buoy', place)
}

// Remembered against the nearest sides, so a smaller desk keeps the Buoy in its corner; centred only along the way it runs. The size is kept for the direction it was measured in.
function placeAt(x, y, width, height) {
  const { width: W, height: H } = deskSize(state)
  const vertical = buoyVertical(state)
  const centredX = !vertical && Math.abs(x - (W - width) / 2) < 1
  const centredY = vertical && Math.abs(y - (H - height) / 2) < 1
  const left = x + width / 2 < W / 2
  const top = y + height / 2 < H / 2
  return {
    ax: centredX ? 'c' : left ? 'l' : 'r', x: centredX ? 0 : left ? x : W - x - width,
    ay: centredY ? 'c' : top ? 't' : 'b', y: centredY ? 0 : top ? y : H - y - height,
    width: vertical ? place?.width : width, height: vertical ? height : place?.height
  }
}

// The window covers the desk and only the pill, or the open card, takes clicks, so what lies around it stays clickable.
let shownAt = ''
let movedAt = ''
function fit() {
  const vertical = buoyVertical(state)
  const size = Math.ceil(vertical ? row.offsetHeight : row.offsetWidth)
  const along = vertical ? 'height' : 'width'
  if (!place) place = { ax: 'l', x: 12, ay: 'b', y: GAP, [along]: size }
  if (place[along] !== size) {
    place = { ...place, [along]: size }
    if (!press?.moved) writeStore('buoy', place)
  }
  const r = buoyRect(state, place)
  pill.classList.toggle('right-half', r.x + r.width / 2 >= deskSize(state).width / 2)
  if (!open && !closing) Object.assign(pill.style, { left: `${r.x}px`, top: `${r.y}px` })
  sync(r)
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
function sync(r = buoyRect(state, place)) {
  const { width, height } = deskSize(state)
  syncAvoid()
  // The import dialog is modal over the whole desk.
  const hit = [open ? (importer ? { x: 0, y: 0, width, height } : cardRect()) : r]
  const key = JSON.stringify([width, height, hit])
  if (key !== shownAt) {
    shownAt = key
    skiff.call('ui.showOverlay', { name: 'buoy', file: 'buoy.html', bounds: { x: 0, y: 0, width, height }, hit, float: true, focus: false }).catch(() => {})
  }
  const moved = JSON.stringify(r)
  if (moved === movedAt) return
  movedAt = moved
  // The frames move their ears out from under it.
  skiff.call('ui.emit', { name: 'buoy-moved', data: place, focus: false }).catch(() => {})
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

row.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !state) return
  press = { id: e.pointerId, p0: { x: e.screenX, y: e.screenY }, r0: buoyRect(state, place), moved: false }
})
// On the document, since the first move past the threshold can already be off the pill.
document.addEventListener('pointermove', (e) => {
  if (open || press?.id !== e.pointerId) return
  const dx = e.screenX - press.p0.x
  const dy = e.screenY - press.p0.y
  if (!press.moved) {
    if (Math.hypot(dx, dy) < 4) return
    press.moved = true
    pill.setPointerCapture(e.pointerId)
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
  place = placeAt(clamp(x, GAP, W - GAP - width), clamp(y, GAP, H - GAP - height), width, height)
  fit()
})
function release(e) {
  if (press?.id !== e.pointerId) return
  const moved = press.moved
  if (moved) {
    document.documentElement.classList.remove('dragging')
    writeStore('buoy', place)
    skiff.call('ui.setDesk', { capture: false }).catch(() => {})
    // The click that follows a drag must not also open the card or pick a favorite.
    setTimeout(() => { press = null })
  } else setTimeout(() => { press = null })
}
document.addEventListener('pointerup', release)
document.addEventListener('pointercancel', release)

$('buoy-main').addEventListener('click', () => { if (!press?.moved) openCard('new') })
$('update-pill').addEventListener('click', () => { if (!press?.moved) skiff.call('updates.install').catch((error) => notice(error.message || 'Update failed')) })
appearance.addEventListener('change', renderPill)

const swipe = spaceSwiper(true)
row.addEventListener('wheel', (e) => {
  e.preventDefault()
  if (e.ctrlKey) return
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? row.clientWidth : 1
  const delta = swipe.step(e.timeStamp, e.deltaX * unit, e.deltaY * unit)
  if (!delta) return
  const main = $('buoy-main')
  main.classList.remove('swipe-next', 'swipe-prev')
  void main.offsetWidth
  main.classList.add(delta > 0 ? 'swipe-next' : 'swipe-prev')
}, { passive: false })
$('buoy-main').addEventListener('animationend', (e) => e.currentTarget.classList.remove('swipe-next', 'swipe-prev'))
new ResizeObserver(() => { if (state && !open) fit() }).observe(row)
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
    if (open) await skiff.call('ui.showOverlay', { name: 'buoy', file: 'buoy.html', bounds: { x: 0, y: 0, ...deskSize(state) }, hit: [importer ? { x: 0, y: 0, ...deskSize(state) } : cardRect()], float: true, focus: true })
  } catch {}
}

function openCard(mode = 'new') {
  if (open) return
  // A page that has just loaded has not heard the state yet.
  if (!state) return void skiff.call('state.get').then((first) => { state ||= first; openCard(mode) }, () => {})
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
  const dot = corner(card.querySelector('.palette-field .space-dot'))
  renderPill()
  grab()
  if (reduced.matches) {
    Object.assign(pill.style, { left: `${at.x}px`, top: `${at.y}px`, width: '', height: '' })
    pill.classList.add('open')
    bar.focus()
    Object.assign($('buoy-dot').style, dot)
    fade = pill.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 })
    return
  }
  pill.classList.add('morphing')
  Object.assign(pill.style, { width: `${from.width}px`, height: `${from.height}px` })
  void pill.offsetWidth
  pill.classList.add('open')
  bar.focus()
  Object.assign(pill.style, { left: `${at.x}px`, top: `${at.y}px`, width: `${width}px`, height: `${height}px` })
  Object.assign($('buoy-dot').style, dot)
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
  const r = buoyRect(state, place)
  const done = () => {
    closing = false
    pill.classList.remove('morphing', 'open', 'ext')
    Object.assign(pill.style, { left: `${r.x}px`, top: `${r.y}px`, width: '', height: '' })
    $('buoy-dot').removeAttribute('style')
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
    $('buoy-dot').removeAttribute('style')
    settling = setTimeout(() => {
      settling = null
      done()
    }, MORPH + 30)
  }
  renderPill()
  sync(r)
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
    Object.assign($('buoy-dot').style, corner(card.querySelector('.palette-field .space-dot')))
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
  if (open && !extPanel && !e.target.closest('#buoy')) closeCard()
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
  list = Boolean(data?.list)
  renderPill()
})
skiff.on('buoy-notice', (data) => { if (data?.text) notice(String(data.text)) })
// A window dragged over the Buoy is hidden when it is let go there.
skiff.on('desk-guides', (data) => {
  if (Boolean(data?.overBuoy) === hiding) return
  hiding = Boolean(data?.overBuoy)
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
