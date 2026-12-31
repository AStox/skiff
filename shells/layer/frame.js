'use strict'

// One per desk window, lying right under its page: the ear, the border ring, the shadow and the resize handles.
const $ = (id) => document.getElementById(id)
const id = new URLSearchParams(location.search).get('tab')
// The insets shell.json gives this view around its page; the ear stands in the top one. With hideEars the top is as thin as the bottom (the core's frameInsets) and its strip moves the window.
const IN = { top: 30, right: 12, bottom: 12, left: 12 }
// Windows snap and tile as their page plus the ear above it; TOP is the least a page's top may be from the desk's.
let EAR = 26
let TOP = 26
let earsHidden = false
const MAGNET = 8
const EDGE = 18
const CORNER = 90
const MIN = { w: 340, h: 200 }
// A pinch commits once the wheel stream has been quiet this long.
const PINCH_SETTLE = 150

let state = null
let gesture = null
let pinch = null
let painted = ''
// Another window mid-drag or resize, as it last said where it is.
let moving = null
// This window's ear, relative to its page: {dx, width, room} or null when nothing of its top edge shows.
let ear = null
// Where this frame takes clicks, as last told to the core; the rest of it is clear and passes them to whatever is below.
let sentHit = ''
// Wide enough for the hide and close buttons beside the favicon.
const EAR_BUTTONS = 74

const call = (method, params) => skiff.call(method, params).catch(() => {})
const mine = () => state && deskWindows(state).find((w) => w.tab.id === id)
const frameOf = (p) => ({ x: p.x, y: p.y - EAR, w: p.width, h: p.height + EAR })
const pageOf = (f) => ({ x: Math.round(f.x), y: Math.round(f.y + EAR), width: Math.round(f.w), height: Math.round(f.h - EAR) })
const desk = () => { const { width, height } = deskSize(state); return { x: 0, y: 0, w: width, h: height } }
const root = document.documentElement
const sameRect = (a, b) => ['x', 'y', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) < 2)
// What a press on a resize piece does; with no ear the straight top edge moves the window instead.
const kindOf = (el) => {
  const edge = el?.closest('.rz')?.dataset.edge
  return earsHidden && edge === 'n' ? 'move' : edge
}

function fitEars() {
  const hide = Boolean(state.settings.hideEars)
  if (hide === earsHidden) return
  earsHidden = hide
  root.classList.toggle('hide-ears', hide)
  IN.top = hide ? IN.bottom : 30
  EAR = hide ? 0 : 26
  TOP = hide ? IN.top : 26
  notches = []
  drawGrips()
}

// In Nest and Dolls a window inside another has no grips (the layout places it) and, with a rim, a frame the rim's size: the rim fills it and the ring stands round the page inside.
// A covered window, hidden under the one in front of it, draws nothing but its rim, if it has one.
function fitNest(d) {
  root.classList.toggle('nested', Boolean(d?.nested))
  root.classList.toggle('rimmed', Boolean(d?.rim))
  root.classList.toggle('covered', Boolean(d?.covered))
  root.classList.toggle('side-left', d?.side === 'left')
  root.classList.toggle('side-top', d?.side === 'top')
  if (!d?.rim) return
  root.style.setProperty('--nest-depth', String(d.depth || 0))
  root.style.setProperty('--page-l', `${d.x - d.rim.x}px`)
  root.style.setProperty('--page-t', `${d.y - d.rim.y}px`)
  root.style.setProperty('--page-r', `${d.rim.x + d.rim.width - d.x - d.width}px`)
  root.style.setProperty('--page-b', `${d.rim.y + d.rim.height - d.y - d.height}px`)
  reportHit()
}

function render() {
  const w = mine()
  const tab = w?.tab || state?.tabs.find((t) => t.id === id)
  if (!tab) return
  fitEars()
  // A window wears its own space's colour, whichever space is active.
  paintSpace(state, tab.spaceId)
  document.documentElement.classList.toggle('active', Boolean(w?.active))
  document.documentElement.classList.toggle('tiled', Boolean(tab.desk?.tiled))
  fitNest(tab.desk)
  const title = earTitle(tab)
  const host = earHost(tab)
  const key = JSON.stringify([title, tab.favicon, tab.url, agentNameOf(tab), tab.agentState, Boolean(tab.agentRequest)])
  if (key !== painted) {
    painted = key
    $('ear').title = host ? tab.url : title
    $('ear').setAttribute('aria-label', title)
    $('ear-fav').replaceChildren(...[favicon(tab), agentDot(tab)].filter(Boolean))
    $('ear-title').textContent = title
    $('ear-host').textContent = host
    $('ear-hide').setAttribute('aria-label', `Hide ${title}`)
    $('ear-close').setAttribute('aria-label', `Close ${title}`)
  }
  drawOffer()
  placeEar()
}

/* ---------- the ear: as far left on the top edge as it can be and still be seen ---------- */

// Every frame works out every ear from the same state, so they agree without talking.
function placeEar() {
  // A window being moved keeps its ear where it was on it.
  if (!state || gesture?.kind === 'move' || earsHidden) return
  const list = deskWindows(state)
  const me = list.findIndex((w) => w.tab.id === id)
  if (me < 0) return
  const wins = list.map((w) => {
    const own = w.tab.id === id && (gesture?.rect || pinch?.rect)
    const live = own || (moving?.id === w.tab.id && moving)
    const rect = live ? { x: live.x, y: live.y, width: live.width, height: live.height } : w.rect
    const entry = { id: w.tab.id, rect, natural: earNatural(w.tab), after: offerReserve(w.tab), rank: state.tabs.indexOf(w.tab) }
    if (!own && live && 'ear' in live) entry.slot = live.ear && { x: rect.x + live.ear.dx, width: live.ear.width, room: live.ear.room }
    return entry
  })
  const slots = earLayout(wins, buoyRects(state), deskSize(state).width)
  const r = wins[me].rect
  const s = slots[id]
  ear = s && { dx: s.x - r.x, width: s.width, room: s.room }
  root.classList.toggle('earless', !ear)
  drawGrips(wins.flatMap((w, i) => i === me || !slots[w.id] ? [] : [{ x: Math.round(slots[w.id].x - r.x + IN.left), y: Math.round(w.rect.y - EAR_HEIGHT - r.y + IN.top), width: Math.round(slots[w.id].width), height: EAR_HEIGHT }]))
  if (!ear) return
  const el = $('ear')
  Object.assign(el.style, { left: `${IN.left + ear.dx}px`, width: `${ear.width}px` })
  el.style.setProperty('--ear-room', `${Math.min(EAR_MAX, ear.room)}px`)
  el.classList.toggle('narrow', ear.width < wins[me].natural && ear.width < EAR_MIN + 24)
  el.classList.toggle('cramped', ear.room < EAR_BUTTONS)
  // The first place is taken at once; later ones glide.
  if (!root.classList.contains('settled')) requestAnimationFrame(() => root.classList.add('settled'))
  placeOffer()
  reportHit()
}

/* ---------- the resize zone: edges 12px deep and 22px corner squares, drawn, giving way to other windows' ears ---------- */

const BAND = 12
const SQUARE = 22
// What stays of an edge zone against the page where an ear stands over it.
const THIN = 4
let notches = []
let gripKey = ''

const meet = (a, b) => {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x, height: Math.min(a.y + a.height, b.y + b.height) - y }
}

// a without b: up to four rectangles, cut across a's long side first so an edge stays whole away from b; a itself when they do not overlap.
function cut(a, b) {
  const o = meet(a, b)
  if (o.width <= 0 || o.height <= 0) return [a]
  const ox = o.x + o.width
  const oy = o.y + o.height
  const ax = a.x + a.width
  const ay = a.y + a.height
  return (a.height > a.width
    ? [{ ...a, height: o.y - a.y }, { ...a, y: oy, height: ay - oy }, { ...a, y: o.y, width: o.x - a.x, height: o.height }, { ...a, x: ox, y: o.y, width: ax - ox, height: o.height }]
    : [{ ...a, width: o.x - a.x }, { ...a, x: ox, width: ax - ox }, { ...a, x: o.x, width: o.width, height: o.y - a.y }, { ...a, x: o.x, y: oy, width: o.width, height: ay - oy }]
  ).filter((p) => p.width > 0 && p.height > 0)
}

function pieces() {
  const W = innerWidth
  const H = innerHeight
  const top = IN.top - BAND
  // limit: the part of an ear that may cut the zone; none for a corner, which gives way whole.
  const zone = (edge, x, y, width, height, limit) => ({ edge, x, y, width, height, limit })
  return [
    zone('n', SQUARE, top, W - 2 * SQUARE, BAND, { x: 0, y: 0, width: W, height: IN.top - THIN }),
    zone('s', SQUARE, H - BAND, W - 2 * SQUARE, BAND, { x: 0, y: H - IN.bottom + THIN, width: W, height: H }),
    zone('e', W - BAND, top + SQUARE, BAND, H - top - 2 * SQUARE, { x: W - IN.right + THIN, y: 0, width: W, height: H }),
    zone('w', 0, top + SQUARE, BAND, H - top - 2 * SQUARE, { x: 0, y: 0, width: IN.left - THIN, height: H }),
    zone('nw', 0, top, SQUARE, SQUARE),
    zone('ne', W - SQUARE, top, SQUARE, SQUARE),
    zone('sw', 0, H - SQUARE, SQUARE, SQUARE),
    zone('se', W - SQUARE, H - SQUARE, SQUARE, SQUARE)
  ].flatMap((z) => notches.reduce((rest, n) => rest.flatMap((p) => cut(p, z.limit ? meet(n, z.limit) : n)), [z]))
}

// next: where other windows' ears stand, in this view's pixels.
function drawGrips(next = notches) {
  notches = next
  const list = pieces()
  const key = JSON.stringify(list.map((p) => [p.edge, p.x, p.y, p.width, p.height]))
  if (key === gripKey) return
  gripKey = key
  $('grips').replaceChildren(...list.map((p) => {
    const el = document.createElement('div')
    el.className = 'rz'
    el.dataset.edge = p.edge
    Object.assign(el.style, { left: `${p.x}px`, top: `${p.y}px`, width: `${p.width}px`, height: `${p.height}px` })
    return el
  }))
  relight()
  reportHit()
}
drawGrips()
addEventListener('resize', () => drawGrips())

function reportHit() {
  const hit = [...document.querySelectorAll('#ear, #offer, .rz, #agent:not([hidden]), #nest')].map((el) => el.getBoundingClientRect()).filter((r) => r.width && r.height).map(({ x, y, width, height }) => ({ x, y, width, height }))
  const key = JSON.stringify(hit)
  if (key === sentHit) return
  sentHit = key
  call('ui.setFrame', { id, hit })
}
const hitWatch = new ResizeObserver(reportHit)
hitWatch.observe($('ear'))
hitWatch.observe($('offer'))
addEventListener('resize', reportHit)
document.addEventListener('transitionend', reportHit)

/* ---------- the offer: do the other thing with what the bar was given, for a few seconds beside the ear ---------- */

// Hovering holds it: offerPaused is the time held so far, offerHeld when the pointer went onto it (0 when off).
let offerKey = ''
let offerPaused = 0
let offerHeld = 0
let offerDismissed = false
let offerTimer = 0
let reserveTimer = 0
const offerWidths = new Map()
const textWidth = (text) => {
  const measure = $('ear-measure')
  measure.textContent = text
  return Math.ceil(measure.getBoundingClientRect().width)
}

// Room the other ears leave beside this tab's, from the clock alone so every frame agrees, whether or not it was dismissed here.
function offerReserve(tab) {
  const label = offerLabel(state, tab)
  if (!label || offerLeft(tab) <= 0) return 0
  let width = offerWidths.get(label)
  if (width === undefined) offerWidths.set(label, width = textWidth(label) + 31)
  return width + 6
}

// Every frame re-places its ear when any pill's time runs out.
function reserveEnds() {
  clearTimeout(reserveTimer)
  const ends = state.tabs.filter((t) => t.intent).map((t) => offerLeft(t)).filter((ms) => ms > 0)
  if (ends.length) reserveTimer = setTimeout(placeEar, Math.min(...ends) + 30)
}

function drawOffer() {
  clearTimeout(offerTimer)
  const tab = state.tabs.find((t) => t.id === id)
  const key = tab?.intent ? `${tab.id}/${tab.intent.at}` : ''
  if (key !== offerKey) {
    offerKey = key
    offerPaused = offerHeld = 0
    offerDismissed = false
  }
  reserveEnds()
  const el = $('offer')
  const label = key && !offerDismissed ? offerLabel(state, tab) : null
  const left = label ? offerLeft(tab, offerPaused + (offerHeld ? Date.now() - offerHeld : 0)) : 0
  if (!label || left <= 0) {
    el.hidden = true
    return
  }
  if (el.hidden) {
    el.hidden = false
    el.classList.add('fresh')
  }
  if ($('offer-go').textContent !== label) $('offer-go').textContent = label
  const fading = left <= OFFER_FADE && !offerHeld
  el.classList.toggle('fading', fading)
  if (fading) el.classList.remove('fresh')
  el.style.animationDelay = fading ? `${left - OFFER_FADE}ms` : ''
  if (!offerHeld) offerTimer = setTimeout(drawOffer, left > OFFER_FADE ? left - OFFER_FADE : left + 30)
  placeOffer()
}

// Right after the ear, which may be wider while hovered, and only as far as the free stretch of the top edge goes.
function placeOffer() {
  const el = $('offer')
  if (el.hidden || !ear) return
  const left = Math.ceil($('ear').getBoundingClientRect().right) + 6
  const room = IN.left + ear.dx + ear.room - left
  el.style.maxWidth = `${Math.max(0, room)}px`
  el.style.left = `${left}px`
  el.style.visibility = room < 90 ? 'hidden' : ''
}
new ResizeObserver(placeOffer).observe($('ear'))

const dismissOffer = () => {
  offerDismissed = true
  drawOffer()
}
$('offer').addEventListener('pointerenter', () => {
  if (offerHeld) return
  offerHeld = Date.now()
  drawOffer()
})
$('offer').addEventListener('pointerleave', () => {
  if (!offerHeld) return
  offerPaused += Date.now() - offerHeld
  offerHeld = 0
  drawOffer()
})
$('offer-x').addEventListener('click', dismissOffer)
$('offer-go').addEventListener('click', () => {
  dismissOffer()
  call('tabs.reroute', { id })
})

/* ---------- snapping, as the prototype's window manager ---------- */

// The layout a drop at p tiles to: halves at the sides and the bottom, quarters at the corners, fill along the top, whose middle third opens the strip.
function zoneAt(p) {
  const { w: W, h: H } = desk()
  const L = p.x <= EDGE, R = p.x >= W - EDGE, T = p.y <= EDGE, B = p.y >= H - EDGE
  const nearTop = p.y <= CORNER, nearBottom = p.y >= H - CORNER, nearLeft = p.x <= CORNER, nearRight = p.x >= W - CORNER
  if (L) return nearTop ? 'top-left' : nearBottom ? 'bottom-left' : 'left'
  if (R) return nearTop ? 'top-right' : nearBottom ? 'bottom-right' : 'right'
  if (T) return nearLeft ? 'top-left' : nearRight ? 'top-right' : p.x >= W / 3 && p.x <= W * 2 / 3 ? 'strip' : 'fill'
  if (B) return nearLeft ? 'bottom-left' : nearRight ? 'bottom-right' : 'bottom'
  return null
}

// The core's layout rects for the current desk size, fetched once per size.
let layoutCache = null
function layouts() {
  const key = JSON.stringify(deskSize(state))
  if (layoutCache?.key === key) return layoutCache.rects
  const entry = { key, rects: skiff.call('desk.layouts').catch(() => { if (layoutCache === entry) layoutCache = null; return null }) }
  layoutCache = entry
  return entry.rects
}

// Magnetic within 8px to the desk's edges and to other windows' edges, abutting with an 8px gap.
function snap(rect, others, mode, edges = 'nesw', min = { w: 0, h: 0 }) {
  const s = desk()
  s.y = TOP - EAR
  s.h -= s.y
  const r = { ...rect }
  const guides = []
  const near = (a0, a1, b0, b1) => a0 <= b1 + 24 && b0 <= a1 + 24
  const axis = (horiz) => {
    const P = horiz ? 'x' : 'y', S = horiz ? 'w' : 'h', Q = horiz ? 'y' : 'x', T = horiz ? 'h' : 'w'
    const moving = []
    if (edges.includes(horiz ? 'w' : 'n')) moving.push('lo')
    if (edges.includes(horiz ? 'e' : 's')) moving.push('hi')
    let best = null
    for (const side of moving) {
      const v = side === 'lo' ? r[P] : r[P] + r[S]
      const cand = [{ at: side === 'lo' ? s[P] : s[P] + s[S], o: null }]
      for (const o of others) {
        if (!near(r[Q], r[Q] + r[T], o[Q], o[Q] + o[T])) continue
        if (side === 'lo') cand.push({ at: o[P], o }, { at: o[P] + o[S] + GAP, o, line: o[P] + o[S] })
        else cand.push({ at: o[P] + o[S], o }, { at: o[P] - GAP, o, line: o[P] })
      }
      for (const c of cand) {
        const d = c.at - v
        if (Math.abs(d) <= MAGNET && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, side, c }
      }
    }
    if (!best) return
    if (mode === 'move') r[P] += best.d
    else if (best.side === 'lo') {
      if (r[S] - best.d < (horiz ? min.w : min.h)) return
      r[P] += best.d
      r[S] -= best.d
    } else {
      if (r[S] + best.d < (horiz ? min.w : min.h)) return
      r[S] += best.d
    }
    const at = best.c.line ?? best.c.at
    const o = best.c.o
    const a = o ? Math.max(s[Q], Math.min(r[Q], o[Q]) - 20) : s[Q]
    const b = o ? Math.min(s[Q] + s[T], Math.max(r[Q] + r[T], o[Q] + o[T]) + 20) : s[Q] + s[T]
    guides.push(horiz ? { x: at, y: a, width: 0, height: b - a } : { x: a, y: at, width: b - a, height: 0 })
  }
  axis(true)
  axis(false)
  return { rect: r, guides }
}

// Inside the desk, with room for the ear above the page.
function within(r) {
  const s = desk()
  const width = clamp(Math.round(r.width), 240, s.w)
  const height = clamp(Math.round(r.height), 160, Math.max(160, s.h - TOP))
  return { x: clamp(Math.round(r.x), 0, Math.max(0, s.w - width)), y: clamp(Math.round(r.y), TOP, Math.max(TOP, s.h - height)), width, height }
}

/* ---------- gestures: move by the ear, resize by the insets, pinch the ear ---------- */

// The view moves under the pointer while it drags, so positions come from screen deltas, never from this view's own coordinates.
// at: the pointer on the desk.
function begin(kind, screen, at) {
  const w = mine()
  if (gesture || pinch || !w) return false
  const g = gesture = {
    kind, start: frameOf(w.rect), p0: screen, at0: at,
    others: deskWindows(state).filter((o) => o.tab.id !== id).map((o) => frameOf(o.rect)), buoys: buoyRects(state), moved: false, zone: null, cell: null, over: false, strip: null, rects: null
  }
  layouts().then((rects) => {
    if (gesture !== g) return
    g.rects = rects
    if (g.strip) tellStrip(g)
  })
  root.dataset.gesture = kind
  if (kind !== 'move') root.dataset.lit = kind
  else drawGrips([])
  call('ui.setDesk', { capture: true })
  return true
}

function start(e, kind) {
  const w = mine()
  if (e.button !== 0 || !w || !begin(kind, { x: e.screenX, y: e.screenY }, { x: w.rect.x - IN.left + e.clientX, y: w.rect.y - IN.top + e.clientY })) return
  e.preventDefault()
  e.currentTarget.setPointerCapture(e.pointerId)
}

// Past the left, right or bottom desk edge the window keeps that edge on it and loses the rest, down to the smallest size (or its start size if smaller); back again it regrows to at most its start size.
// The top stays a limit (the ear's), the edge a drag goes to to tile.
function shrunkAtEdges(f, st, s) {
  const minW = Math.min(MIN.w, s.w, st.w)
  const minH = Math.min(MIN.h + EAR, s.h, st.h)
  let { x, y, w, h } = f
  if (x < 0) { w = Math.max(minW, Math.min(st.w, x + w)); x = 0 }
  else if (x + w > s.w) { x = Math.min(x, s.w - minW); w = Math.max(minW, Math.min(st.w, s.w - x)) }
  if (y < TOP - EAR) y = TOP - EAR
  else if (y + h > s.h) { y = Math.min(y, s.h - minH); h = Math.max(minH, Math.min(st.h, s.h - y)) }
  return { x, y, w, h }
}

function step(ev) {
  const g = gesture
  if (!g) return
  const dx = ev.screenX - g.p0.x
  const dy = ev.screenY - g.p0.y
  if (!g.moved && Math.hypot(dx, dy) < 3) return
  g.moved = true
  const s = desk()
  const st = g.start
  let f
  let guides
  if (g.kind === 'move') {
    ;({ rect: f, guides } = snap({ ...st, x: st.x + dx, y: st.y + dy }, g.others, 'move'))
    const p = { x: g.at0.x + dx, y: g.at0.y + dy }
    g.over = g.buoys.find((r) => overlapsRect(p, r))?.key ?? null
    const zone = g.over ? null : zoneAt(p)
    g.cell = g.over ? null : stripStep(g, p, zone === 'strip')
    g.zone = g.cell || zone === 'strip' ? null : zone
    // Going to tile or hide it, the window is not shrunk on the way.
    if (g.over || g.cell || zone) {
      f.x = clamp(f.x, 0, Math.max(0, s.w - f.w))
      f.y = clamp(f.y, 0, Math.max(0, s.h - f.h))
    } else f = shrunkAtEdges(f, st, s)
  } else {
    const e = g.kind
    const min = { w: Math.min(MIN.w, s.w), h: Math.min(MIN.h, s.h - EAR) + EAR }
    const r = { ...st }
    if (e.includes('e')) r.w = clamp(st.w + dx, min.w, Math.max(min.w, s.w - st.x))
    if (e.includes('w')) { r.w = clamp(st.w - dx, min.w, Math.max(min.w, st.x + st.w)); r.x = st.x + st.w - r.w }
    if (e.includes('s')) r.h = clamp(st.h + dy, min.h, Math.max(min.h, s.h - st.y))
    if (e.includes('n')) { r.h = clamp(st.h - dy, min.h, Math.max(min.h, st.y + st.h - (TOP - EAR))); r.y = st.y + st.h - r.h }
    ;({ rect: f, guides } = snap(r, g.others, 'resize', e, min))
  }
  g.rect = pageOf(f)
  const layout = g.cell || g.zone
  const zone = layout && g.rects?.[layout] && { ...g.rects[layout], label: LAYOUT_LABELS[layout] }
  call('ui.setDesk', { capture: true, preview: { id, ...g.rect } })
  // The other frames move their ears out of the way of this one as it goes; a moved window's own ear stays put on it.
  const live = { id, ...g.rect, ...(g.kind === 'move' && { ear }) }
  call('ui.emit', { name: 'desk-guides', data: { guides: layout || g.over ? [] : guides, zone, overBuoy: g.over, moving: live }, focus: false })
  if (g.kind !== 'move') placeEar()
}

/* ---------- the layout strip: opened from the top middle of the desk, picked from here, drawn by layouts.html ---------- */

// Overlay calls run in order, so a quick open and close never lands the other way round.
let stripQueue = Promise.resolve()
const stripCall = (method, params) => { stripQueue = stripQueue.then(() => call(method, params)) }
const tellStrip = (g) => stripCall('ui.emit', { name: 'layouts-strip', data: { hover: g.strip.hover, layouts: g.rects }, focus: false })

// The cell under p while the strip is open, opening it when the pointer enters the top middle; null once the pointer leaves it.
function stripStep(g, p, entering) {
  const strip = layoutStrip(state)
  const cell = stripCellAt(strip, p)
  if (!cell || (!g.strip && !entering)) {
    closeStrip(g)
    return null
  }
  if (!g.strip) {
    g.strip = { hover: null }
    tellStrip(g)
    stripCall('ui.showOverlay', { name: 'layouts', file: 'layouts.html', bounds: strip.bounds, focus: false })
  }
  if (cell !== g.strip.hover) {
    g.strip.hover = cell
    tellStrip(g)
  }
  return cell
}

function closeStrip(g) {
  if (!g.strip) return
  g.strip = null
  stripCall('ui.hideOverlay', { name: 'layouts' })
  stripCall('ui.emit', { name: 'layouts-strip', data: null, focus: false })
}

async function finish() {
  const g = gesture
  if (!g) return
  delete root.dataset.gesture
  closeStrip(g)
  const layout = g.cell || g.zone
  // The new place is saved before the preview ends, so the window never jumps back for a frame.
  if (g.moved && g.over) await call('desk.hide', { id })
  else if (g.moved && layout) await call('desk.tile', { id, layout })
  else if (g.moved) await call('desk.place', { id, ...within(g.rect) })
  gesture = null
  call('ui.emit', { name: 'desk-guides', data: null, focus: false })
  call('ui.setDesk', { capture: false, preview: null })
  relight()
  placeEar()
}

// A space switch mid-drag, Escape or a lost button on the page leaves the window where it was saved.
function cancel() {
  const g = gesture
  if (!g) return
  gesture = null
  delete root.dataset.gesture
  closeStrip(g)
  call('ui.emit', { name: 'desk-guides', data: null, focus: false })
  call('ui.setDesk', { capture: false, preview: null })
  relight()
  placeEar()
}

/* ---------- lit edges: the ring's edge a press would resize lights up ---------- */

function relight() {
  const hovered = document.querySelector('.rz:hover')
  if (pinch) root.dataset.lit = 'nesw'
  else if (gesture && gesture.kind !== 'move') root.dataset.lit = gesture.kind
  else if (hovered && kindOf(hovered) !== 'move') root.dataset.lit = hovered.dataset.edge
  else delete root.dataset.lit
}

/* ---------- pinch on the ear: the window grows or shrinks around its centre ---------- */

function pinchStep(e) {
  if (!e.ctrlKey || !(pinch || e.target.closest?.('#ear'))) return
  e.preventDefault()
  const w = mine()
  if (!w || gesture) return
  const p = pinch ||= { base: { ...w.rect }, scale: 1, rect: w.rect, timer: 0 }
  const s = desk()
  const b = p.base
  const lo = { w: Math.min(MIN.w, s.w, b.width), h: Math.min(MIN.h, s.h - EAR, b.height) }
  const hi = { w: s.w, h: s.h - EAR }
  p.scale = clamp(p.scale * Math.exp(-clamp(e.deltaY, -25, 25) / 100), Math.min(lo.w / b.width, lo.h / b.height), Math.max(hi.w / b.width, hi.h / b.height))
  const width = Math.round(clamp(b.width * p.scale, lo.w, hi.w))
  const height = Math.round(clamp(b.height * p.scale, lo.h, hi.h))
  const rect = { x: Math.round(clamp(b.x + (b.width - width) / 2, 0, s.w - width)), y: Math.round(clamp(b.y + (b.height - height) / 2, EAR, s.h - height)), width, height }
  p.rect = rect
  relight()
  call('ui.setDesk', { preview: { id, ...rect } })
  call('ui.emit', { name: 'desk-guides', data: { guides: [], moving: { id, ...rect } }, focus: false })
  placeEar()
  clearTimeout(p.timer)
  p.timer = setTimeout(async () => {
    await call('desk.place', { id, ...within(rect) })
    // A pinch that went on meanwhile commits itself later.
    if (pinch !== p || p.rect !== rect) return
    pinch = null
    call('ui.emit', { name: 'desk-guides', data: null, focus: false })
    call('ui.setDesk', { preview: null })
    relight()
    placeEar()
  }, PINCH_SETTLE)
}

async function toggleFill() {
  const w = mine()
  const full = w && (await layouts())?.fill
  if (!full) return
  const memory = readStore('fill') || {}
  if (!sameRect(w.rect, full)) {
    writeStore('fill', { ...memory, [id]: w.rect })
    return call('desk.tile', { id, layout: 'fill' })
  }
  const back = memory[id] && !sameRect(memory[id], full) ? memory[id] : defaultRect(state, w.tab)
  call('desk.place', { id, ...within(back) })
}

// The kind is what `pick` names for the press, or nothing.
const grab = (el, pick) => {
  el.addEventListener('pointerdown', (e) => { const kind = pick(e); if (kind) start(e, kind) })
  el.addEventListener('pointermove', step)
  el.addEventListener('pointerup', finish)
  el.addEventListener('pointercancel', finish)
}
grab($('ear'), (e) => !e.target.closest('button') && 'move')
grab($('grips'), (e) => kindOf(e.target))
// A press captures the pointer on #grips, so the double click's target is not the piece under it.
$('grips').addEventListener('dblclick', (e) => { if (kindOf(document.elementFromPoint(e.clientX, e.clientY)) === 'move') toggleFill() })
$('grips').addEventListener('pointerover', relight)
$('grips').addEventListener('pointerout', relight)
// A two finger swipe on the ear switches spaces, or opens exposé upwards, as on the Buoy; with ctrlKey it is a pinch.
const swipe = spaceSwiper(true)
function earSwipe(e) {
  if (e.ctrlKey || pinch || !e.target.closest?.('#ear')) return
  e.preventDefault()
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? $('ear').clientWidth : 1
  swipe.step(e.timeStamp, e.deltaX * unit, e.deltaY * unit)
}
// Begun on the ear; the window grows out from under the fingers, so the rest of the pinch counts anywhere on the frame.
document.addEventListener('wheel', pinchStep, { passive: false })
document.addEventListener('wheel', earSwipe, { passive: false })
$('ear').addEventListener('dblclick', (e) => { if (!e.target.closest('button')) toggleFill() })
$('ear-hide').addEventListener('click', () => call('desk.hide', { id }))
// A press on a rim goes to its window.
$('nest').addEventListener('pointerdown', () => call('tabs.activate', { id }))
$('ear-close').addEventListener('click', () => call('tabs.close', { id }))
// Any press on the frame brings its window forward, as a press on its page does.
document.addEventListener('pointerdown', (e) => {
  if (state && !mine()?.active && !e.target.closest('button')) call('tabs.activate', { id })
}, true)
appearance.addEventListener('change', () => { painted = ''; render() })
// Titles measured in the fallback font are wrong once the shell's font arrives.
document.fonts.addEventListener('loadingdone', () => { earWidths.clear(); offerWidths.clear(); placeEar() })
skiff.on('drag-cancel', cancel)
skiff.on('desk-guides', (data) => {
  const next = data?.moving?.id && data.moving.id !== id ? data.moving : null
  if (!next && !moving) return
  moving = next
  placeEar()
})
skiff.on('buoy-moved', placeEar)
skiff.on('state', (next) => {
  state = next
  render()
})
skiff.call('state.get').then((first) => {
  state ||= first
  render()
}).catch(() => {})
