'use strict'

// Every open tab of every space, under its space's heading, opened from the count in the Buoy, with a speaker on those playing sound. A favorite or pinned tab is open once its page is loaded. It floats above other apps and opening it never brings Skiff forward.
const $ = (id) => document.getElementById(id)
const card = $('tablist')
const rows = $('tablist-rows')

overlayName = 'tabs'
let state = null
let drawn = ''
// The pill the list opened from.
let listFrom = 'shared'
// How far along that pill the folder or agent stands.
let listOver = null
// The folder or agent the list shows instead of the open tabs, by id.
let listOf = null

// The base page closes it, since hiding a floating overlay ends this page before it could say so.
const close = () => {
  if (!overlayOpen) return
  overlayOpen = false
  buoyAction('list-close')
}

function row(tab, current, dim = true) {
  const children = state.tabs.some((t) => t.parentId === tab.id)
  const item = h('li', {
    class: `row${current ? ' current' : ''}${!dim || isShown(state, tab) ? '' : ' hidden-win'}`,
    'data-tab-id': tab.id,
    oncontextmenu: (event) => tabContextMenu(event, tab, state, { onRename: (t) => { close(); skiff.call('ui.emit', { name: 'rename-tab', data: { id: t.id }, focus: false }).catch(() => {}) } })
  },
    h('button', { class: 'row-main', type: 'button', title: tab.url, 'aria-current': current ? 'true' : null, onclick: () => pick(tab) },
      favicon(tab), h('span', { class: 'label' }, tab.title || tab.url), speaker(tab), agentBadge(tab), agentDot(tab)),
    children && h('button', { id: `trail-toggle-${tab.id}`, class: 'skiff-trail', type: 'button', 'aria-expanded': String(!tab.trailCollapsed), 'aria-label': `${tab.trailCollapsed ? 'Expand' : 'Collapse'} trail for ${tab.title || tab.url}`, onclick: () => skiff.call('tabs.setTrailCollapsed', { id: tab.id, collapsed: !tab.trailCollapsed }).catch((error) => rows.prepend(h('li', { role: 'alert', class: 'empty' }, error.message))) }))
  const seen = new Set()
  for (let parent = state.tabs.find((t) => t.id === tab.parentId); parent && !seen.has(parent.id); parent = state.tabs.find((t) => t.id === parent.parentId)) seen.add(parent.id)
  item.style.setProperty('--trail', String(Math.min(seen.size, 8)))
  return item
}

// One folder's tabs, under its subfolders' names, or one agent's.
function renderGroup({ id, name, mark, groups }, active) {
  const total = groups.reduce((n, g) => n + g.tabs.length, 0)
  const key = JSON.stringify(['group', id, name, groups.map(({ name: title, tabs }) => [title, tabs.map((t) => [t.id, t.title, t.url, t.favicon, t.parentId, t.trailCollapsed, t.lifecycle, Boolean(t.protections?.audible), Boolean(t.muted), agentNameOf(t), t.agentState, Boolean(agentAsking(t))])]), active])
  card.setAttribute('aria-label', name)
  rows.setAttribute('aria-label', name)
  if (key === drawn) return
  drawn = key
  const focusId = rows.contains(document.activeElement) ? document.activeElement.id : ''
  const items = [
    h('li', { class: `folder-head${mark ? '' : ' agent-head'}` }, mark, h('span', { class: 'label' }, name), h('span', { class: 'count' }, String(total))),
    ...groups.flatMap(({ name: title, tabs }) => [...(title ? [h('li', { class: 'desk-head' }, title)] : []), ...tabs.map((t) => row(t, t.id === active, false))])
  ]
  rows.replaceChildren(...(total ? items : [...items, h('li', { class: 'empty' }, 'No tabs in this folder')]))
  if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true })
}
function listedGroup() {
  const folder = state.folders?.find((f) => f.id === listOf)
  if (folder) return { id: folder.id, name: folder.name, mark: icon('folder'), groups: folderGroups(state, folder).map(({ folder: f, depth, tabs }) => ({ name: depth ? f.name : '', tabs })) }
  const held = buoySpaces(state).flatMap((space) => agentGroups(state, space.id)).find((g) => g.id === listOf)
  return held && { id: held.id, name: held.agent, groups: [{ name: '', tabs: held.tabs }] }
}

function render() {
  if (!state) return
  paintSpace(state)
  const active = state.inFront === false ? null : activeTabIdOf(state)
  if (listOf) {
    const group = listedGroup()
    if (!group) return close()
    renderGroup(group, active)
    return fit()
  }
  card.setAttribute('aria-label', 'Active tabs')
  rows.setAttribute('aria-label', 'Active tabs')
  // List collapse never changes the desk's independent live windows.
  const listed = (tab) => {
    if (tab.userPeek) return false
    if (!isPlain(tab)) return isOpen(tab)
    const seen = new Set()
    for (let parent = state.tabs.find((t) => t.id === tab.parentId); parent && !seen.has(parent.id); parent = state.tabs.find((t) => t.id === parent.parentId)) {
      if (parent.trailCollapsed) return false
      seen.add(parent.id)
    }
    return true
  }
  const spaces = buoySpaces(state).map((space) => ({ space, tabs: visibleTabs(state, space.id).filter(listed) })).filter((s) => s.tabs.length)
  // Headings by space where there are two or more, and by desktop within a space where there are two or more desktops.
  const named = buoySpaces(state).length > 1
  const desktops = state.desktops?.list.length > 1 ? state.desktops : null
  const key = JSON.stringify([spaces.map(({ space, tabs }) => [space.id, space.name, space.color, tabs.map((t) => [t.id, t.title, t.url, t.favicon, t.parentId, t.trailCollapsed, t.favorite, t.folderId, t.lifecycle, Boolean(t.protections?.audible), Boolean(t.muted), agentNameOf(t), t.agentState, Boolean(agentAsking(t)), isShown(state, t), desktops && t.desktopId])]), active, desktops])
  if (key !== drawn) {
    drawn = key
    const focusId = rows.contains(document.activeElement) ? document.activeElement.id : ''
    const line = (space, t) => row(t, t.id === active)
    const group = (space, tabs, d) => [h('li', { class: 'desk-head', 'data-desktop': String(d.number) }, `Desktop ${d.number}${d.id === desktops.current ? ' · this desktop' : ''}`), ...tabs.filter((t) => t.desktopId === d.id).map((t) => line(space, t))]
    const body = (space, tabs) => (desktops ? desktops.list.filter((d) => tabs.some((t) => t.desktopId === d.id)).flatMap((d) => group(space, tabs, d)) : tabs.map((t) => line(space, t)))
    // As on the Buoy, each space is a block softly tinted in its colour; with one space the list stays plain.
    const items = spaces.flatMap(({ space, tabs }) => {
      const block = [...(named ? [h('li', { class: 'desk-head', 'data-space': space.id }, h('span', { class: 'space-dot', 'aria-hidden': 'true' }), space.name)] : []), ...body(space, tabs)]
      if (!named) return block
      for (const li of block) {
        li.classList.add('seg')
        li.style.setProperty('--accent', space.color)
      }
      block[0].classList.add('seg-first')
      block.at(-1).classList.add('seg-last')
      return block
    })
    rows.replaceChildren(...(items.length ? items : [h('li', { class: 'empty' }, 'No open tabs')]))
    if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true })
  }
  fit()
}

// The card sits next to the Buoy as the panel does, and only the card takes clicks.
function fit() {
  if (!overlayOpen || !state) return
  const natural = rows.scrollHeight + card.offsetHeight - rows.clientHeight
  const a = anchor(state, TABLIST_WIDTH, natural, listFrom, listOver)
  document.documentElement.classList.toggle('above', a.above)
  document.documentElement.classList.toggle('beside-right', a.beside === 'right')
  document.documentElement.classList.toggle('beside-left', a.beside === 'left')
  Object.assign(card.style, { left: `${a.card.x}px`, top: `${a.card.y}px`, width: `${a.card.width}px`, height: `${a.card.height}px` })
  const hit = [{ x: a.card.x, y: a.card.y, width: a.card.width, height: a.card.height }]
  const key = JSON.stringify([a.bounds, hit])
  if (key === fitted) return
  fitted = key
  skiff.call('ui.showOverlay', { name: 'tabs', file: 'tablist.html', bounds: a.bounds, hit, float: true, focus: false }).catch(() => {})
}

// The base page picks it too, since closing the list ends this page.
const pick = (tab) => buoyAction('pick', { id: tab.id })

const swipe = spaceSwiper()
card.addEventListener('wheel', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return swipe.block(event.timeStamp)
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? card.clientWidth : 1
  const x = event.deltaX * unit
  const y = event.deltaY * unit
  if (Math.abs(x) > Math.abs(y) * 1.3) event.preventDefault()
  swipe.step(event.timeStamp, x, y)
}, { passive: false })
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') close() })
addEventListener('blur', close)

skiff.on('tablist-open', (data) => {
  if (!data?.forwarded) return
  overlayOpen = true
  listFrom = data.key || 'shared'
  listOver = data.over ?? null
  const of = data.of || null
  if (of !== listOf) card.style.height = ''
  listOf = of
  fitted = ''
  render()
  grow(card)
})
skiff.on('buoy-moved', fit)
skiff.on('state', (next) => {
  const was = state && activeTabIdOf(state)
  state = next
  const now = activeTabIdOf(state)
  // Another window brought forward, by a click on it or a favorite, is a click outside the list.
  if (was && was !== now) close()
  render()
})
skiff.call('state.get').then((first) => {
  state ||= first
  render()
}).catch(() => {})
