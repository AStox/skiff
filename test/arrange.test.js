'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const S = require('../src/state')

// A 1000x800 desk with a 30px frame top, so an arranged window fills x 2 to 998 and y 32 to 798 (EDGE is 2).
const desk = (n, size = { width: 1000, height: 800 }) => {
  const s = Object.assign(S.load(), { deskSize: size, deskTop: 30 })
  const tabs = Array.from({ length: n }, (_, i) => S.createTab(s, { url: `https://t${i}.example/` }, 1))
  return { s, tabs }
}
const open = (s, parent) => S.createTab(s, { url: `https://from-${parent.id}.example/`, parentId: parent.id }, 1)
const rects = (s, tabs, mode = 'full') => {
  const r = S.arrange(s, mode)
  return tabs.map((t) => [r[t.id].x, r[t.id].y, r[t.id].width, r[t.id].height])
}
const meets = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3]
const apart = (list) => list.every((a, i) => list.every((b, j) => i === j || !meets(a, b)))
const order = (s) => S.shownTabs(s).map((t) => t.id)

const FILL = [2, 32, 996, 766]

test('unrelated windows each take the whole area inside the 2px edge, like browser tabs', () => {
  const { s, tabs } = desk(3)
  assert.deepEqual(rects(s, tabs), [FILL, FILL, FILL])
  assert.ok(Object.values(S.arrange(s, 'full')).every((r) => !r.tiled))
})

test('a child splits its parent: the parent keeps the left half on a wide desk', () => {
  const { s, tabs: [a] } = desk(1)
  const b = open(s, a)
  assert.deepEqual(rects(s, [a, b]), [[2, 32, 497, 766], [500, 32, 498, 766]])
  assert.ok(S.arrange(s, 'full')[a.id].tiled && S.arrange(s, 'full')[b.id].tiled)
})

test('on a tall desk the parent keeps the top half', () => {
  const { s, tabs: [a] } = desk(1, { width: 500, height: 900 })
  const b = open(s, a)
  assert.deepEqual(rects(s, [a, b]), [[2, 32, 496, 417], [2, 480, 496, 418]])
})

test('a child opened from a child splits that child, and the split goes across the longer side again', () => {
  const { s, tabs: [a] } = desk(1)
  const b = open(s, a)
  const c = open(s, b)
  const [ra, rb, rc] = rects(s, [a, b, c])
  assert.deepEqual(ra, [2, 32, 497, 766])
  assert.deepEqual(rb, [500, 32, 498, 367])
  assert.deepEqual(rc, [500, 430, 498, 368])
})

test('a parent keeps its half however many tabs it opens; they share the other half in tab order, each new one halving the last', () => {
  const { s, tabs: [a] } = desk(1)
  const half = [2, 32, 497, 766]
  const b = open(s, a)
  const c = open(s, b)
  const d = open(s, a)
  assert.deepEqual(rects(s, [a, b, c, d]), [half, [500, 32, 248, 367], [749, 32, 249, 367], [500, 430, 498, 368]])
  const e = open(s, a)
  assert.deepEqual(rects(s, [a, b, d, e]), [half, [500, 32, 248, 367], [500, 430, 248, 368], [749, 430, 249, 368]])
  const f = open(s, a)
  assert.deepEqual(rects(s, [a, e, f]), [half, [749, 430, 249, 168], [749, 629, 249, 169]])
  // Past the smallest window the newest shares the last cell, never the parent's.
  const g = open(s, a)
  assert.deepEqual(rects(s, [a, g]), [half, rects(s, [f])[0]])
  assert.ok(apart(rects(s, [a, b, c, d, e, f])))
})

test('windows in a split touch with a 1px seam and never overlap', () => {
  const { s, tabs: [a] } = desk(1)
  const b = open(s, a)
  const c = open(s, b)
  const d = open(s, a)
  const list = rects(s, [a, b, c, d])
  assert.ok(apart(list))
  const [ra, rb, rc, rd] = list
  assert.equal(rb[0], ra[0] + ra[2] + 1)
  assert.equal(rc[0], rb[0] + rb[2] + 1)
  assert.equal(rd[1] - (rb[1] + rb[3]), 30 + 1)
  for (const [x, y, w, h] of list) assert.ok(x >= 2 && y >= 32 && x + w <= 998 && y + h <= 798)
  assert.equal(rc[0] + rc[2], 998)
  assert.equal(rd[1] + rd[3], 798)
  assert.equal(ra[1] + ra[3], 798)
})

test('a split tab moved to another space keeps its place, and so do the tabs opened from it, after a restart too', () => {
  const { s, tabs: [a] } = desk(1)
  const other = S.createSpace(s, { name: 'Other' })
  S.activateSpace(s, { id: s.spaces[0].id })
  const b = open(s, a)
  const c = open(s, b)
  const before = rects(s, [a, b, c])
  S.moveTab(s, { id: b.id, spaceId: other.id }, 2)
  assert.deepEqual(['parentId' in b, c.parentId], [false, a.id], 'the list trail still ends at the space')
  assert.deepEqual(rects(s, [a, b, c]), before)
  S.activateSpace(s, { id: other.id })
  assert.deepEqual(rects(s, [a, b, c]), before)
  const loaded = Object.assign(S.load(JSON.parse(JSON.stringify(S.persistable(s)))), { deskSize: s.deskSize, deskTop: 30 })
  assert.deepEqual(rects(loaded, [a, b, c].map((t) => S.findTab(loaded, t.id))), before)
  // Moving the opener after it moves no window either, and activating one raises the whole split.
  S.moveTab(s, { id: a.id, spaceId: other.id }, 3)
  assert.deepEqual(rects(s, [a, b, c]), before)
  S.setSettings(s, { tabLayout: 'full' })
  const x = S.createTab(s, { url: 'https://other.example/' }, 4)
  S.activateTab(s, { id: c.id }, 5)
  assert.deepEqual(order(s), [x, a, b, c].map((t) => t.id))
  // Closing the moved tab hands its child to its opener; favoriting a moved tab takes it out of the split.
  S.closeTab(s, { id: b.id }, 6)
  assert.deepEqual(rects(s, [a, c]), [[2, 32, 497, 766], [500, 32, 498, 766]])
  S.setFavorite(s, { id: c.id, favorite: true }, 7)
  assert.deepEqual(rects(s, [a]), [FILL])
})

test('load drops a desk parent that is missing, incognito, pinned or in a loop', () => {
  const tab = (id, fields) => ({ id, spaceId: 'home', url: `https://${id}.example/`, ...fields })
  const s = S.load({
    spaces: [{ id: 'home', name: 'Home', color: '#4f6bed' }, { id: 'work', name: 'Work', color: '#4f6bed' }],
    tabs: [
      tab('root'), tab('far', { spaceId: 'work', deskParentId: 'root' }), tab('orphan', { deskParentId: 'missing' }),
      tab('pin', { pinned: true }), tab('underPin', { deskParentId: 'pin' }), tab('x', { deskParentId: 'y' }), tab('y', { parentId: 'x' })
    ]
  })
  assert.deepEqual(s.tabs.filter((t) => t.deskParentId).map((t) => [t.id, t.deskParentId]), [['far', 'root']])
})

test('a cell too small to halve is shared with the child like browser tabs', () => {
  const { s, tabs: [a] } = desk(1, { width: 480, height: 400 })
  const b = open(s, a)
  assert.deepEqual(rects(s, [a, b]), [[2, 32, 476, 366], [2, 32, 476, 366]])
  assert.ok(Object.values(S.arrange(s, 'full')).every((r) => !r.tiled))
  const { s: wide, tabs: [root] } = desk(1)
  const links = [root]
  for (let i = 0; i < 5; i++) links.push(open(wide, links.at(-1)))
  const r = S.arrange(wide, 'full')
  for (const t of links) assert.ok(r[t.id].width >= 240 && r[t.id].height >= 160, 'no window below the desk minimum')
  assert.deepEqual(r[links[5].id], r[links[4].id])
})

test('hiding or closing a child gives its half back, and a hidden parent makes the child a root', () => {
  const { s, tabs: [a] } = desk(1)
  const b = open(s, a)
  const c = open(s, a)
  assert.notDeepEqual(rects(s, [a])[0], FILL)
  S.hideDesk(s, { id: c.id })
  assert.deepEqual(rects(s, [a, b]), [[2, 32, 497, 766], [500, 32, 498, 766]])
  S.closeTab(s, { id: b.id }, 2)
  assert.deepEqual(rects(s, [a]), [FILL])
  assert.ok(!S.arrange(s, 'full')[a.id].tiled)
  const d = open(s, a)
  S.hideDesk(s, { id: a.id })
  assert.deepEqual(rects(s, [d]), [FILL])
})

test('closing a parent lifts its children to the grandparent', () => {
  const { s, tabs: [a] } = desk(1)
  const b = open(s, a)
  const c = open(s, b)
  S.closeTab(s, { id: b.id }, 2)
  assert.deepEqual(rects(s, [a, c]), [[2, 32, 497, 766], [500, 32, 498, 766]])
})

test('raising a window in Full raises its whole split group, keeping the group order with it on top', () => {
  const { s, tabs: [a] } = desk(1)
  S.setSettings(s, { tabLayout: 'full' })
  const b = open(s, a)
  const c = open(s, b)
  const x = S.createTab(s, { url: 'https://other.example/' }, 1)
  const y = S.createTab(s, { url: 'https://another.example/' }, 1)
  assert.deepEqual(order(s), [a, b, c, x, y].map((t) => t.id))
  S.activateTab(s, { id: b.id }, 2)
  assert.deepEqual(order(s), [x, y, a, c, b].map((t) => t.id))
  S.activateTab(s, { id: x.id }, 3)
  assert.deepEqual(order(s), [y, a, c, b, x].map((t) => t.id))
  S.activateTab(s, { id: c.id }, 4)
  assert.deepEqual(order(s), [y, x, a, b, c].map((t) => t.id))
})

test('a hidden window is not raised with its group', () => {
  const { s, tabs: [a] } = desk(1)
  S.setSettings(s, { tabLayout: 'full' })
  const b = open(s, a)
  const x = S.createTab(s, { url: 'https://other.example/' }, 1)
  S.hideDesk(s, { id: b.id })
  S.activateTab(s, { id: a.id }, 2)
  assert.equal(b.desk.z < x.desk.z, true)
  assert.deepEqual(order(s), [x, a].map((t) => t.id))
})

test('free mode stacks as before: only the raised window comes forward', () => {
  const { s, tabs: [a] } = desk(1)
  S.setSettings(s, { tabLayout: 'free' })
  const b = open(s, a)
  const x = S.createTab(s, { url: 'https://other.example/' }, 1)
  S.activateTab(s, { id: a.id }, 2)
  assert.deepEqual(order(s), [b, x, a].map((t) => t.id))
  assert.deepEqual(rects(s, [a, b], 'free'), [a, b].map((t) => [t.desk.x, t.desk.y, t.desk.width, t.desk.height]))
})

test('free returns each shown window own rect and leaves hidden windows out', () => {
  const { s, tabs } = desk(3)
  S.hideDesk(s, { id: tabs[1].id })
  const r = S.arrange(s, 'free')
  assert.deepEqual(Object.keys(r).sort(), [tabs[0].id, tabs[2].id].sort())
  assert.deepEqual(r[tabs[0].id], { x: tabs[0].desk.x, y: tabs[0].desk.y, width: tabs[0].desk.width, height: tabs[0].desk.height })
  const full = S.arrange(s, 'full')
  assert.deepEqual(Object.keys(full).sort(), [tabs[0].id, tabs[2].id].sort())
  assert.equal(full[tabs[0].id].width, 996)
})

test('every ordinary space on the desk is arranged together, and arranging never writes tab.desk', () => {
  const { s, tabs } = desk(2)
  const other = S.createSpace(s, { name: 'Other' })
  S.activateSpace(s, { id: s.spaces[0].id })
  const away = S.createTab(s, { url: 'https://away.example/', spaceId: other.id, activate: false }, 1)
  const child = open(s, tabs[0])
  const before = JSON.stringify(s.tabs)
  const r = S.arrange(s, 'full')
  assert.deepEqual(Object.keys(r).sort(), [...tabs, away, child].map((t) => t.id).sort())
  assert.equal(JSON.stringify(s.tabs), before)
})

test('incognito windows are arranged apart from the ordinary spaces', () => {
  const { s, tabs } = desk(2)
  const hidden = S.openIncognito(s)
  const secret = S.createTab(s, { url: 'https://secret.example/', spaceId: hidden.id }, 1)
  assert.deepEqual(Object.keys(S.arrange(s, 'full')), [secret.id])
  S.activateSpace(s, { id: s.spaces[0].id })
  assert.deepEqual(Object.keys(S.arrange(s, 'full')).sort(), tabs.map((t) => t.id).sort())
})

test('windows keep their tab order, not their stacking, when one is raised', () => {
  const { s, tabs: [a] } = desk(1)
  const b = open(s, a)
  const c = open(s, a)
  const before = rects(s, [a, b, c])
  S.activateTab(s, { id: a.id }, 2)
  assert.deepEqual(rects(s, [a, b, c]), before)
})

test('without a desk window there is nothing to arrange', () => {
  const { s, tabs } = desk(2)
  delete s.deskSize
  assert.deepEqual(rects(s, tabs), tabs.map((t) => [t.desk.x, t.desk.y, t.desk.width, t.desk.height]))
})

test('tabLayout is a validated setting that defaults to dolls', () => {
  const s = S.load()
  assert.equal(s.settings.tabLayout, 'dolls')
  for (const mode of ['free', 'full', 'nest', 'dolls']) {
    S.setSettings(s, { tabLayout: mode })
    assert.equal(S.load(JSON.parse(JSON.stringify(S.persistable(s)))).settings.tabLayout, mode)
  }
  for (const gone of ['spiral', 'sections', 'split', 'grid', 'main-stack', 'cascade', 'masonry']) {
    assert.throws(() => S.setSettings(s, { tabLayout: gone }), { code: 'bad_params' })
    assert.equal(S.load({ settings: { tabLayout: gone } }).settings.tabLayout, 'dolls')
  }
  assert.throws(() => S.setSettings(s, { tabLayout: 3 }), { code: 'bad_params' })
})

// The trail SKF-88 > BaseWindow > WebContentsView, a second link from SKF-88, and Inbox on its own, on a 1440x900 desk with no ear room.
const trail = () => {
  const s = Object.assign(S.load(), { deskSize: { width: 1440, height: 900 }, deskTop: 0 })
  let now = 1
  const tab = (name, parent) => S.createTab(s, { url: `https://${name}.example/`, parentId: parent?.id }, now++)
  const inbox = tab('inbox')
  const page = tab('page')
  const link = tab('link', page)
  const deep = tab('deep', link)
  const other = tab('other', page)
  S.activateTab(s, { id: deep.id }, now++)
  return { s, inbox, page, link, deep, other, at: (t, mode) => S.arrange(s, mode)[t.id], bump: () => now++ }
}
const box = (r) => [r.x, r.y, r.width, r.height]
const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height
const area = { x: 2, y: 2, width: 1436, height: 896 }
const PAD = 6

test('nest: a window and the ones opened from it share its place, each inside its own rim, and nothing overlaps', () => {
  const { s, inbox, page, link, deep, other, at } = trail()
  const r = S.arrange(s, 'nest')
  assert.deepEqual(box(r[inbox.id]), box(area))
  assert.equal(r[inbox.id].group, undefined)
  const group = [page, link, deep, other].map((t) => r[t.id])
  assert.ok(group.every((g) => g.group === page.id && g.nested && g.tiled && !g.covered))
  assert.deepEqual(group.map((g) => g.depth), [0, 1, 2, 1])
  assert.equal(r[page.id].rim, undefined)
  for (const t of [link, deep, other]) assert.ok(inside(at(t, 'nest'), at(t, 'nest').rim), 'a page lies inside its rim')
  assert.ok(inside(r[deep.id].rim, r[link.id].rim), 'a child of a child lies inside its parent\'s rim')
  for (const [i, a] of group.entries()) for (const b of group.slice(i + 1)) assert.ok(!meets(box(a), box(b)), 'pages never overlap')
  assert.ok(group.every((g) => inside(g, area)))
  // One gutter: the page's far edge is its first child's rim edge, and two sibling pages are exactly PAD apart, the width of the rim round them, because their rims overlap by PAD.
  const edge = (a, b) => (a.x + a.width === b.x && a.y === b.y && a.height === b.height) || (a.y + a.height === b.y && a.x === b.x && a.width === b.width)
  assert.ok(edge(r[page.id], r[link.id].rim), 'the root page touches its first child\'s rim')
  const apart = (a, b) => (a.x + a.width + PAD === b.x && a.y === b.y) || (a.y + a.height + PAD === b.y && a.x === b.x)
  assert.ok(apart(r[link.id], r[other.id]), 'sibling pages are PAD apart')
  assert.ok(edge({ ...r[link.id].rim, width: r[link.id].rim.width - PAD }, r[other.id].rim), 'sibling rims overlap by PAD')
  assert.equal(r[link.id].rim.x + PAD, r[link.id].x, 'a page lies PAD inside its rim')
  // side: the edge of a rim on which its parent's page lies, left when the parent split across and top when it split downwards.
  assert.deepEqual(group.map((g) => g.side), [undefined, 'left', 'top', 'left'])
  // Parents are drawn before what they hold.
  assert.ok(r[page.id].rank < r[link.id].rank && r[link.id].rank < r[deep.id].rank)
  // Switching moves nothing.
  S.activateTab(s, { id: page.id }, 99)
  assert.deepEqual(S.arrange(s, 'nest'), r)
})

test('nest: past the smallest window the newest lie hidden under the one that opened them, never the one in use', () => {
  const { s, page, link, deep, bump } = trail()
  const extra = Array.from({ length: 12 }, (_, i) => S.createTab(s, { url: `https://x${i}.example/`, parentId: page.id, activate: false }, bump()))
  S.activateTab(s, { id: deep.id }, bump())
  const r = S.arrange(s, 'nest')
  const covered = extra.filter((t) => r[t.id].covered)
  assert.ok(covered.length > 0)
  assert.ok(!r[link.id].covered && !r[deep.id].covered)
  const open = Object.values(r).filter((g) => g.group === page.id && !g.covered)
  assert.ok(open.every((g) => g.width >= 120 && g.height >= 90))
  for (const t of covered) {
    assert.deepEqual(box(r[t.id]), box(r[page.id]), 'hidden under its page')
    assert.ok(r[t.id].rank < r[page.id].rank)
  }
})

test('dolls: each window on the trail sits inside its parent, set in from the top and left, the one in use deepest and in front', () => {
  const { s, inbox, page, link, deep, other, at } = trail()
  const r = S.arrange(s, 'dolls')
  assert.deepEqual(box(r[inbox.id]), box(area))
  assert.deepEqual(box(r[page.id]), box(area))
  assert.ok(!r[page.id].tiled && !r[page.id].rim)
  assert.ok(inside(r[link.id].rim, r[page.id]) && r[link.id].rim.x > r[page.id].x && r[link.id].rim.y > r[page.id].y)
  assert.ok(inside(r[deep.id].rim, r[link.id]) && r[deep.id].rim.x > r[link.id].x)
  assert.deepEqual([r[page.id].depth, r[link.id].depth, r[deep.id].depth], [0, 1, 2])
  // The parent's top and left edges stay in view round its child, the nearer parent's more.
  assert.ok(r[deep.id].rim.x - r[link.id].x > r[link.id].rim.x - r[page.id].x)
  // The other link from the page stands behind the first, its top edge showing above it.
  assert.ok(r[other.id].rim.y < r[link.id].rim.y && r[other.id].rank < r[link.id].rank && !r[other.id].covered)
  assert.ok(r[page.id].rank < r[other.id].rank && r[link.id].rank < r[deep.id].rank)
  // Clicking the page brings it back whole, with the child it last showed tucked into its corner.
  S.activateTab(s, { id: page.id }, 99)
  const back = S.arrange(s, 'dolls')
  assert.deepEqual(box(back[page.id]), box(area))
  assert.ok(back[link.id].rim.x + back[link.id].rim.width === area.x + area.width - 16 && back[link.id].rim.width < area.width / 2)
  assert.ok(back[deep.id].covered && back[deep.id].rank < back[page.id].rank)
  assert.deepEqual(box(back[deep.id]), box(back[page.id]), 'a hidden window lies under the one in use')
  assert.ok(!back[other.id].covered && back[other.id].rim.y < back[link.id].rim.y)
  assert.equal(at(link, 'free').width, link.desk.width)
})

test('dolls: from four levels up a parent is only its rim, so a trail of any depth leaves the window in use most of the desk', () => {
  const { s, deep, bump } = trail()
  let t = deep
  for (let i = 0; i < 12; i++) t = S.createTab(s, { url: `https://d${i}.example/`, parentId: t.id }, bump())
  const r = S.arrange(s, 'dolls')
  assert.ok(r[t.id].width > area.width * 0.6 && r[t.id].height > area.height * 0.55)
  const group = Object.values(r).filter((g) => g.group)
  const far = group.filter((g) => g.covered && g.rim)
  // page, link, deep and twelve more: all but the last four are far, and the page itself has no rim.
  assert.equal(far.length, 15 - 4 - 1)
  assert.ok(far.every((g) => inside(g, r[t.id])), 'a far parent\'s page lies under the window in use')
  assert.ok(group.every((g) => inside(g.rim || g, area)))
})

test('buoyOrientation is a validated setting that defaults to horizontal', () => {
  const s = S.load()
  assert.equal(s.settings.buoyOrientation, 'horizontal')
  S.setSettings(s, { buoyOrientation: 'vertical' })
  assert.equal(S.load(JSON.parse(JSON.stringify(S.persistable(s)))).settings.buoyOrientation, 'vertical')
  assert.equal(S.load({ settings: { buoyOrientation: 'diagonal' } }).settings.buoyOrientation, 'horizontal')
  for (const gone of ['diagonal', 3, '']) assert.throws(() => S.setSettings(s, { buoyOrientation: gone }), { code: 'bad_params' })
})

test('hideEars is a validated setting that defaults to on', () => {
  const s = S.load()
  assert.equal(s.settings.hideEars, true)
  S.setSettings(s, { hideEars: false })
  assert.equal(S.load(JSON.parse(JSON.stringify(S.persistable(s)))).settings.hideEars, false)
  for (const gone of [0, 'no', null]) assert.throws(() => S.setSettings(s, { hideEars: gone }), { code: 'bad_params' })
})

test('with no room kept above pages, Full fills the desk inside its 2px edge on every side', () => {
  const { s, tabs } = desk(2)
  s.deskTop = 0
  assert.deepEqual(rects(s, tabs), [[2, 2, 996, 796], [2, 2, 996, 796]])
  const b = open(s, tabs[0])
  assert.deepEqual(rects(s, [tabs[0], b]), [[2, 2, 497, 796], [500, 2, 498, 796]])
})

test('in Full a placed or tiled window keeps its own rect, and free finds it where it was', () => {
  const { s, tabs } = desk(2)
  const own = { ...tabs[0].desk }
  const hosts = JSON.stringify(s.deskHosts)
  S.setSettings(s, { tabLayout: 'full' })
  S.placeDesk(s, { id: tabs[0].id, x: 300, y: 300, width: 400, height: 300 })
  S.tileDesk(s, { id: tabs[0].id, layout: 'left' })
  assert.deepEqual({ x: tabs[0].desk.x, y: tabs[0].desk.y, width: tabs[0].desk.width, height: tabs[0].desk.height }, { x: own.x, y: own.y, width: own.width, height: own.height })
  assert.equal(JSON.stringify(s.deskHosts), hosts)
  assert.throws(() => S.placeDesk(s, { id: tabs[0].id, x: 0, y: 0, width: 10, height: 10 }), { code: 'bad_params' })
  S.setSettings(s, { tabLayout: 'free' })
  assert.deepEqual(rects(s, tabs, 'free')[0], [own.x, own.y, own.width, own.height])
  S.placeDesk(s, { id: tabs[0].id, x: 300, y: 300, width: 400, height: 300 })
  assert.deepEqual(rects(s, tabs, 'free')[0], [300, 300, 400, 300])
})

test('cullPlaced detaches occluded pages in Full/Nest/Dolls and keeps ears only when hideEars is off', () => {
  const fullArea = { x: 2, y: 2, width: 996, height: 796 }
  const fullFrame = { x: -10, y: -10, width: 1020, height: 820 }
  const stacked = ['a', 'b', 'c'].map((id) => ({ tab: { id }, bounds: fullArea, opaque: fullArea, frame: fullFrame, group: id }))

  const hiddenEars = S.cullPlaced(stacked, { hideEars: true, fullArea, fullFrameArea: fullFrame })
  assert.deepEqual(hiddenEars.map((p) => [p.tab.id, p.hidePage, p.hideFrame]), [
    ['a', true, true],
    ['b', true, true],
    ['c', false, false]
  ])

  const earArea = { x: 2, y: 32, width: 996, height: 766 }
  const earFrame = { x: -10, y: 2, width: 1020, height: 808 }
  const withEars = ['a', 'b', 'c'].map((id) => ({ tab: { id }, bounds: earArea, opaque: earArea, frame: earFrame, group: id }))
  const shownEars = S.cullPlaced(withEars, { hideEars: false, fullArea: earArea, fullFrameArea: earFrame })
  assert.deepEqual(shownEars.map((p) => [p.tab.id, p.hidePage, p.hideFrame]), [
    ['a', true, false],
    ['b', true, false],
    ['c', false, false]
  ])
})

test('cullPlaced keeps open Nest/Dolls group members visible while hiding covered members and background groups', () => {
  const fullArea = { x: 2, y: 2, width: 996, height: 796 }
  const fullFrame = { x: -10, y: -10, width: 1020, height: 820 }
  const left = { x: 2, y: 2, width: 497, height: 796 }
  const right = { x: 500, y: 2, width: 498, height: 796 }
  const nest = [
    { tab: { id: 'other' }, bounds: fullArea, opaque: fullArea, frame: fullFrame, group: 'other' },
    { tab: { id: 'overflow' }, bounds: right, opaque: right, frame: fullFrame, group: 'root', covered: true, rim: false },
    { tab: { id: 'root' }, bounds: left, opaque: left, frame: fullFrame, group: 'root', tiled: true },
    { tab: { id: 'child' }, bounds: right, opaque: right, frame: right, group: 'root', tiled: true, rim: true }
  ]
  const culledNest = S.cullPlaced(nest, { hideEars: true, fullArea, fullFrameArea: fullFrame })
  assert.deepEqual(culledNest.map((p) => [p.tab.id, p.hidePage, p.hideFrame]), [
    ['other', true, true],
    ['overflow', true, true],
    ['root', false, false],
    ['child', false, false]
  ])

  const inset = { x: 180, y: 120, width: 812, height: 672 }
  const openAnc = { x: 14, y: 14, width: 972, height: 772 }
  const dolls = [
    { tab: { id: 'bgFar' }, bounds: inset, opaque: fullArea, frame: fullArea, group: 'bg', covered: true, rim: true },
    { tab: { id: 'far' }, bounds: inset, opaque: fullArea, frame: fullArea, group: 'root', covered: true, rim: true },
    { tab: { id: 'grandchild' }, bounds: inset, opaque: inset, frame: inset, group: 'root', covered: true, rim: false },
    { tab: { id: 'openAnc' }, bounds: openAnc, opaque: openAnc, frame: openAnc, group: 'root', rim: true },
    { tab: { id: 'child' }, bounds: inset, opaque: inset, frame: inset, group: 'root', rim: true }
  ]
  const culledDolls = S.cullPlaced(dolls, { hideEars: true, fullArea, fullFrameArea: fullFrame })
  assert.deepEqual(culledDolls.map((p) => [p.tab.id, p.hidePage, p.hideFrame]), [
    ['bgFar', true, true],
    ['far', true, false],
    ['grandchild', true, true],
    ['openAnc', false, false],
    ['child', false, false]
  ])
})

test('cullPlaced handles Free overlaps, dragged previews, manual splits, and agent frames', () => {
  const a = { x: 80, y: 90, width: 620, height: 420 }
  const b = { x: 460, y: 240, width: 700, height: 480 }
  const partial = S.cullPlaced([
    { tab: { id: 'a' }, bounds: a, opaque: a, frame: a },
    { tab: { id: 'b' }, bounds: b, opaque: b, frame: b }
  ], { hideEars: true })
  assert.deepEqual(partial.map((p) => [p.tab.id, p.hidePage, p.hideFrame]), [['a', false, false], ['b', false, false]])

  // Identical stacked windows in Free hide the covered one, except while the front window is a dragged preview.
  const stacked = [
    { tab: { id: 'back' }, bounds: a, opaque: a, frame: a },
    { tab: { id: 'front' }, bounds: a, opaque: a, frame: a }
  ]
  assert.deepEqual(S.cullPlaced(stacked, { hideEars: true }).map((p) => [p.tab.id, p.hidePage, p.hideFrame]), [
    ['back', true, true],
    ['front', false, false]
  ])
  assert.deepEqual(S.cullPlaced([stacked[0], { ...stacked[1], preview: true }], { hideEars: true }).map((p) => [p.tab.id, p.hidePage, p.hideFrame]), [
    ['back', false, false],
    ['front', false, false]
  ])

  // An agent tab's opaque rect covers both its rail and page, and a split covers tabs inside splitArea.
  const full = { x: 0, y: 0, width: 1000, height: 800 }
  const agentPage = { x: 52, y: 18, width: 930, height: 764 }
  assert.deepEqual(S.cullPlaced([
    { tab: { id: 'behind' }, bounds: full, opaque: full },
    { tab: { id: 'agent' }, bounds: agentPage, opaque: full }
  ], { hideEars: true }).map((p) => [p.tab.id, p.hidePage]), [['behind', true], ['agent', false]])

  const splitArea = { x: 12, y: 48, width: 976, height: 728 }
  const left = { x: 12, y: 48, width: 484, height: 728 }
  const right = { x: 504, y: 48, width: 484, height: 728 }
  assert.deepEqual(S.cullPlaced([
    { tab: { id: 'behind' }, bounds: splitArea, opaque: splitArea },
    { tab: { id: 's1' }, bounds: left, opaque: left, group: '__split__' },
    { tab: { id: 's2' }, bounds: right, opaque: right, group: '__split__' }
  ], { hideEars: true, splitArea }).map((p) => [p.tab.id, p.hidePage]), [['behind', true], ['s1', false], ['s2', false]])
})
