'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const S = require('../src/state')
const D = require('../src/desktops')

const TWO = (current) => ({ current, list: [{ id: 3, number: 1 }, { id: 1, number: 2 }] })
const ids = (list) => list.map((x) => x.id)

function two() {
  const s = S.load()
  S.setDesktops(s, TWO(3), 0)
  s.deskSize = { width: 1280, height: 800 }
  return s
}

test('without desktops every tab is on the one desktop and nothing is stored', () => {
  const s = S.load()
  const a = S.createTab(s, { url: 'https://a.example' }, 1)
  assert.equal(a.desktopId, undefined)
  assert.equal(S.onDesktop(s, a), true)
  assert.equal(S.desktopNumber(s, 3), null)
  assert.equal('desktops' in S.persistable(two()), false)
})

test('new, restored and promoted tabs take the current desktop', () => {
  const s = two()
  const a = S.createTab(s, { url: 'https://a.example' }, 1)
  assert.equal(a.desktopId, 3)
  S.setDesktops(s, TWO(1), 2)
  const b = S.createTab(s, { url: 'https://b.example' }, 3)
  assert.equal(b.desktopId, 1)
  S.closeTab(s, { id: b.id }, 4)
  S.setDesktops(s, TWO(3), 5)
  assert.equal(S.restore(s, { id: b.id }, 6).desktopId, 3)
  const peek = S.createPeek(s, { url: 'https://c.example', sourceId: a.id }, 7)
  S.setDesktops(s, TWO(1), 8)
  assert.equal(S.promotePeek(s, { id: peek.id }, 9).desktopId, 1)
})

test('tabs with no desktop or one that is gone are adopted by the current desktop', () => {
  const s = S.load({ spaces: [{ id: 's1', name: 'Home', color: '#000' }], tabs: [
    { id: 'old', spaceId: 's1', url: 'https://old.example', title: 'old', favorite: false, lastActiveAt: 1, createdAt: 1, desktopId: 99 },
    { id: 'none', spaceId: 's1', url: 'https://none.example', title: 'none', favorite: false, lastActiveAt: 2, createdAt: 2 },
    { id: 'kept', spaceId: 's1', url: 'https://kept.example', title: 'kept', favorite: false, lastActiveAt: 3, createdAt: 3, desktopId: 3 },
    { id: 'junk', spaceId: 's1', url: 'https://junk.example', title: 'junk', favorite: false, lastActiveAt: 3, createdAt: 3, desktopId: 'x' }
  ] })
  assert.equal(S.getTab(s, 'junk').desktopId, undefined)
  S.setDesktops(s, TWO(1), 10)
  assert.deepEqual(s.tabs.map((t) => [t.id, t.desktopId]), [['old', 1], ['none', 1], ['kept', 3], ['junk', 1]])
  // A desktop closed in Mission Control hands its tabs over at the next read.
  S.setDesktops(s, { current: 1, list: [{ id: 1, number: 1 }] }, 11)
  assert.deepEqual(s.tabs.map((t) => t.desktopId), [1, 1, 1, 1])
})

test('desktops are runtime state and a tab keeps its desktop in the saved state', () => {
  const s = two()
  const a = S.createTab(s, { url: 'https://a.example' }, 1)
  const saved = JSON.parse(JSON.stringify(S.persistable(s)))
  assert.equal('desktops' in saved, false)
  assert.equal(saved.tabs[0].desktopId, 3)
  assert.equal(S.load(saved).tabs[0].desktopId, a.desktopId)
})

test('the desk shows only the current desktop\'s windows of the active space', () => {
  const s = two()
  const a = S.createTab(s, { url: 'https://a.example' }, 1)
  S.setDesktops(s, TWO(1), 2)
  const b = S.createTab(s, { url: 'https://b.example' }, 3)
  const c = S.createTab(s, { url: 'https://c.example' }, 4)
  assert.deepEqual(ids(S.shownTabs(s)), [b.id, c.id])
  S.setDesktops(s, TWO(3), 5)
  assert.deepEqual(ids(S.shownTabs(s)), [a.id])
  assert.deepEqual(ids(S.visibleTabs(s)), [a.id, b.id, c.id])
})

test('a desktop change restores the tab left active on that desktop across all ordinary spaces, and sets activeSpaceId to its space', () => {
  const s = two()
  const home = s.activeSpaceId
  const a = S.createTab(s, { url: 'https://a.example' }, 1)
  const b = S.createTab(s, { url: 'https://b.example' }, 2)
  S.setDesktops(s, TWO(1), 3)
  const c = S.createTab(s, { url: 'https://c.example' }, 4)
  const d = S.createTab(s, { url: 'https://d.example' }, 5)
  S.activateTab(s, { id: c.id }, 6)
  S.activateTab(s, { id: d.id }, 7)
  S.setDesktops(s, TWO(3), 8)
  assert.equal(S.activeTab(s).id, b.id, 'the latest of desktop 1, b, was active before a')
  S.activateTab(s, { id: a.id }, 9)
  S.setDesktops(s, TWO(1), 10)
  assert.equal(S.activeTab(s).id, d.id)
  S.setDesktops(s, TWO(3), 11)
  assert.equal(S.activeTab(s).id, a.id, 'back where it was left')
  // Cross-space desktop switching: Space A tab on Desktop 1, Space B tab on Desktop 2 (plus a Space B tab on Desktop 1).
  // Coming back to Desktop 1 must restore Space A's tab — never hunt for a Space B tab on Desktop 1.
  const work = S.createSpace(s, { name: 'Work' })
  const w1 = S.createTab(s, { url: 'https://w1.example', spaceId: work.id }, 12)
  S.activateTab(s, { id: a.id }, 13)
  assert.deepEqual([S.activeTab(s).id, s.activeSpaceId], [a.id, home])
  S.setDesktops(s, TWO(1), 14)
  const w2 = S.createTab(s, { url: 'https://w2.example', spaceId: work.id }, 15)
  assert.deepEqual([S.activeTab(s).id, s.activeSpaceId], [w2.id, work.id])
  S.setDesktops(s, TWO(3), 16)
  assert.deepEqual([S.activeTab(s).id, s.activeSpaceId], [a.id, home], 'Desktop 1 keeps its Space A tab instead of picking Space B w1')
  assert.deepEqual(ids(S.shownTabs(s)), [b.id, w1.id, a.id])
  S.setDesktops(s, TWO(1), 17)
  assert.deepEqual([S.activeTab(s).id, s.activeSpaceId], [w2.id, work.id], 'Desktop 2 keeps its Space B tab')
})

test('a desktop change never brings back a closed favorite', () => {
  const s = two()
  const fav = (url, now) => S.setFavorite(s, { id: S.createTab(s, { url }, now).id, favorite: true }, now)
  const x = fav('https://x.example', 1)
  const top = fav('https://top.example', 2)
  S.setDesktops(s, TWO(1), 3)
  const inbox = fav('https://inbox.example', 4)
  S.setDesktops(s, TWO(3), 5)
  S.activateTab(s, { id: x.id }, 6)
  assert.deepEqual(S.closeTab(s, {}, 7), { unloaded: x.id })
  assert.equal(S.activeTab(s), undefined)
  S.setDesktops(s, TWO(1), 8)
  assert.equal(S.activeTab(s).id, inbox.id, 'the window showing on the desktop arrived at is active without a click')
  S.activateTab(s, { id: inbox.id }, 9)
  S.setDesktops(s, TWO(3), 10)
  assert.equal(S.activeTab(s).id, top.id, 'x was used last on this desktop, but it is closed')
  assert.deepEqual(ids(S.shownTabs(s)), [top.id])
  // Reading the same desktop again, as every window focus does, picks nothing for a space left with no active tab.
  S.closeTab(s, {}, 11)
  S.setDesktops(s, TWO(3), 12)
  assert.equal(S.activeTab(s), undefined)
})

test('a visit to a desktop with none of the space\'s tabs leaves the tab active where it was', () => {
  const s = two()
  const a = S.createTab(s, { url: 'https://a.example' }, 1)
  const b = S.createTab(s, { url: 'https://b.example' }, 2)
  S.activateTab(s, { id: a.id }, 3)
  S.setDesktops(s, TWO(1), 4)
  assert.equal(S.activeTab(s), undefined)
  S.setDesktops(s, TWO(3), 5)
  assert.equal(S.activeTab(s).id, a.id)
  assert.deepEqual(ids(S.shownTabs(s)), [b.id, a.id])
})

test('picking a tab from another desktop moves it to the current one', () => {
  const s = two()
  const a = S.createTab(s, { url: 'https://a.example' }, 1)
  S.setDesktops(s, TWO(1), 2)
  const b = S.createTab(s, { url: 'https://b.example' }, 3)
  assert.equal(a.desktopId, 3)
  assert.equal(S.activateTab(s, { id: a.id }, 4).desktopId, 1)
  assert.equal(S.activeTab(s).id, a.id)
  assert.deepEqual(ids(S.shownTabs(s)), [b.id, a.id])
  S.setDesktops(s, TWO(3), 5)
  assert.deepEqual(ids(S.shownTabs(s)), [])
})

test('tab cycling and closing stay within the current desktop', () => {
  const s = two()
  const a = S.createTab(s, { url: 'https://a.example' }, 1)
  S.setDesktops(s, TWO(1), 2)
  const b = S.createTab(s, { url: 'https://b.example' }, 3)
  const c = S.createTab(s, { url: 'https://c.example' }, 4)
  S.setDesktops(s, TWO(3), 5)
  const d = S.createTab(s, { url: 'https://d.example' }, 6)
  S.setDesktops(s, TWO(1), 7)
  S.activateTab(s, { id: b.id }, 8)
  assert.equal(S.cycleTab(s, { delta: 1 }, 9).id, c.id)
  assert.equal(S.cycleTab(s, { delta: 1 }, 10).id, b.id)
  assert.equal(S.selectTab(s, { index: -1 }, 11).id, c.id)
  assert.equal(S.selectTab(s, { index: 2 }, 12), null)
  S.closeTab(s, { id: c.id }, 13)
  assert.equal(S.activeTab(s).id, b.id, 'closing picks a neighbour on the same desktop')
  assert.deepEqual(ids(S.visibleTabs(s)), [a.id, b.id, d.id])
})

test('desktops that cannot be read leave Skiff as it is', () => {
  if (process.platform !== 'darwin') assert.equal(D.open({ systemPreferences: {} }), null)
  const s = two()
  S.setDesktops(s, null, 1)
  assert.equal(s.desktops, undefined)
  S.setDesktops(s, { current: 1, list: [] }, 2)
  assert.equal(s.desktops, undefined)
})
