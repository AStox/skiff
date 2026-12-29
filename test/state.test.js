'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const S = require('../src/state')

const HOUR = 3600e3
const ids = (list) => list.map((x) => x.id)
const sweep = (s, now, loading) => S.sweep(s, { loading }, now).archived
// A local time in January 2026.
const at = (day, hour, minute = 0) => new Date(2026, 0, day, hour, minute).getTime()

test('auto-archive takes every ordinary tab not shown since the daily hour, and never a favorite or the active tab', () => {
  const s = S.load()
  const fav = S.createTab(s, { url: 'fav.example' }, at(1, 20))
  S.setFavorite(s, { id: fav.id, favorite: true }, at(1, 20))
  const old = S.createTab(s, { url: 'old.example' }, at(1, 20))
  const edge = S.createTab(s, { url: 'edge.example' }, at(1, 20))
  const agent = S.createTab(s, { url: 'agent.example', agent: 'omp' }, at(1, 20))
  const active = S.createTab(s, { url: 'active.example' }, at(1, 20))
  for (const tab of s.tabs) tab.lastActiveAt = at(1, 20)
  edge.lastActiveAt = at(2, 5)
  Object.assign(agent, { agentState: 'idle', agentAt: at(2, 5, 30) })

  assert.deepEqual(sweep(s, at(2, 4, 59)), [])
  assert.deepEqual(sweep(s, at(2, 5)), [old.id])
  assert.deepEqual(sweep(s, at(3, 4, 59)), [])
  // Skiff was closed at five: the first sweep after it catches up.
  assert.deepEqual(sweep(s, at(3, 9)), [edge.id, agent.id])
  S.setSettings(s, { autoArchiveHour: 0 })
  assert.deepEqual(sweep(s, at(9, 0)), [])
  assert.deepEqual(ids(s.tabs), [fav.id, active.id])
  assert.deepEqual(ids(s.archive), [agent.id, edge.id, old.id])
})

test('autoArchiveHour -1 disables the sweep, and a saved autoArchiveHours of zero stays off', () => {
  const s = S.load()
  S.createTab(s, { url: 'a.example' }, 0)
  S.createTab(s, { url: 'b.example' }, 0)
  S.setSettings(s, { autoArchiveHour: -1 })
  assert.deepEqual(sweep(s, 1000 * HOUR), [])
  assert.equal(s.tabs.length, 2)
  for (const hour of [24, -2, 5.5, '5']) assert.throws(() => S.setSettings(s, { autoArchiveHour: hour }), { code: 'bad_params' })
  assert.deepEqual(S.load({ settings: { autoArchiveHours: 0 } }).settings, { ...S.load().settings, autoArchiveHour: -1 })
  assert.deepEqual(S.load({ settings: { autoArchiveHours: 12 } }).settings, S.load().settings)
  assert.equal(S.load(JSON.parse(JSON.stringify(S.persistable(s)))).settings.autoArchiveHour, -1)
})

test('close then restore returns the tab to its space and activates it', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const work = S.createSpace(s, { name: 'Work' })
  const tab = S.createTab(s, { url: 'https://example.com/a', spaceId: work.id }, 1)
  S.activateSpace(s, { id: home })
  S.closeTab(s, { id: tab.id }, 2)
  assert.equal(s.tabs.length, 0)
  assert.equal(s.activeTabBySpace[work.id], undefined)

  const back = S.restore(s, {}, 3)
  assert.deepEqual([back.id, back.spaceId, back.url], [tab.id, work.id, 'https://example.com/a'])
  assert.equal(s.activeSpaceId, work.id)
  assert.equal(s.activeTabBySpace[work.id], tab.id)
  assert.equal(s.archive.length, 0)
})

test('a page no address leads back to is never archived, swept, saved or moved to another session', () => {
  const s = S.load()
  const work = S.createSpace(s, { name: 'Work' })
  work.sessionPartition = 'persist:work'
  const home = s.spaces[0].id
  const kept = S.createTab(s, { url: 'kept.example', spaceId: home }, at(1, 20))
  const [blank, made] = ['about:blank', 'blob:https://bank.example/1b2c'].map((url) => S.createTab(s, { url, opened: true, spaceId: home }, at(1, 20)))
  assert.deepEqual([blank.url, made.url], ['about:blank', 'blob:https://bank.example/1b2c'])
  assert.throws(() => S.createTab(s, { url: 'about:blank' }, 0), { code: 'bad_params' })
  assert.deepEqual(ids(S.persistable(s).tabs), [kept.id])

  S.activateTab(s, { id: kept.id }, at(1, 21))
  for (const tab of [blank, made]) Object.assign(tab, { lastActiveAt: at(1, 20), status: 'active' })
  assert.deepEqual(sweep(s, at(3, 9)), [])
  S.moveTab(s, { id: made.id, spaceId: work.id }, at(3, 9))
  assert.deepEqual([made.spaceId, made.sessionPartition], [work.id, 'persist:main'])
  assert.deepEqual(S.closeTab(s, { id: blank.id }, at(3, 9)), { closed: blank.id })
  assert.deepEqual([ids(s.tabs).sort(), s.archive], [[kept.id, made.id].sort(), []])
})

test('restore falls back to the active space when the original space is gone', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const work = S.createSpace(s, { name: 'Work' })
  const tab = S.createTab(s, { url: 'example.com', spaceId: work.id }, 1)
  S.closeTab(s, { id: tab.id }, 2)
  S.removeSpace(s, { id: work.id }, 3)
  assert.equal(S.restore(s, { id: tab.id }, 4).spaceId, home)
  assert.equal(S.activeTab(s).id, tab.id)
})

test('removing a space archives its tabs, favorites included, and the last space is refused', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const work = S.createSpace(s, { name: 'Work' })
  const plain = S.createTab(s, { url: 'plain.example', spaceId: work.id }, 1)
  const fav = S.createTab(s, { url: 'fav.example', spaceId: work.id }, 1)
  S.setFavorite(s, { id: fav.id, favorite: true }, 1)

  S.removeSpace(s, { id: work.id }, 2)
  assert.deepEqual(ids(s.spaces), [home])
  assert.equal(s.activeSpaceId, home)
  assert.deepEqual(ids(s.archive), [fav.id, plain.id])
  assert.equal(s.tabs.length, 0)
  assert.throws(() => S.removeSpace(s, { id: home }, 3), { code: 'bad_params' })
})

test('a favorite stays in its space across activate, unfavorite and move', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const work = S.createSpace(s, { name: 'Work' })
  const fav = S.createTab(s, { url: 'fav.example', spaceId: work.id }, 1)
  const plain = S.createTab(s, { url: 'plain.example', spaceId: work.id }, 1)
  S.setFavorite(s, { id: fav.id, favorite: true }, 2)
  assert.deepEqual([ids(S.visibleTabs(s, work.id)), ids(S.visibleTabs(s, home))], [[fav.id, plain.id], []])

  S.activateSpace(s, { id: home })
  S.activateTab(s, { id: fav.id }, 3)
  assert.equal(s.activeSpaceId, work.id)
  S.activateSpace(s, { id: home })
  S.setFavorite(s, { id: fav.id, favorite: false }, 4)
  assert.equal(fav.spaceId, work.id)

  S.setFavorite(s, { id: fav.id, favorite: true }, 5)
  const other = S.createTab(s, { url: 'other.example', spaceId: home, activate: false }, 5)
  S.setFavorite(s, { id: other.id, favorite: true }, 5)
  S.moveTab(s, { id: fav.id, spaceId: home, index: 0 }, 6)
  assert.deepEqual([fav.spaceId, fav.favorite], [home, true])
  assert.deepEqual(ids(S.visibleTabs(s, home)), [fav.id, other.id])
  assert.deepEqual([S.activeTab(s).id, s.activeSpaceId], [fav.id, home])
})

test('imported favorites land in the first space of their setup, or in a normal space without one', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const item = (url) => ({ url, title: url })
  S.importSetup(s, { sessionPartition: 'persist:arc-a', favorites: [item('https://fav.example/')], spaces: [{ name: 'One', pinned: [], tabs: [] }, { name: 'Two', pinned: [], tabs: [item('https://tab.example/')] }] }, 1)
  assert.equal(s.tabs.find((t) => t.favorite).spaceId, s.spaces.find((x) => x.name === 'One').id)
  S.openIncognito(s)
  S.importSetup(s, { favorites: [item('https://loose.example/')], spaces: [] }, 2)
  assert.equal(s.tabs.find((t) => t.url === 'https://loose.example/').spaceId, home)
})

test('the incognito space is temporary: nothing in it is archived, moved across or persisted', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const kept = S.createTab(s, { url: 'kept.example' }, 0)
  const space = S.openIncognito(s)
  assert.equal(S.openIncognito(s), space)
  assert.deepEqual([s.activeSpaceId, space.incognito, space.name], [space.id, true, 'Incognito'])
  assert.equal(space.sessionPartition, 'persist:incognito', 'persistent, so the blocker can run in it')
  const [a, b] = ['a', 'b'].map((x) => S.createTab(s, { url: `${x}.example` }, 0))
  assert.equal(a.sessionPartition, space.sessionPartition)
  S.setCollapsed(s, { folder: 'Docs', collapsed: true })
  assert.throws(() => S.moveTab(s, { id: a.id, spaceId: home }, 1), { code: 'bad_params' })
  assert.throws(() => S.moveTab(s, { id: kept.id, spaceId: space.id }, 1), { code: 'bad_params' })
  kept.lastActiveAt = 1000 * HOUR
  assert.deepEqual(S.sweep(s, {}, 1000 * HOUR).archived, [])
  assert.deepEqual(S.closeTab(s, { id: a.id }, 2), { closed: a.id })
  assert.equal(s.archive.length, 0)

  const saved = S.persistable(s)
  assert.deepEqual([ids(saved.spaces), ids(saved.tabs), saved.activeSpaceId, saved.activeTabBySpace, saved.collapsed], [[home], [kept.id], home, { [home]: kept.id }, {}])
  assert.deepEqual(ids(s.tabs), [kept.id, b.id])
  assert.deepEqual(ids(S.load(JSON.parse(JSON.stringify(s))).spaces), [home])

  const work = S.createSpace(s, { name: 'Work' })
  const lost = S.createTab(s, { url: 'lost.example', spaceId: work.id, activate: false }, 3)
  S.removeSpace(s, { id: work.id }, 4)
  assert.equal(s.activeSpaceId, space.id)
  assert.equal(S.restore(s, { id: lost.id }, 5).spaceId, home)
  assert.throws(() => S.removeSpace(s, { id: home }, 6), { code: 'bad_params' })
  S.removeSpace(s, { id: space.id }, 7)
  assert.deepEqual([ids(s.spaces), ids(s.tabs), s.activeSpaceId, s.archive.length], [[home], [kept.id, lost.id], home, 0])
})

test('load keeps only saved favicon paths on tabs and archive entries', () => {
  const saved = `../favicons/${'a'.repeat(24)}.png`
  const tab = (id, favicon) => ({ id, spaceId: 'home', url: `https://${id}.example/`, favicon })
  const s = S.load({
    spaces: [{ id: 'home', name: 'Home', color: '#4f6bed' }],
    tabs: [tab('ok', saved), tab('remote', 'https://remote.example/favicon.ico'), tab('data', 'data:image/png;base64,AAAA'), tab('escape', '../favicons/../state.json'), tab('none')],
    archive: [tab('old', 'https://old.example/favicon.ico'), tab('kept', saved)]
  })
  assert.deepEqual([...s.tabs, ...s.archive].map((t) => t.favicon), [saved, '', '', '', '', '', saved])
  assert.equal(S.navigateTab(s, { id: 'ok', url: 'https://ok.example/next' }, 1).favicon, saved)
  assert.equal(S.navigateTab(s, { id: 'ok', url: 'https://elsewhere.example/' }, 2).favicon, '')
})

test('a tab opened from a plain tab nests under it; favorite, folder and foreign openers start a root', () => {
  const s = S.load()
  const work = S.createSpace(s, { name: 'Work' })
  const root = S.createTab(s, { url: 'root.example' }, 0)
  assert.equal(S.createTab(s, { url: 'child.example', parentId: root.id }, 0).parentId, root.id)
  const fav = S.createTab(s, { url: 'fav.example' }, 0)
  S.setFavorite(s, { id: fav.id, favorite: true }, 0)
  const filed = S.createTab(s, { url: 'filed.example' }, 0)
  S.setFolder(s, { id: filed.id, folder: 'Saved' }, 0)
  for (const parentId of [fav.id, filed.id, 'missing', undefined]) assert.equal('parentId' in S.createTab(s, { url: 'x.example', parentId }, 0), false)
  assert.equal('parentId' in S.createTab(s, { url: 'y.example', parentId: root.id, spaceId: work.id }, 0), false)
})

test('plain tabs show in trail order, and closing a middle tab hands its children to its parent', () => {
  const s = S.load()
  const open = (name, parent) => S.createTab(s, { url: `${name}.example`, parentId: parent?.id }, 0)
  const filed = open('filed')
  S.setFolder(s, { id: filed.id, folder: 'Saved' }, 0)
  const a = open('a')
  const b = open('b')
  const a1 = open('a1', a)
  const a1x = open('a1x', a1)
  const a2 = open('a2', a)
  const fav = open('fav')
  S.setFavorite(s, { id: fav.id, favorite: true }, 0)
  assert.deepEqual(ids(S.visibleTabs(s)), ids([fav, filed, a, a1, a1x, a2, b]))

  S.activateTab(s, { id: a.id }, 1)
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(() => S.cycleTab(s, { delta: 1 }, 2).id), ids([a1, a1x, a2, b, fav, a]))
  S.moveTab(s, { id: a2.id, index: 0 }, 3)
  assert.deepEqual(ids(S.visibleTabs(s)), ids([fav, filed, a, a2, a1, a1x, b]))

  S.activateTab(s, { id: a1.id }, 4)
  S.closeTab(s, {}, 5)
  assert.equal(S.activeTab(s).id, a1x.id)
  assert.equal(a1x.parentId, a.id)
  S.closeTab(s, { id: a.id }, 6)
  assert.deepEqual(['parentId' in a1x, 'parentId' in a2], [false, false])
  assert.deepEqual(ids(S.visibleTabs(s)), ids([fav, filed, b, a2, a1x]))
  assert.equal(s.archive.some((entry) => 'parentId' in entry), false)
  assert.equal('parentId' in S.restore(s, { id: a1.id }, 7), false)
})

test('filing in a folder, favoriting or moving a tab to another space detaches it from its trail', () => {
  const s = S.load()
  const work = S.createSpace(s, { name: 'Work' })
  for (const change of [
    (tab) => S.setFolder(s, { id: tab.id, folder: 'Saved' }, 1),
    (tab) => S.setFavorite(s, { id: tab.id, favorite: true }, 1),
    (tab) => S.moveTab(s, { id: tab.id, spaceId: work.id }, 1)
  ]) {
    const root = S.createTab(s, { url: 'root.example' }, 0)
    const middle = S.createTab(s, { url: 'middle.example', parentId: root.id }, 0)
    const leaf = S.createTab(s, { url: 'leaf.example', parentId: middle.id }, 0)
    change(middle)
    assert.deepEqual(['parentId' in middle, leaf.parentId], [false, root.id])
  }
})

test('load drops a parentId that is missing, crosses spaces, names a folder or favorite tab, or loops', () => {
  const tab = (id, fields) => ({ id, spaceId: 'home', url: `https://${id}.example/`, ...fields })
  const s = S.load({
    spaces: [{ id: 'home', name: 'Home', color: '#4f6bed' }, { id: 'work', name: 'Work', color: '#4f6bed' }],
    folders: [{ id: 'f1', name: 'Docs', spaceId: 'home', parentId: null }],
    tabs: [
      tab('root'), tab('ok', { parentId: 'root' }), tab('orphan', { parentId: 'missing' }), tab('far', { parentId: 'root', spaceId: 'work' }),
      tab('filed', { folderId: 'f1' }), tab('underFiled', { parentId: 'filed' }), tab('fav', { favorite: true, parentId: 'root' }),
      tab('x', { parentId: 'y' }), tab('y', { parentId: 'x' }), tab('self', { parentId: 'self' })
    ]
  })
  assert.deepEqual(s.tabs.filter((t) => t.parentId).map((t) => [t.id, t.parentId]), [['ok', 'root'], ['y', 'x']])
  assert.deepEqual(ids(S.visibleTabs(s, 'home')), ['fav', 'filed', 'root', 'ok', 'orphan', 'underFiled', 'x', 'y', 'self'])
})

test('resolveInput turns addresses into URLs and everything else into a search', () => {
  const search = 'https://www.google.com/search?q=%s'
  assert.equal(S.resolveInput('example.com', search), 'https://example.com/')
  assert.equal(S.resolveInput('localhost:3000/x', search), 'http://localhost:3000/x')
  assert.equal(S.resolveInput('http://example.com/a?b=1', search), 'http://example.com/a?b=1')
  assert.equal(S.resolveInput('how to row a skiff', search), 'https://www.google.com/search?q=how%20to%20row%20a%20skiff')
  assert.equal(S.resolveInput('skiff', search), 'https://www.google.com/search?q=skiff')
})

test('a saved shell choice is dropped on load', () => {
  assert.equal('shell' in S.load().settings, false)
  for (const shell of ['default', 'quiet', 'layer']) assert.equal('shell' in S.load({ settings: { shell } }).settings, false)
})

test('search defaults to Google and an old saved DuckDuckGo default moves to Google once', () => {
  const ddg = 'https://duckduckgo.com/?q=%s'
  const google = 'https://www.google.com/search?q=%s'
  assert.equal(S.load().settings.searchUrl, google)
  const old = S.load({ settings: { autoArchiveHours: 12, searchUrl: ddg, shell: 'default' } })
  assert.equal(old.settings.searchUrl, google)
  assert.equal(S.load({ settings: { searchUrl: 'https://kagi.com/search?q=%s' } }).settings.searchUrl, 'https://kagi.com/search?q=%s')
})

test('a DuckDuckGo search engine chosen after the move survives restarts', () => {
  const ddg = 'https://duckduckgo.com/?q=%s'
  const s = S.load({ settings: { searchUrl: ddg } })
  S.setSettings(s, { searchUrl: ddg })
  const once = S.load(JSON.parse(JSON.stringify(s)))
  assert.equal(once.settings.searchUrl, ddg)
  assert.equal(S.load(JSON.parse(JSON.stringify(once))).settings.searchUrl, ddg)
})

test('navigation refuses anything that is not http or https', () => {
  const s = S.load()
  const tab = S.createTab(s, { url: 'example.com' }, 1)
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings', 'about:blank']) {
    assert.throws(() => S.createTab(s, { url }, 2), { code: 'bad_params' })
    assert.throws(() => S.navigateTab(s, { id: tab.id, url }, 2), { code: 'bad_params' })
  }
  assert.equal(s.tabs.length, 1)
  assert.equal(tab.url, 'https://example.com/')
})

test('a folder tab survives the sweep and is not automatically favorited', () => {
  const s = S.load()
  const filed = S.createTab(s, { url: 'filed.example' }, 0)
  S.setFolder(s, { id: filed.id, folder: ' Docs ' }, 0)
  const plain = S.createTab(s, { url: 'plain.example' }, 0)
  const active = S.createTab(s, { url: 'active.example' }, 0)
  assert.equal(filed.folder, 'Docs')
  assert.equal(filed.favorite, false)
  assert.equal(s.folders[0].favorite, undefined)
  assert.deepEqual(sweep(s, 1000 * HOUR), [plain.id])
  assert.deepEqual(ids(s.tabs), [filed.id, active.id])
})

test('closing a folder or favorite tab keeps it and shows the most recent ordinary tab', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const [recent, stale, filed, fav] = ['recent', 'stale', 'filed', 'fav'].map((x) => S.createTab(s, { url: `${x}.example` }, 0))
  S.setFolder(s, { id: filed.id, folder: 'Docs' }, 0)
  S.setFavorite(s, { id: fav.id, favorite: true }, 0)

  for (const tab of [filed, fav]) {
    S.activateTab(s, { id: tab.id }, 1)
    recent.lastActiveAt = 5
    stale.lastActiveAt = 2
    assert.deepEqual(S.closeTab(s, {}, 6), { unloaded: tab.id })
    assert.equal(s.activeTabBySpace[home], recent.id)
  }
  assert.deepEqual(ids(s.tabs), [recent.id, stale.id, filed.id, fav.id])
  assert.equal(s.archive.length, 0)
})

test('closing the last ordinary tab never brings a favorite or folder tab forward', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const [fav, filed, tab] = ['fav', 'filed', 'tab'].map((x) => S.createTab(s, { url: `${x}.example` }, 0))
  S.setFavorite(s, { id: fav.id, favorite: true }, 0)
  S.setFolder(s, { id: filed.id, folder: 'Docs' }, 0)
  S.activateTab(s, { id: tab.id }, 1)
  assert.deepEqual(S.closeTab(s, {}, 2), { archived: tab.id })
  assert.equal(s.activeTabBySpace[home], undefined)
})

test('moving spaces changes their order without moving tabs, sessions or the active selection', () => {
  const s = S.load()
  const home = s.spaces[0]
  const work = S.createSpace(s, { name: 'Work' })
  const reading = S.createSpace(s, { name: 'Reading' })
  work.sessionPartition = 'persist:arc-work'
  const tab = S.createTab(s, { url: 'https://example.com', spaceId: work.id }, 1)
  S.setCollapsed(s, { spaceId: work.id, folder: 'Docs', collapsed: true })
  const contents = structuredClone({ tabs: s.tabs, activeTabBySpace: s.activeTabBySpace, collapsed: s.collapsed })

  S.moveSpace(s, { id: work.id, index: 2 })
  assert.deepEqual(ids(s.spaces), [home.id, reading.id, work.id])
  assert.equal(s.activeSpaceId, work.id)
  assert.equal(S.activeTab(s).id, tab.id)
  assert.equal(s.spaces[2].sessionPartition, 'persist:arc-work')
  assert.deepEqual({ tabs: s.tabs, activeTabBySpace: s.activeTabBySpace, collapsed: s.collapsed }, contents)

  const restored = S.load(JSON.parse(JSON.stringify(s)))
  assert.deepEqual(ids(restored.spaces), [home.id, reading.id, work.id])
  S.moveSpace(restored, { id: work.id, index: 0 })
  assert.deepEqual(ids(restored.spaces), [work.id, home.id, reading.id])
  S.cycleSpace(restored, { delta: 1 })
  assert.equal(restored.activeSpaceId, home.id)
})

test('space moves clamp boundaries and reject invalid requests without mutation', () => {
  const s = S.load()
  const home = s.spaces[0]
  const work = S.createSpace(s, { name: 'Work' })
  S.moveSpace(s, { id: home.id, index: 99 })
  assert.deepEqual(ids(s.spaces), [work.id, home.id])
  S.moveSpace(s, { id: home.id, index: -1 })
  assert.deepEqual(ids(s.spaces), [home.id, work.id])
  const before = structuredClone(s)
  for (const index of [undefined, NaN, Infinity, 0.5, '1', null]) {
    assert.throws(() => S.moveSpace(s, { id: home.id, index }), { code: 'bad_params' })
    assert.deepEqual(s, before)
  }
  assert.throws(() => S.moveSpace(s, { id: 'missing', index: 0 }), { code: 'not_found' })
  assert.deepEqual(s, before)
  S.removeSpace(s, { id: work.id }, 1)
  S.moveSpace(s, { id: home.id, index: 1 })
  assert.deepEqual(ids(s.spaces), [home.id])
})

test('imported background persists, repeat import preserves edits, and color overrides survive restart', () => {
  const theme = { light: { color: '#e6f0ff', colors: ['#4b79f8', '#f7cc35'], overlayColors: ['#00000000'], intensity: .38 }, dark: { color: '#051429' } }
  const setup = { favorites: [], sessionPartition: 'persist:arc-fixture', spaces: [{ name: 'Arc space', sourceId: 'source-space', color: '#4b79f8', background: theme, pinned: [], tabs: [] }] }
  const s = S.load()
  S.importSetup(s, setup, 1)
  const space = s.spaces[1]
  assert.deepEqual(space.background, theme)
  assert.notEqual(space.background, theme)
  S.updateSpace(s, { id: space.id, name: 'My name' })
  S.importSetup(s, { ...setup, spaces: [{ ...setup.spaces[0], background: { light: { color: '#ff0000' } } }] }, 2)
  assert.deepEqual(space.background, theme)
  assert.equal(space.name, 'My name')
  assert.throws(() => S.updateSpace(s, { id: space.id, color: 'url(x)' }), { code: 'bad_params' })
  assert.deepEqual(space.background, theme)
  S.updateSpace(s, { id: space.id, color: space.color })
  assert.equal(space.background, null, 'even choosing the same accent explicitly removes the imported background')
  const restored = S.load(JSON.parse(JSON.stringify(s)))
  S.importSetup(restored, setup, 3)
  assert.equal(restored.spaces[1].background, null)
  assert.equal(restored.spaces.length, 2)
  assert.equal(restored.spaces[0].background, undefined)
})

test('old import backgrounds backfill only with matching source, partition and unchanged accent', () => {
  const theme = { light: { color: '#e6f0ff' }, dark: { color: '#001040' } }
  const source = { name: 'Arc space', sourceId: 'source-space', color: '#4b79f8', background: theme, pinned: [], tabs: [] }
  const setup = { favorites: [], sessionPartition: 'persist:arc-fixture', spaces: [source] }
  for (const change of [{}, { color: '#ff0000' }, { arcSourceId: undefined }, { background: null }, { sessionPartition: 'persist:other' }]) {
    const s = S.load()
    const old = S.createSpace(s, { name: source.name, color: source.color })
    Object.assign(old, { arcSourceId: source.sourceId, sessionPartition: setup.sessionPartition }, change)
    S.importSetup(s, setup, 1)
    assert.deepEqual(old.background, Object.keys(change).length ? change.background : theme)
  }
  const s = S.load()
  S.importSetup(s, { ...setup, spaces: [{ ...source, background: undefined }] }, 1)
  S.updateSpace(s, { id: s.spaces[1].id, name: 'Renamed before backfill' })
  S.importSetup(s, setup, 2)
  assert.deepEqual(s.spaces[1].background, theme)
})

test('invalid persisted and imported background data is discarded at the state boundary', () => {
  const valid = { color: '#112233', colors: ['#123456'], overlayColors: [], intensity: .5 }
  for (const layer of [
    { color: 'url(https://evil.example)' }, { ...valid, colors: ['#123456; color:red'] },
    { ...valid, intensity: '0.5' }, { ...valid, intensity: NaN }, { ...valid, intensity: -1 },
    { ...valid, overlayColors: ['var(--x)'] }, { ...valid, colors: Array(17).fill('#123456') }
  ]) {
    const s = S.load({ spaces: [{ id: 's1', name: 'Bad', color: '#112233', background: { light: layer } }] })
    assert.equal(s.spaces[0].background, null)
    S.importSetup(s, { favorites: [], spaces: [{ name: 'Imported', background: { light: layer }, pinned: [], tabs: [] }] }, 1)
    assert.equal(s.spaces[1].background, undefined)
  }
  const s = S.load({ spaces: [{ id: 's1', name: 'Safe', color: '#112233', background: { light: { ...valid, css: 'url(x)' }, malicious: 'url(x)' } }] })
  assert.deepEqual(s.spaces[0].background, { light: valid })
})

test('a saved shortcut map gains new defaults and keeps its overrides', () => {
  const s = S.load({ settings: { shortcuts: { 'CmdOrCtrl+W': { method: 'tabs.reload' }, 'Alt+X': { method: 'tabs.back' } } } })
  assert.deepEqual(s.settings.shortcuts['CmdOrCtrl+W'], { method: 'tabs.reload' })
  assert.deepEqual(s.settings.shortcuts['Alt+X'], { method: 'tabs.back' })
  assert.deepEqual(s.settings.shortcuts['CmdOrCtrl+Shift+C'], { method: 'tabs.copyUrl' })
})

test('global shortcuts gain the default on load, keep overrides, and are validated like shortcuts', () => {
  assert.deepEqual(S.load({}).settings.globalShortcuts['Alt+Space'], { method: 'ui.emit', params: { name: 'new-tab' } })
  const s = S.load({ settings: { globalShortcuts: { 'Alt+Space': { method: 'tabs.back' }, 'Alt+X': { method: 'tabs.forward' } } } })
  assert.deepEqual(s.settings.globalShortcuts, { 'Alt+Space': { method: 'tabs.back' }, 'Alt+X': { method: 'tabs.forward' } })
  assert.throws(() => S.setSettings(s, { globalShortcuts: { 'Alt+Y': 'tabs.back' } }), /globalShortcuts must map/)
  assert.deepEqual(s.settings.globalShortcuts['Alt+X'], { method: 'tabs.forward' })
})

test('a browser identity saved by an earlier version is dropped from settings, tabs and the archive', () => {
  const s = S.load({
    spaces: [{ id: 's1', name: 'Home', color: '#8b5cf6' }],
    settings: { browserIdentity: { 'persist:main': 'native' } },
    tabs: [{ id: 't1', spaceId: 's1', url: 'https://example.org/', title: 'x', browserIdentity: 'native' }],
    archive: [{ id: 't2', spaceId: 's1', url: 'https://example.org/2', title: 'y', browserIdentity: null }]
  })
  for (const item of [s.settings, s.tabs[0], s.archive[0]]) assert.equal('browserIdentity' in item, false)
})

test('agent settings default to none, migrate the old single command and the old Cmd+J', () => {
  const s = S.load()
  assert.deepEqual(s.settings.ai, { agents: [], agent: '', model: '', effort: '', machine: '' })
  assert.deepEqual(s.settings.shortcuts['CmdOrCtrl+J'], { method: 'ui.emit', params: { name: 'ask-agent' } })
  assert.deepEqual(S.load({ settings: { ai: { command: '  /opt/bin/omp acp  ' } } }).settings.ai, { agents: [{ name: 'omp', command: '/opt/bin/omp acp' }], agent: 'omp', model: '', effort: '', machine: '' })
  assert.deepEqual(S.load({ settings: { ai: { command: "'/usr/bin/gemini' --acp" } } }).settings.ai.agents[0].name, 'gemini')
  assert.deepEqual(S.load({ settings: { ai: { command: '  ' } } }).settings.ai, { agents: [], agent: '', model: '', effort: '', machine: '' })
  for (const ai of ['broken', { agents: 'x' }, { agents: [{ name: 'a', command: 'b' }], agent: 'z' }]) assert.deepEqual(S.load({ settings: { ai } }).settings.ai, { agents: [], agent: '', model: '', effort: '', machine: '' })
  const kept = { agents: [{ name: 'omp', command: 'omp acp' }], agent: 'omp', model: 'm', effort: 'high', machine: '' }
  assert.deepEqual(S.load({ settings: { ai: kept } }).settings.ai, kept)
  const old = { 'CmdOrCtrl+J': { method: 'ui.emit', params: { name: 'toggle-ai' } } }
  assert.deepEqual(S.load({ settings: { shortcuts: old } }).settings.shortcuts['CmdOrCtrl+J'], { method: 'ui.emit', params: { name: 'ask-agent' } })
  const mine = { 'CmdOrCtrl+J': { method: 'tabs.reload' } }
  assert.deepEqual(S.load({ settings: { shortcuts: mine } }).settings.shortcuts['CmdOrCtrl+J'], { method: 'tabs.reload' })
})

test('the saved Cmd+Shift+N incognito.open binding becomes the toggle; a custom binding stays', () => {
  assert.deepEqual(S.load().settings.shortcuts['CmdOrCtrl+Shift+N'], { method: 'incognito.toggle' })
  const old = { 'CmdOrCtrl+Shift+N': { method: 'incognito.open' } }
  assert.deepEqual(S.load({ settings: { shortcuts: old } }).settings.shortcuts['CmdOrCtrl+Shift+N'], { method: 'incognito.toggle' })
  const mine = { 'CmdOrCtrl+Shift+N': { method: 'tabs.reload' } }
  assert.deepEqual(S.load({ settings: { shortcuts: mine } }).settings.shortcuts['CmdOrCtrl+Shift+N'], { method: 'tabs.reload' })
})

test('agent settings are validated, trimmed and merged into the current ones', () => {
  const s = S.load()
  S.setSettings(s, { ai: { agents: [{ name: ' omp ', command: '  omp acp  ', extra: 1 }, { name: 'Gemini', command: 'gemini --acp' }] } })
  assert.deepEqual(s.settings.ai, { agents: [{ name: 'omp', command: 'omp acp' }, { name: 'Gemini', command: 'gemini --acp' }], agent: 'omp', model: '', effort: '', machine: '' })
  S.setSettings(s, { ai: { model: 'fake-large' } })
  S.setSettings(s, { ai: { agent: 'Gemini', effort: 'high' } })
  assert.deepEqual({ ...s.settings.ai, agents: s.settings.ai.agents.length }, { agents: 2, agent: 'Gemini', model: 'fake-large', effort: 'high', machine: '' })
  S.setSettings(s, { ai: { agents: [{ name: 'omp', command: 'omp acp' }] } })
  assert.equal(s.settings.ai.agent, 'omp')
  const agent = (name, command = 'x') => ({ name, command })
  for (const ai of [
    null, 'omp acp', { agents: 'x' }, { agents: Array.from({ length: 11 }, (_, i) => agent(`a${i}`)) },
    { agents: [agent('')] }, { agents: [agent('n'.repeat(41))] }, { agents: [agent('a', '  ')] }, { agents: [agent('a', 'c'.repeat(501))] },
    { agents: [agent('Omp'), agent('omp')] }, { agent: 'nobody' }, { model: 3 }, { effort: 'e'.repeat(201) }
  ]) assert.throws(() => S.setSettings(s, { ai }), { code: 'bad_params' })
  assert.deepEqual(s.settings.ai, { agents: [{ name: 'omp', command: 'omp acp' }], agent: 'omp', model: 'fake-large', effort: 'high', machine: '' })
  S.setSettings(s, { ai: { agents: Array.from({ length: 10 }, (_, i) => agent(`a${i}`, 'c'.repeat(500))), agent: '' } })
  assert.equal(s.settings.ai.agents.length, 10)
  assert.equal(s.settings.ai.agent, '')
})

test('chat tabs load only with a valid chat, keep it through the archive and become web tabs when navigated', () => {
  const s = S.load()
  const page = S.createTab(s, { url: 'https://a.example/' }, 0)
  const chat = S.createTab(s, { parentId: page.id }, 1, { id: 'c0123456789ab', agent: 'omp', title: 'Hello', favicon: '../favicons/0123456789abcdef01234567.svg' })
  assert.deepEqual({ url: chat.url, title: chat.title, chat: chat.chat, parentId: chat.parentId, active: S.activeTab(s) === chat }, { url: 'skiff://chat/c0123456789ab', title: 'Hello', chat: { agent: 'omp', sessionId: null }, parentId: page.id, active: true })
  chat.chat.sessionId = 'sess-1'
  const spaceId = s.spaces[0].id
  const tab = (id, url, extra) => ({ id, spaceId, url, title: id, favicon: '', ...extra })
  const loaded = S.load({ ...S.persistable(s), tabs: [
    ...S.persistable(s).tabs,
    tab('t1', 'skiff://chat/c0123456789aa'),
    tab('t2', 'skiff://chat/nothex', { chat: { agent: '', sessionId: null } }),
    tab('t3', 'skiff://chat/c0123456789ac', { chat: { agent: 3, sessionId: null } }),
    tab('t4', 'skiff://settings', { chat: { agent: '', sessionId: null } }),
    tab('t5', 'https://b.example/', { chat: { agent: '', sessionId: null } })
  ] })
  assert.deepEqual(loaded.tabs.map((t) => [t.title, t.chat]), [['https://a.example/', undefined], ['Hello', { agent: 'omp', sessionId: 'sess-1' }], ['t5', undefined]])
  assert.equal(loaded.tabs[1].favicon, '../favicons/0123456789abcdef01234567.svg')

  S.closeTab(loaded, { id: chat.id }, 2)
  assert.deepEqual(loaded.archive[0].chat, { agent: 'omp', sessionId: 'sess-1' })
  const again = S.load({ ...S.persistable(loaded), archive: [...loaded.archive, { id: 'x', spaceId, url: 'skiff://chat/c0123456789ad', title: 'Lost' }] })
  assert.deepEqual(again.archive.map((a) => a.title), ['Hello'])
  const back = S.restore(again, {}, 3)
  assert.deepEqual([back.url, back.chat], ['skiff://chat/c0123456789ab', { agent: 'omp', sessionId: 'sess-1' }])
  const web = S.navigateTab(again, { id: back.id, url: 'b.example' }, 4)
  assert.deepEqual([web.url, web.chat, web.title, web.favicon], ['https://b.example/', undefined, 'https://b.example/', ''])
  assert.throws(() => S.createTab(again, { url: 'skiff://chat/c0123456789ab' }, 5), { code: 'bad_params' })
})

test('a chat records its machine through save, load and the archive; a chat without one stays on this machine', () => {
  const s = S.load()
  const far = S.createTab(s, {}, 1, { id: 'c0123456789ab', agent: 'omp', machine: 'host_abc', title: 'Far', favicon: '../favicons/0123456789abcdef01234567.svg' })
  const near = S.createTab(s, {}, 2, { id: 'c0123456789ac', agent: 'omp', machine: '', title: 'Near', favicon: '../favicons/0123456789abcdef01234567.svg' })
  assert.deepEqual([far.chat, near.chat], [{ agent: 'omp', machine: 'host_abc', sessionId: null }, { agent: 'omp', sessionId: null }])
  const loaded = S.load(JSON.parse(JSON.stringify(S.persistable(s))))
  assert.deepEqual(loaded.tabs.map((t) => t.chat.machine), ['host_abc', undefined])
  S.closeTab(loaded, { id: far.id }, 3)
  assert.equal(S.restore(S.load(JSON.parse(JSON.stringify(S.persistable(loaded)))), {}, 4).chat.machine, 'host_abc')
  S.setSettings(s, { ai: { machine: 'host_abc' } })
  assert.equal(s.settings.ai.machine, 'host_abc')
  assert.throws(() => S.setSettings(s, { ai: { machine: 'm'.repeat(201) } }), { code: 'bad_params' })
  assert.throws(() => S.setSettings(s, { ai: { machine: 3 } }), { code: 'bad_params' })
})

test('selectTab shows a tab by its place in Ctrl+Tab order', () => {
  const s = S.load()
  const open = (name) => S.createTab(s, { url: `${name}.example` }, 0)
  const filed = open('filed')
  S.setFolder(s, { id: filed.id, folder: 'Docs' }, 0)
  const a = open('a')
  const b = open('b')
  const fav = open('fav')
  S.setFavorite(s, { id: fav.id, favorite: true }, 0)
  assert.equal(S.selectTab(s, { index: 0 }, 1).id, fav.id)
  assert.equal(S.selectTab(s, { index: 1 }, 1).id, a.id)
  assert.equal(S.selectTab(s, { index: -1 }, 1).id, b.id)
  assert.equal(S.selectTab(s, { index: 3 }, 2), null)
  assert.equal(S.activeTab(s).id, b.id)
  for (const index of [undefined, 1.5, '1']) assert.throws(() => S.selectTab(s, { index }, 3), { code: 'bad_params' })
})

test('previousTab goes back and forth between two tabs, further back when pressed again at once, and only to a tab that is still there', () => {
  const s = S.load()
  const open = (name, params) => S.createTab(s, { url: `${name}.example`, ...params }, 0)
  assert.equal(S.previousTab(s, {}, 0), null)
  const [form, mail, link] = ['form', 'mail', 'link'].map((name) => open(name))
  open('behind', { activate: false })
  const go = (now) => S.previousTab(s, {}, now)?.id
  const next = (now) => S.previousTabId(s, now)

  assert.equal(next(0), mail.id)
  assert.deepEqual([go(1000), next(1000), next(2000)], [mail.id, form.id, link.id])
  assert.equal(go(2000), link.id)

  // Two quick presses reach the form; the way back is then where they started, and past the end the walk starts over.
  assert.deepEqual([go(5000), go(5300)], [mail.id, form.id])
  assert.equal(next(9000), link.id)
  assert.deepEqual([go(9000), go(9100), go(9200)], [link.id, mail.id, form.id])

  // A pick in between ends the walk.
  assert.equal(go(20000), link.id)
  S.activateTab(s, { id: mail.id }, 20100)
  assert.equal(go(20200), link.id)

  // Closing the tab in front leads back past it; a closed favorite is no way back.
  S.closeTab(s, { id: link.id }, 30000)
  assert.equal(next(31000), mail.id)
  S.setFavorite(s, { id: mail.id, favorite: true }, 31000)
  s.deskSize = { width: 1440, height: 900 }
  S.activateTab(s, { id: mail.id }, 31000)
  S.closeTab(s, { id: mail.id }, 31000)
  S.activateTab(s, { id: form.id }, 31000)
  assert.notEqual(next(32000), mail.id)

  // The incognito space keeps its tabs to itself, and nothing of this is saved.
  S.openIncognito(s)
  const secret = open('secret')
  assert.equal(next(40000), null)
  S.activateTab(s, { id: form.id }, 40000)
  assert.notEqual(next(41000), secret.id)
  assert.deepEqual([S.persistable(s).recentTabs, S.persistable(s).tabWalk], [undefined, undefined])
})

test('desk.place validates the rect, keeps it and brings the tab to the front of its space', () => {
  const s = S.load()
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const b = S.createTab(s, { url: 'b.example' }, 1)
  for (const bad of [{ x: 0, y: 0, width: 239, height: 160 }, { x: 0, y: 0, width: 240, height: 159 }, { x: NaN, y: 0, width: 300, height: 200 }, { x: 0, y: '1', width: 300, height: 200 }, { x: 0, y: 0, width: Infinity, height: 200 }]) {
    assert.throws(() => S.placeDesk(s, { id: a.id, ...bad }), { code: 'bad_params' })
  }
  assert.equal(a.desk, undefined)
  assert.throws(() => S.placeDesk(s, { id: 'nope', x: 0, y: 0, width: 300, height: 200 }), { code: 'not_found' })

  S.placeDesk(s, { id: a.id, x: -20, y: 10.5, width: 240, height: 160 })
  assert.deepEqual(a.desk, { x: -20, y: 10.5, width: 240, height: 160, z: 1 })
  S.placeDesk(s, { x: 100, y: 100, width: 600, height: 400 })
  assert.deepEqual(b.desk, { x: 100, y: 100, width: 600, height: 400, z: 2 })
  assert.deepEqual(ids(S.deskTabs(s)), [a.id, b.id])
  S.placeDesk(s, { id: a.id, x: 0, y: 0, width: 300, height: 200 })
  assert.deepEqual(ids(S.deskTabs(s)), [b.id, a.id])
  assert.equal(a.desk.z, 3)
  // Moving the frontmost tab again keeps it in front without growing z.
  S.placeDesk(s, { id: a.id, x: 5, y: 5, width: 300, height: 200 })
  assert.equal(a.desk.z, 3)
})

test('activating a desk tab brings it to the front; z is one order across spaces', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const work = S.createSpace(s, { name: 'Work' })
  const rect = { x: 0, y: 0, width: 300, height: 200 }
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const b = S.createTab(s, { url: 'b.example' }, 1)
  const c = S.createTab(s, { url: 'c.example' }, 1)
  const w = S.createTab(s, { url: 'w.example', spaceId: work.id, activate: false }, 1)
  const homeOrder = () => ids(S.deskTabs(s, home).filter((t) => t.spaceId === home))
  for (const tab of [a, b, c]) S.placeDesk(s, { id: tab.id, ...rect })
  S.placeDesk(s, { id: w.id, ...rect })
  assert.equal(w.desk.z, 4)
  S.activateTab(s, { id: a.id }, 2)
  assert.deepEqual(homeOrder(), [b.id, c.id, a.id])
  S.cycleTab(s, { delta: 1 }, 3)
  assert.deepEqual(homeOrder(), [c.id, a.id, b.id])
  S.selectTab(s, { index: 2 }, 4)
  assert.deepEqual(homeOrder(), [a.id, b.id, c.id])
  const plain = S.createTab(s, { url: 'plain.example' }, 5)
  assert.equal(plain.desk, undefined)
  assert.deepEqual(homeOrder(), [a.id, b.id, c.id])
  S.activateTab(s, { id: w.id }, 6)
  assert.equal(S.deskTabs(s, home).at(-1), w)
  assert.equal(s.activeSpaceId, work.id)
})

test('every ordinary tab is a window; favorites and folder tabs only while active or once activated on a desk', () => {
  const s = S.load()
  const rect = { x: 0, y: 0, width: 300, height: 200 }
  const fav = S.createTab(s, { url: 'fav.example', activate: false }, 1)
  S.setFavorite(s, { id: fav.id, favorite: true }, 1)
  const filed = S.createTab(s, { url: 'filed.example', activate: false }, 1)
  S.setFolder(s, { id: filed.id, folder: 'Docs' }, 1)
  const a = S.createTab(s, { url: 'a.example', activate: false }, 1)
  const b = S.createTab(s, { url: 'b.example', activate: false }, 1)
  const c = S.createTab(s, { url: 'c.example', activate: false }, 1)
  assert.deepEqual(ids(S.shownTabs(s)), [a.id, b.id, c.id])
  // Placed tabs stack above unplaced ones by z; the active tab is in front of all.
  S.placeDesk(s, { id: a.id, ...rect })
  assert.deepEqual(ids(S.shownTabs(s)), [b.id, c.id, a.id])
  S.activateTab(s, { id: b.id }, 2)
  assert.deepEqual(ids(S.shownTabs(s)), [c.id, a.id, b.id])
  assert.equal(b.desk, undefined)
  // Outside a desk window an active favorite is shown but gets no window of its own.
  S.activateTab(s, { id: fav.id }, 3)
  assert.equal(fav.desk, undefined)
  assert.deepEqual(ids(S.shownTabs(s)), [b.id, c.id, a.id, fav.id])
  S.activateTab(s, { id: b.id }, 4)
  assert.deepEqual(ids(S.shownTabs(s)), [c.id, a.id, b.id])
  s.deskSize = { width: 1000, height: 800 }
  S.activateTab(s, { id: filed.id }, 5)
  assert.deepEqual(filed.desk, { ...S.defaultDesk(s, filed), z: 2 })
  S.activateTab(s, { id: b.id }, 6)
  assert.deepEqual(ids(S.shownTabs(s)), [c.id, a.id, filed.id, b.id])
})

test('one desk: every ordinary space shows together, switching space changes neither active tab nor z-order, incognito stays apart', () => {
  const s = S.load()
  s.deskSize = { width: 1000, height: 800 }
  const home = s.activeSpaceId
  const work = S.createSpace(s, { name: 'Work' })
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const w = S.createTab(s, { url: 'w.example', spaceId: work.id }, 2)
  assert.equal(s.activeSpaceId, work.id)
  assert.deepEqual(ids(S.shownTabs(s)), [a.id, w.id])
  const zs = [a.desk.z, w.desk.z]
  S.activateSpace(s, { id: home })
  assert.equal(s.activeSpaceId, home, 'new tabs will target home')
  assert.equal(S.activeTab(s).id, w.id, 'active tab does not change when picking another ordinary space')
  assert.deepEqual(ids(S.shownTabs(s)), [a.id, w.id], 'z-order does not change')
  assert.deepEqual([a.desk.z, w.desk.z], zs)
  S.activateTab(s, { id: a.id }, 3)
  assert.equal(s.activeSpaceId, home)
  assert.deepEqual(ids(S.shownTabs(s)), [w.id, a.id])
  const secret = S.openIncognito(s)
  const p = S.createTab(s, { url: 'p.example', spaceId: secret.id }, 4)
  assert.deepEqual(ids(S.shownTabs(s)), [p.id], 'only incognito while it is active')
  S.activateSpace(s, { id: work.id })
  assert.deepEqual(ids(S.shownTabs(s)), [w.id, a.id], 'ordinary windows come back in their exact order and incognito stays away')
  assert.equal(S.activeTab(s).id, a.id, 'restores the ordinary tab that was active before incognito')
})

test('hiding the active window hands focus to the next shown window on the desk across spaces', () => {
  const s = S.load()
  s.deskSize = { width: 1000, height: 800 }
  const work = S.createSpace(s, { name: 'Work' })
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const b = S.createTab(s, { url: 'b.example' }, 2)
  const w = S.createTab(s, { url: 'w.example', spaceId: work.id, activate: false }, 3)
  S.hideDesk(s, { id: b.id })
  assert.equal(S.activeTab(s).id, w.id)
  assert.equal(s.activeSpaceId, work.id)
  S.hideDesk(s, { id: w.id })
  assert.equal(S.activeTab(s).id, a.id)
  S.hideDesk(s, { id: a.id })
  assert.equal(S.activeTab(s), undefined)
})

test('a save from before spaces shared the desk keeps other spaces\' unplaced windows off it until explicitly activated', () => {
  const raw = S.persistable(S.load())
  const home = raw.spaces[0].id
  raw.spaces.push({ id: 'sw', name: 'Work', color: '#123456' })
  const rect = { x: 5, y: 5, width: 400, height: 300, z: 1 }
  raw.tabs = [
    { id: 'h1', spaceId: home, url: 'https://h1.example/', title: '', favicon: '' },
    { id: 'p1', spaceId: 'sw', url: 'https://p1.example/', title: '', favicon: '', desk: rect },
    { id: 'u1', spaceId: 'sw', url: 'https://u1.example/', title: '', favicon: '' },
    { id: 'u2', spaceId: 'sw', url: 'https://u2.example/', title: '', favicon: '' }
  ]
  raw.activeSpaceId = home
  raw.activeTabBySpace = { [home]: 'h1', sw: 'u1' }
  const s = S.load(raw)
  assert.deepEqual(ids(S.shownTabs(s)), ['p1', 'h1'])
  S.activateSpace(s, { id: 'sw' })
  assert.deepEqual(ids(S.shownTabs(s)), ['p1', 'h1'], 'selecting another space never unhides windows')
  S.activateTab(s, { id: 'u1' }, 2)
  assert.deepEqual(ids(S.shownTabs(s)), ['h1', 'p1', 'u1'])
})

test('desk.hide keeps the tab, takes the default rect, and passes the active tab to the frontmost shown one', () => {
  const s = S.load({ settings: { tabLayout: 'free' } })
  const rect = { x: 0, y: 0, width: 300, height: 200 }
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const b = S.createTab(s, { url: 'b.example' }, 1)
  const c = S.createTab(s, { url: 'c.example' }, 1)
  s.deskSize = { width: 1000, height: 800 }
  S.placeDesk(s, { id: a.id, ...rect })
  S.activateTab(s, { id: b.id }, 2)

  S.hideDesk(s, { id: c.id })
  assert.deepEqual(c.desk, { ...S.defaultDesk(s, c), z: 0, hidden: true })
  assert.equal(S.activeTab(s).id, b.id)
  assert.deepEqual(ids(S.shownTabs(s)), [a.id, b.id])
  assert.deepEqual(ids(S.visibleTabs(s)), [a.id, b.id, c.id])

  // Hiding the active tab activates the frontmost shown tab left: placed above unplaced.
  S.hideDesk(s, {})
  assert.equal(b.desk.hidden, true)
  assert.equal(S.activeTab(s).id, a.id)
  S.placeDesk(s, { id: a.id, x: 5, y: 5, width: 300, height: 200 })
  S.hideDesk(s, {})
  assert.deepEqual(a.desk, { x: 5, y: 5, width: 300, height: 200, z: 1, hidden: true })
  assert.equal(S.activeTab(s), undefined)
  assert.deepEqual(S.shownTabs(s), [])
  assert.equal(s.tabs.length, 3)
  assert.throws(() => S.hideDesk(s, {}), { code: 'not_found' })
  assert.throws(() => S.hideDesk(s, { id: 'nope' }), { code: 'not_found' })

  // Placing a hidden tab shows it again.
  S.placeDesk(s, { id: a.id, ...rect })
  assert.equal(a.desk.hidden, undefined)
  assert.deepEqual(ids(S.shownTabs(s)), [a.id])
})

test('desk.show and activating a tab clear hidden and bring it to the front', () => {
  const s = S.load()
  const rect = { x: 0, y: 0, width: 300, height: 200 }
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const b = S.createTab(s, { url: 'b.example' }, 1)
  const c = S.createTab(s, { url: 'c.example' }, 1)
  for (const tab of [a, b, c]) S.placeDesk(s, { id: tab.id, ...rect })
  S.hideDesk(s, { id: a.id })
  S.hideDesk(s, { id: b.id })
  assert.deepEqual(ids(S.shownTabs(s)), [c.id])

  assert.equal(S.showDesk(s, { id: a.id }, 2), a)
  assert.equal(a.desk.hidden, undefined)
  assert.equal(a.desk.z, 4)
  assert.equal(S.activeTab(s).id, a.id)
  assert.deepEqual(ids(S.shownTabs(s)), [c.id, a.id])

  S.activateTab(s, { id: b.id }, 3)
  assert.equal(b.desk.hidden, undefined)
  assert.equal(b.desk.z, 5)
  assert.deepEqual(ids(S.shownTabs(s)), [c.id, a.id, b.id])
  assert.throws(() => S.showDesk(s, {}, 4), { code: 'bad_params' })
  assert.throws(() => S.showDesk(s, { id: 'nope' }, 4), { code: 'not_found' })
})

test('closing a favorite on the desk hides its window', () => {
  const s = S.load()
  s.deskSize = { width: 1000, height: 800 }
  const fav = S.createTab(s, { url: 'fav.example', activate: false }, 1)
  S.setFavorite(s, { id: fav.id, favorite: true }, 1)
  const a = S.createTab(s, { url: 'a.example', activate: false }, 1)
  S.activateTab(s, { id: fav.id }, 2)
  assert.deepEqual(ids(S.shownTabs(s)), [a.id, fav.id])
  assert.deepEqual(S.closeTab(s, {}, 3), { unloaded: fav.id })
  assert.equal(fav.desk.hidden, true)
  assert.deepEqual(ids(S.shownTabs(s)), [a.id])
})

test('the default desk rect is centred and cascades by tab order, wrapping inside the desk', () => {
  const s = S.load()
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const b = S.createTab(s, { url: 'b.example' }, 1)
  const c = S.createTab(s, { url: 'c.example' }, 1)
  // Without a desk window the app window's size stands in.
  assert.deepEqual(S.defaultDesk(s, a), S.defaultDesk({ ...s, deskSize: { width: 1280, height: 800 } }, a))
  s.deskSize = { width: 1000, height: 800 }
  assert.deepEqual(S.defaultDesk(s, a), { x: 190, y: 104, width: 620, height: 592 })
  assert.deepEqual(S.defaultDesk(s, b), { x: 218, y: 132, width: 620, height: 592 })
  // Placing another tab does not move an unplaced one.
  S.placeDesk(s, { id: a.id, x: 0, y: 0, width: 300, height: 200 })
  assert.deepEqual(S.defaultDesk(s, c), { x: 246, y: 160, width: 620, height: 592 })
  for (let i = 0; i < 3; i++) S.createTab(s, { url: `more${i}.example` }, 1)
  // 104px of room below the centred rect holds offsets 0 to 3, so the fifth tab starts over.
  assert.deepEqual(S.defaultDesk(s, s.tabs[4]), S.defaultDesk(s, a))
  s.deskSize = { width: 300, height: 200 }
  assert.deepEqual(S.defaultDesk(s, b), { x: 30, y: 20, width: 240, height: 160 })
})

test('load keeps valid desk rects and hidden flags and drops invalid ones', () => {
  const tab = (id, desk) => ({ id, spaceId: 's1', url: `https://${id}.example/`, desk })
  const s = S.load({
    spaces: [{ id: 's1', name: 'Home', color: '#4f6bed' }],
    tabs: [
      tab('ok', { x: -5, y: 0, width: 240, height: 160, z: 3, extra: 'gone' }),
      tab('hidden', { x: 0, y: 0, width: 600, height: 400, z: 2, hidden: true }),
      tab('shown', { x: 0, y: 0, width: 600, height: 400, z: 2, hidden: 'yes' }),
      tab('narrow', { x: 0, y: 0, width: 239, height: 600, z: 1 }),
      tab('short', { x: 0, y: 0, width: 600, height: 159.9, z: 1 }),
      tab('noz', { x: 0, y: 0, width: 600, height: 400 }),
      tab('text', { x: '0', y: 0, width: 600, height: 400, z: 1 }),
      tab('null', null),
      tab('list', [0, 0, 600, 400, 1]),
      tab('none', undefined)
    ]
  })
  assert.deepEqual(s.tabs.map((t) => [t.id, t.desk]), [
    ['ok', { x: -5, y: 0, width: 240, height: 160, z: 3 }],
    ['hidden', { x: 0, y: 0, width: 600, height: 400, z: 2, hidden: true }],
    ['shown', { x: 0, y: 0, width: 600, height: 400, z: 2 }],
    ...['narrow', 'short', 'noz', 'text', 'null', 'list', 'none'].map((id) => [id, undefined])
  ])
  s.deskSize = { width: 1000, height: 800 }
  const saved = JSON.parse(JSON.stringify(S.persistable(s)))
  assert.equal(saved.tabs[0].desk.z, 3)
  assert.equal(saved.tabs[1].desk.hidden, true)
  assert.equal(saved.deskSize, undefined)
})

// Free, where a window's own rect is the one drawn.
const onDesk = (raw = {}) => Object.assign(S.load({ ...raw, settings: { tabLayout: 'free', ...raw.settings } }), { deskSize: { width: 1000, height: 800 }, deskTop: 30 })

test('desk layouts keep an 8px margin and gap and the frame top free, and desk.tile places a tab there', () => {
  const s = onDesk()
  const layouts = S.deskLayouts(s)
  assert.deepEqual(layouts, {
    fill: { x: 8, y: 38, width: 984, height: 754 },
    center: { x: 200, y: 115, width: 600, height: 600 },
    left: { x: 8, y: 38, width: 488, height: 754 },
    right: { x: 504, y: 38, width: 488, height: 754 },
    top: { x: 8, y: 38, width: 984, height: 358 },
    bottom: { x: 8, y: 434, width: 984, height: 358 },
    'left-third': { x: 8, y: 38, width: 323, height: 754 },
    'center-third': { x: 339, y: 38, width: 322, height: 754 },
    'right-third': { x: 669, y: 38, width: 323, height: 754 },
    'left-two-thirds': { x: 8, y: 38, width: 653, height: 754 },
    'right-two-thirds': { x: 339, y: 38, width: 653, height: 754 },
    'top-left': { x: 8, y: 38, width: 488, height: 358 },
    'top-right': { x: 504, y: 38, width: 488, height: 358 },
    'bottom-left': { x: 8, y: 434, width: 488, height: 358 },
    'bottom-right': { x: 504, y: 434, width: 488, height: 358 }
  })
  // The lower window's frame top fits in the gap under the upper one.
  assert.equal(layouts.bottom.y - (layouts.top.y + layouts.top.height), 30 + 8)
  const a = S.createTab(s, { url: 'https://a.example/' }, 1)
  const b = S.createTab(s, { url: 'https://b.example/' }, 1)
  assert.equal(S.tileDesk(s, { id: a.id, layout: 'right' }), a)
  assert.deepEqual(a.desk, { ...layouts.right, z: 3 })
  S.tileDesk(s, { layout: 'top-left' })
  assert.deepEqual(b.desk, { ...layouts['top-left'], z: 4 })
  S.hideDesk(s, { id: a.id })
  S.tileDesk(s, { id: a.id, layout: 'fill' })
  assert.deepEqual(a.desk, { ...layouts.fill, z: 5 })
  assert.throws(() => S.tileDesk(s, { layout: 'middle' }), { code: 'bad_params' })
  assert.throws(() => S.tileDesk(s, { layout: 'toString' }), { code: 'bad_params' })
  assert.throws(() => S.tileDesk(s, {}), { code: 'bad_params' })
  assert.throws(() => S.tileDesk(s, { id: 'nope', layout: 'fill' }), { code: 'not_found' })
  // Without a frame nothing is kept free above; without a desk window there are no layouts.
  delete s.deskTop
  assert.deepEqual(S.deskLayouts(s).fill, { x: 8, y: 8, width: 984, height: 784 })
  delete s.deskSize
  assert.throws(() => S.deskLayouts(s), { code: 'not_found' })
  assert.throws(() => S.tileDesk(s, { layout: 'fill' }), { code: 'not_found' })
})

test('a new desk window goes to the largest free part of the desk, else to the cascade', () => {
  const s = onDesk()
  const layouts = S.deskLayouts(s)
  // An empty desk: all of it, less the margin and the frame top.
  const a = S.createTab(s, { url: 'https://a.example/' }, 1)
  assert.deepEqual(a.desk, { ...layouts.fill, z: 1 })
  // The free right two thirds, past the left window and its frame.
  S.tileDesk(s, { id: a.id, layout: 'left-third' })
  const b = S.createTab(s, { url: 'https://b.example/', activate: false }, 1)
  assert.deepEqual(b.desk, { ...layouts['right-two-thirds'], z: 1 })
  assert.equal(S.activeTab(s), a)
  assert.ok(a.desk.z > b.desk.z, 'a background window opens beneath the active one')
  // A frame's top inset counts as taken: under a window at the top only 362px are left, less than 360 once the margin is off, so the cascade.
  S.placeDesk(s, { id: b.id, x: 0, y: 30, width: 1000, height: 408 })
  const c = S.createTab(s, { url: 'https://c.example/' }, 1)
  assert.deepEqual(c.desk, { ...S.defaultDesk(s, c), z: 4 })
  // A free gap of exactly 520 by 360 after the margin is enough; one pixel less is not.
  const fits = (width, height) => {
    const t = onDesk()
    const left = S.createTab(t, { url: 'https://l.example/' }, 1)
    S.placeDesk(t, { id: left.id, x: 0, y: 30, width: 1000 - width - 16, height: 770 })
    const top = S.createTab(t, { url: 'https://t.example/' }, 1)
    S.placeDesk(t, { id: top.id, x: 1000 - width - 16, y: 30, width: width + 16, height: 800 - height - 16 - 30 })
    const n = S.createTab(t, { url: 'https://n.example/' }, 1)
    return [n.desk, { ...S.defaultDesk(t, n), z: 3 }]
  }
  assert.deepEqual(fits(520, 360)[0], { x: 1000 - 520 - 8, y: 800 - 360 - 8 + 30, width: 520, height: 330, z: 3 })
  for (const [desk, cascade] of [fits(519, 360), fits(520, 359)]) assert.deepEqual(desk, cascade)
  // Hidden windows take no room, and outside a desk window new tabs get no rect.
  const t = onDesk()
  const hidden = S.createTab(t, { url: 'https://h.example/' }, 1)
  S.hideDesk(t, { id: hidden.id })
  assert.deepEqual(S.createTab(t, { url: 'https://n.example/' }, 1).desk, { ...layouts.fill, z: 2 })
  delete t.deskSize
  assert.equal(S.createTab(t, { url: 'https://o.example/' }, 1).desk, undefined)
})

test('a new desk window keeps clear of the open Buoy card', () => {
  const s = onDesk()
  const touches = (r, c) => r.x < c.x + c.width && c.x < r.x + r.width && r.y < c.y + c.height && c.y < r.y + r.height
  // 1000 by 800 desk with the card in the middle: the cascade would sit under it.
  const card = { x: 220, y: 240, width: 560, height: 320 }
  s.deskAvoid = card
  const a = S.createTab(s, { url: 'https://a.example/' }, 1)
  assert.equal(touches(a.desk, card), false)
  assert.ok(a.desk.width >= 240 && a.desk.height >= 160)
  assert.ok(a.desk.x >= 0 && a.desk.y >= 0 && a.desk.x + a.desk.width <= 1000 && a.desk.y + a.desk.height <= 800)
  // A host's remembered rect under the card is not reused.
  s.deskHosts['b.example'] = { x: 300, y: 300, width: 400, height: 300 }
  const b = S.createTab(s, { url: 'https://b.example/' }, 1)
  assert.equal(touches(b.desk, card), false)
  // A free rect elsewhere is still taken as is.
  s.deskHosts['c.example'] = { x: 20, y: 100, width: 150, height: 300 }
  s.deskHosts['d.example'] = { x: 800, y: 60, width: 190, height: 200 }
  assert.deepEqual(S.createTab(s, { url: 'https://d.example/' }, 1).desk, { x: 800, y: 60, width: 190, height: 200, z: 3 })
  // Without a card, the cascade as before; no card either once the state has none.
  delete s.deskAvoid
  const e = S.createTab(onDesk(), { url: 'https://e.example/' }, 1)
  assert.deepEqual(e.desk, { ...S.deskLayouts(onDesk()).fill, z: 1 })
  assert.equal('deskAvoid' in S.persistable({ ...s, deskAvoid: card }), false)
})

test('a new desk window of a host takes the last rect used for it, 28px down and right while that one is showing', () => {
  const s = onDesk()
  const a = S.createTab(s, { url: 'https://reddit.com/r/one' }, 1)
  const rect = { x: 100, y: 120, width: 600, height: 500 }
  S.placeDesk(s, { id: a.id, ...rect })
  assert.deepEqual(s.deskHosts, { 'reddit.com': rect })
  const b = S.createTab(s, { url: 'https://reddit.com/r/two' }, 1)
  assert.deepEqual(b.desk, { x: 128, y: 148, width: 600, height: 500, z: 2 })
  const c = S.createTab(s, { url: 'reddit.com/r/three' }, 1)
  assert.deepEqual(c.desk, { x: 156, y: 176, width: 600, height: 500, z: 3 })
  // Hidden, the remembered rect is free again; a tile is remembered too.
  S.hideDesk(s, { id: a.id })
  assert.deepEqual(S.createTab(s, { url: 'https://reddit.com/' }, 1).desk, { ...rect, z: 4 })
  S.tileDesk(s, { id: b.id, layout: 'left' })
  assert.deepEqual(s.deskHosts['reddit.com'], S.deskLayouts(s).left)
  // A full-height rect steps down by giving up what would leave the desk.
  assert.deepEqual(S.createTab(s, { url: 'https://reddit.com/x' }, 1).desk, { x: 36, y: 66, width: 488, height: 734, z: 6 })
  // A remembered rect larger than the desk now is pulled onto it.
  s.deskHosts['big.example'] = { x: 900, y: 700, width: 1200, height: 900 }
  assert.deepEqual(S.createTab(s, { url: 'https://big.example/' }, 1).desk, { x: 0, y: 0, width: 1000, height: 800, z: 7 })
  // A reopened tab is placed the same way.
  const closed = S.createTab(s, { url: 'https://news.example/' }, 1)
  S.placeDesk(s, { id: closed.id, x: 10, y: 40, width: 500, height: 400 })
  S.closeTab(s, { id: closed.id }, 2)
  assert.deepEqual(S.restore(s, {}, 3).desk, { x: 10, y: 40, width: 500, height: 400, z: 8 })
})

test('host memory is saved, keeps the 200 most recently placed hosts, and skips incognito tabs', () => {
  const s = onDesk()
  const tab = S.createTab(s, { url: 'https://first.example/' }, 1)
  const rect = (i) => ({ x: i, y: 40, width: 300, height: 200 })
  for (let i = 0; i < 200; i++) {
    S.navigateTab(s, { id: tab.id, url: `https://h${i}.example/` }, 1)
    S.placeDesk(s, { id: tab.id, ...rect(i) })
  }
  S.navigateTab(s, { id: tab.id, url: 'https://h0.example/' }, 1)
  S.placeDesk(s, { id: tab.id, ...rect(500) })
  S.navigateTab(s, { id: tab.id, url: 'https://h200.example/' }, 1)
  S.placeDesk(s, { id: tab.id, ...rect(200) })
  const hosts = Object.keys(s.deskHosts)
  assert.equal(hosts.length, 200)
  assert.equal(hosts.includes('h1.example'), false)
  assert.equal(hosts.includes('first.example'), false)
  assert.deepEqual(hosts.slice(-2), ['h0.example', 'h200.example'])
  assert.deepEqual(s.deskHosts['h0.example'], rect(500))

  s.deskFramed = true
  const saved = JSON.parse(JSON.stringify(S.persistable(s)))
  assert.equal(saved.deskTop, undefined)
  assert.equal(saved.deskFramed, undefined)
  assert.deepEqual(S.load(saved).deskHosts, s.deskHosts)
  assert.deepEqual(S.load({ deskHosts: { 'ok.example': rect(1), 'small.example': { x: 0, y: 0, width: 10, height: 10 }, 'text.example': 'x' } }).deskHosts, { 'ok.example': rect(1) })
  assert.deepEqual(S.load({ deskHosts: [] }).deskHosts, {})
  assert.deepEqual(S.load({ deskHosts: Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`k${i}.example`, rect(i)])) }).deskHosts['k5.example'], rect(5))
  assert.equal(Object.keys(S.load({ deskHosts: Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`k${i}.example`, rect(i)])) }).deskHosts).length, 200)

  const t = onDesk()
  S.openIncognito(t)
  const secret = S.createTab(t, { url: 'https://secret.example/' }, 1)
  S.placeDesk(t, { id: secret.id, ...rect(3) })
  assert.deepEqual(t.deskHosts, {})
})

test('Control with Option on the Mac, Control with Super elsewhere, tiles the active desk window', () => {
  const byPlatform = (platform) => {
    const real = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: platform })
    delete require.cache[require.resolve('../src/state')]
    try { return require('../src/state').load().settings.shortcuts } finally {
      Object.defineProperty(process, 'platform', real)
      delete require.cache[require.resolve('../src/state')]
    }
  }
  const tiles = (shortcuts) => Object.fromEntries(Object.entries(shortcuts).filter(([, c]) => c.method === 'desk.tile').map(([key, c]) => [key, c.params.layout]))
  assert.deepEqual(tiles(byPlatform('darwin')), { 'Ctrl+Alt+Left': 'left', 'Ctrl+Alt+Right': 'right', 'Ctrl+Alt+Up': 'top', 'Ctrl+Alt+Down': 'bottom', 'Ctrl+Alt+Enter': 'fill', 'Ctrl+Alt+C': 'center' })
  assert.deepEqual(tiles(byPlatform('linux')), { 'Ctrl+Super+Left': 'left', 'Ctrl+Super+Right': 'right', 'Ctrl+Super+Up': 'top', 'Ctrl+Super+Down': 'bottom', 'Ctrl+Super+Enter': 'fill', 'Ctrl+Super+C': 'center' })
  // Spaces keep Command with Option on the Mac and Control with Option elsewhere.
  assert.deepEqual(byPlatform('darwin')['CmdOrCtrl+Alt+Left'], { method: 'spaces.cycle', params: { delta: -1 } })
})

test('tabs.thumbnails takes up to 24 known tab ids in order and a width up to 3840, and leaves out incognito tabs while another space shows', () => {
  const s = S.load()
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const b = S.createTab(s, { url: 'b.example' }, 1)
  assert.deepEqual(S.thumbnailTabs(s, { ids: [b.id, a.id] }), { tabs: [b, a], width: 480 })
  assert.equal(S.thumbnailTabs(s, { ids: [], width: 3840 }).width, 3840)
  for (const p of [{}, { ids: a.id }, { ids: [1] }, { ids: Array(25).fill(a.id) }, { ids: [a.id], width: 3841 }, { ids: [a.id], width: '480' }, { ids: ['nope'] }]) {
    assert.throws(() => S.thumbnailTabs(s, p), { code: 'bad_params' })
  }
  const home = s.activeSpaceId
  S.openIncognito(s)
  const secret = S.createTab(s, { url: 'secret.example' }, 1)
  assert.deepEqual(S.thumbnailTabs(s, { ids: [secret.id] }).tabs, [secret])
  S.activateSpace(s, { id: home })
  assert.deepEqual(S.thumbnailTabs(s, { ids: [secret.id, a.id] }).tabs, [null, a])
})

test('an agent tab is an ordinary tab of its space in the space session and is never activated', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const user = S.createTab(s, { url: 'user.example' }, 1)
  const work = S.createSpace(s, { name: 'Work' })
  work.sessionPartition = 'persist:work'
  const agent = S.createTab(s, { url: 'agent.example', agent: '  omp  ', spaceId: work.id, activate: true, parentId: user.id }, 2)
  assert.deepEqual([agent.agent, agent.spaceId, agent.sessionPartition, agent.parentId], ['omp', work.id, 'persist:work', undefined])
  assert.deepEqual([agent.agentState, agent.agentControl], ['working', 'agent'])
  assert.deepEqual(ids(s.tabs), [user.id, agent.id])
  assert.deepEqual(ids(S.visibleTabs(s, work.id)), [agent.id])
  assert.deepEqual([s.activeSpaceId, s.activeTabBySpace], [home, { [home]: user.id }])
  assert.equal(S.getTab(s, agent.id), agent)
  assert.equal(S.createTab(s, { url: 'b.example', agent: 'x'.repeat(50) }, 3).agent, 'x'.repeat(40))
  assert.throws(() => S.createTab(s, { url: 'c.example', agent: ' ' }, 3), { code: 'bad_params' })
})

test('an agent tab is saved with its agent name only and comes back idle, still the agent\'s', () => {
  const s = S.load()
  const agent = S.createTab(s, { url: 'agent.example', agent: 'omp' }, 2)
  agent.agentUnseen = true
  agent.agentSummary = 'x'
  agent.agentRequest = { agent: 'bb' }
  const saved = JSON.parse(JSON.stringify(S.persistable(s)))
  const stored = saved.tabs.find((t) => t.id === agent.id)
  assert.deepEqual(Object.keys(stored).filter((k) => k.startsWith('agent')), ['agent'])
  const back = S.load(saved).tabs.find((t) => t.id === agent.id)
  assert.deepEqual([back.agent, back.agentState, back.agentControl, back.agentUnseen, back.agentRequest], ['omp', 'idle', 'agent', undefined, undefined])
  assert.equal(S.agentCall(S.load(saved), { agent: 'omp', tabId: agent.id }, 5).agentState, 'working')
  // A saved agent mark on something an agent cannot drive is dropped.
  const odd = S.load({ ...saved, tabs: [{ ...stored, agent: '  ' }, { ...stored, id: 'tchat', url: 'skiff://chat/c0123456789ab', chat: { agent: 'x', sessionId: null } }] })
  assert.deepEqual(odd.tabs.map((t) => t.agent), [undefined, undefined])
})

test('a take over survives a restart, and is saved only while the user holds the tab', () => {
  const s = S.load()
  const tab = S.createTab(s, { url: 'agent.example', agent: 'omp' }, 2)
  S.takeOver(s, { id: tab.id }, 3)
  const saved = JSON.parse(JSON.stringify(S.persistable(s)))
  assert.deepEqual(Object.keys(saved.tabs[0]).filter((k) => k.startsWith('agent')), ['agent', 'agentControl'])
  const back = S.load(saved)
  assert.deepEqual([back.tabs[0].agentControl, back.tabs[0].agentState], ['user', 'idle'])
  assert.throws(() => S.agentCall(back, { agent: 'omp', tabId: tab.id }, 5), { code: 'user_has_control' })
  S.giveBack(back, { id: tab.id }, 6)
  assert.deepEqual(Object.keys(S.persistable(back).tabs[0]).filter((k) => k.startsWith('agent')), ['agent'])
  // Anything but 'user' in a saved file is the agent's.
  assert.equal(S.load({ ...saved, tabs: [{ ...saved.tabs[0], agentControl: 'x' }] }).tabs[0].agentControl, 'agent')
})

test('agent tabs open in a normal space; the incognito space is refused', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const incognito = S.openIncognito(s)
  assert.equal(S.createTab(s, { url: 'a.example', agent: 'omp' }, 1).spaceId, home)
  assert.throws(() => S.createTab(s, { url: 'b.example', agent: 'omp', spaceId: incognito.id }, 1), { code: 'bad_params' })
  assert.equal(s.tabs.length, 1)
})

test('on the desk an agent tab starts as a hidden window; showing it makes it the active tab like any other', () => {
  const s = S.load()
  s.deskSize = { width: 1200, height: 800 }
  const user = S.createTab(s, { url: 'user.example' }, 1)
  const agent = S.createTab(s, { url: 'agent.example', agent: 'omp' }, 2)
  assert.equal(agent.desk.hidden, true)
  assert.deepEqual(ids(S.shownTabs(s)), [user.id])
  agent.agentState = 'done'
  agent.agentUnseen = true
  S.showDesk(s, { id: agent.id }, 3)
  assert.deepEqual([s.activeTabBySpace[s.activeSpaceId], agent.desk.hidden, agent.agentUnseen], [agent.id, undefined, undefined])
})

test('closing an agent tab archives it like any tab, and it restores as a plain tab', () => {
  const s = S.load()
  const work = S.createSpace(s, { name: 'Work' })
  const a = S.createTab(s, { url: 'a.example', agent: 'omp' }, 1)
  const b = S.createTab(s, { url: 'b.example', agent: 'omp', spaceId: work.id }, 1)
  assert.deepEqual(S.closeTab(s, { id: a.id }, 3), { archived: a.id })
  assert.deepEqual([ids(s.tabs), ids(s.archive)], [[b.id], [a.id]])
  assert.equal('agent' in s.archive[0], false)
  const restored = S.restore(s, { id: a.id }, 4)
  assert.deepEqual([restored.agent, restored.agentState], [undefined, undefined])
  S.removeSpace(s, { id: work.id }, 5)
  assert.deepEqual(ids(s.archive), [b.id])
})

test('closing a folder or favorite agent tab unloads it and releases the agent', () => {
  const s = S.load()
  const filed = S.createTab(s, { url: 'filed.example', agent: 'bb', thread: 'thr_abc123' }, 1)
  S.setFolder(s, { id: filed.id, folder: 'Docs' }, 2)
  S.takeOver(s, { id: filed.id }, 3)
  assert.deepEqual(S.closeTab(s, { id: filed.id }, 4), { unloaded: filed.id })
  assert.deepEqual([Boolean(filed.folderId), filed.agent, filed.agentState, filed.agentControl, filed.agentThread, filed.agentPanel], [true, undefined, undefined, undefined, undefined, undefined])

  const fav = S.createTab(s, { url: 'fav.example' }, 5)
  S.setFavorite(s, { id: fav.id, favorite: true }, 6)
  S.handToAgent(s, { id: fav.id, agent: 'bb', thread: 'thr_abc123' }, 7)
  assert.deepEqual(S.closeTab(s, { id: fav.id }, 8), { unloaded: fav.id })
  assert.deepEqual([fav.favorite, fav.agent, fav.agentHanded, fav.agentState, fav.agentThread], [true, undefined, undefined, undefined, undefined])

  const asked = S.createTab(s, { url: 'asked.example' }, 9)
  S.setFolder(s, { id: asked.id, folder: 'Docs' }, 10)
  S.agentRequest(s, { id: asked.id, agent: 'bb' })
  assert.deepEqual(S.closeTab(s, { id: asked.id }, 11), { unloaded: asked.id })
  assert.equal(asked.agentRequest, undefined)
})

test('agent tabs move, file in folders and favorite like any tab, and sweep leaves a working one alone', () => {
  const s = S.load()
  const work = S.createSpace(s, { name: 'Work' })
  const agent = S.createTab(s, { url: 'a.example', agent: 'omp' }, 0)
  S.moveTab(s, { id: agent.id, spaceId: work.id }, 1)
  assert.equal(agent.spaceId, work.id)
  S.setFolder(s, { id: agent.id, folder: 'Docs' }, 1)
  assert.equal(agent.agent, 'omp')
  S.setFolder(s, { id: agent.id, folderId: null }, 1)
  assert.deepEqual(S.sweep(s, { loading: [] }, 1000 * HOUR).archived, [])
  agent.agentState = 'idle'
  assert.deepEqual(S.sweep(s, { loading: [] }, 1000 * HOUR).archived, [agent.id])
})

test('an agent drives only the tab it opened or was handed, and never one the user took over', () => {
  const s = S.load()
  const user = S.createTab(s, { url: 'user.example' }, 1)
  const mine = S.createTab(s, { url: 'mine.example', agent: 'bb' }, 2)
  const chat = S.createTab(s, { activate: false }, 2, { id: 'c0123456789ab', agent: 'Fake', title: 'Hi', favicon: '' })
  assert.equal(S.agentCall(s, { agent: 'bb', tabId: mine.id }, 3), mine)
  assert.equal(S.agentCall(s, { agent: 'bb', id: mine.id }, 3), mine)
  assert.throws(() => S.agentCall(s, { agent: 'bb', tabId: user.id }, 3), { code: 'forbidden' })
  assert.throws(() => S.agentCall(s, { agent: 'omp', tabId: mine.id }, 3), { code: 'forbidden' })
  assert.throws(() => S.agentCall(s, { agent: 'bb', tabId: chat.id }, 3), { code: 'bad_params' })
  assert.throws(() => S.agentCall(s, { agent: 'bb' }, 3), { code: 'bad_params' })
  assert.throws(() => S.agentCall(s, { tabId: mine.id }, 3), { code: 'bad_params' })
  S.handToAgent(s, { id: user.id, agent: 'bb' }, 4)
  assert.deepEqual([user.agent, user.agentState], ['bb', 'idle'])
  assert.equal(S.agentCall(s, { agent: 'bb', tabId: user.id }, 5).agentState, 'working')
  S.takeOver(s, { id: user.id }, 6)
  assert.throws(() => S.agentCall(s, { agent: 'bb', tabId: user.id }, 7), { code: 'user_has_control' })
  S.agentFinish(s, { agent: 'bb', tabId: user.id }, 7)
  assert.equal(user.agentState, 'done')
  S.giveBack(s, { id: user.id }, 8)
  assert.deepEqual([user.agentControl, user.agentState], ['agent', 'idle'])
  assert.equal(S.agentCall(s, { agent: 'bb', tabId: user.id }, 9).agentState, 'working')
  assert.throws(() => S.takeOver(s, { id: chat.id }, 9), { code: 'bad_params' })
})

test('a request for a tab waits for an answer: allow hands it over, deny drops it', () => {
  const s = S.load()
  const tab = S.createTab(s, { url: 'user.example' }, 1)
  assert.equal(S.agentRequest(s, { id: tab.id, agent: 'bb' }).granted, false)
  assert.deepEqual(tab.agentRequest, { agent: 'bb' })
  assert.throws(() => S.agentRequest(s, { id: tab.id, agent: 'omp' }), { code: 'bad_params' })
  assert.deepEqual(S.agentAnswer(s, { id: tab.id, allow: false }, 2), { tab, agent: 'bb', allowed: false })
  assert.deepEqual([tab.agentRequest, tab.agent], [undefined, undefined])
  S.agentRequest(s, { id: tab.id, agent: 'bb', thread: 'thr_abc123' })
  assert.deepEqual(S.agentAnswer(s, { id: tab.id, allow: true }, 3), { tab, agent: 'bb', thread: 'thr_abc123', allowed: true })
  assert.deepEqual([tab.agent, tab.agentRequest], ['bb', undefined])
  assert.equal(S.agentRequest(s, { id: tab.id, agent: 'bb' }).granted, true)
  assert.throws(() => S.agentAnswer(s, { id: tab.id, allow: true }, 4), { code: 'bad_params' })
})

test('an agent tab can name its bb thread; the conversation beside it opens, survives a restart and goes with the agent', () => {
  const s = S.load()
  const tab = S.createTab(s, { url: 'deploy.example', agent: 'Claude', thread: 'thr_abc123' }, 1)
  assert.equal(tab.agentThread, 'thr_abc123')
  assert.throws(() => S.createTab(s, { url: 'x.example', agent: 'Claude', thread: 'not a thread' }, 1), { code: 'bad_params' })
  assert.equal(S.createTab(s, { url: 'plain.example', thread: 'thr_abc123' }, 1).agentThread, undefined)
  // Open from the start; folded it stays folded across a restart.
  assert.equal(tab.agentPanel, undefined)
  assert.equal(S.agentInsets(tab, 800).left, 304)
  assert.equal(S.setAgentPanel(s, { id: tab.id, open: false }, 2).agentPanel, false)
  assert.equal(S.agentInsets(tab, 800).left, 44)
  const back = S.load(JSON.parse(JSON.stringify(S.persistable(s)))).tabs.find((t) => t.id === tab.id)
  assert.deepEqual([back.agentThread, back.agentPanel], ['thr_abc123', false])
  S.setAgentPanel(s, { id: tab.id, open: true }, 3)
  assert.equal(tab.agentPanel, undefined)
  // Taking the tab over folds it; giving it back opens it, also when it was folded by hand before.
  S.takeOver(s, { id: tab.id }, 4)
  assert.equal(tab.agentPanel, false)
  S.setAgentPanel(s, { id: tab.id, open: true }, 5)
  assert.equal(tab.agentPanel, undefined)
  S.setAgentPanel(s, { id: tab.id, open: false }, 5)
  S.giveBack(s, { id: tab.id }, 6)
  assert.equal(tab.agentPanel, undefined)
  const plain = S.createTab(s, { url: 'user.example' }, 1)
  assert.throws(() => S.setAgentPanel(s, { id: plain.id, open: true }, 3), { code: 'bad_params' })
  // A request carries the thread, and allowing it hands over both.
  S.agentRequest(s, { id: plain.id, agent: 'Codex', thread: 'thr_xyz' })
  assert.deepEqual(plain.agentRequest, { agent: 'Codex', thread: 'thr_xyz' })
  S.agentAnswer(s, { id: plain.id, allow: true }, 4)
  assert.deepEqual([plain.agent, plain.agentThread], ['Codex', 'thr_xyz'])
  S.setAgentPanel(s, { id: plain.id, open: true }, 4)
  // Another agent taking the tab drops the old conversation; releasing it drops everything.
  S.handToAgent(s, { id: plain.id, agent: 'omp' }, 5)
  assert.deepEqual([plain.agentThread, plain.agentPanel], [undefined, undefined])
  S.handToAgent(s, { id: plain.id, agent: 'omp', thread: 'thr_q' }, 6)
  S.releaseAgent(plain)
  assert.deepEqual([plain.agent, plain.agentThread], [undefined, undefined])
})

test('an agent tab\'s frame is thicker: an edge all round and a rail, or the open conversation, on the right', () => {
  assert.equal(S.agentInsets({ url: 'x' }, 800), null)
  // On the left by default.
  assert.deepEqual(S.agentInsets({ agent: 'Claude' }, 800), { top: 10, left: 44, bottom: 10, right: 10 })
  assert.deepEqual(S.agentInsets({ agent: 'Claude' }, 800), { top: 10, left: 44, bottom: 10, right: 10 })
  assert.deepEqual(S.agentInsets({ agent: 'Claude', agentThread: 'thr_a', agentPanel: false }, 800), { top: 10, left: 44, bottom: 10, right: 10 })
  assert.equal(S.agentInsets({ agent: 'Claude', agentThread: 'thr_a', agentPanel: true }, 800).left, 304)
  assert.equal(S.agentInsets({ agent: 'Claude', agentThread: 'thr_a', agentPanel: true }, 400).left, 240)
  assert.equal(S.agentInsets({ agent: 'Claude', agentThread: 'thr_a', agentPanel: true }, 2000, 'left').left, 360)
  // Or on the right.
  assert.deepEqual(S.agentInsets({ agent: 'Claude' }, 800, 'right'), { top: 10, left: 10, bottom: 10, right: 44 })
  assert.deepEqual(S.agentInsets({ agent: 'Claude', agentThread: 'thr_a', agentPanel: true }, 800, 'right'), { top: 10, left: 10, bottom: 10, right: 304 })
  const s = S.load()
  S.setSettings(s, { agentSide: 'right' })
  assert.equal(s.settings.agentSide, 'right')
  assert.throws(() => S.setSettings(s, { agentSide: 'top' }), { code: 'bad_params' })
})

test('a finished agent tab is unseen until it is shown; a tab with no call for two minutes is idle; handed tabs are saved with their agent', () => {
  const s = S.load()
  s.settings.agentAutoArchive = false
  const first = S.createTab(s, { url: 'first.example' }, 1)
  const agent = S.createTab(s, { url: 'agent.example', agent: 'bb' }, 2)
  S.agentFinish(s, { agent: 'bb', tabId: agent.id, summary: '  all done  ' }, 3)
  assert.deepEqual([agent.agentState, agent.agentUnseen, agent.agentSummary], ['done', true, 'all done'])
  S.activateTab(s, { id: agent.id }, 4)
  assert.equal(agent.agentUnseen, undefined)
  S.agentFinish(s, { agent: 'bb', tabId: agent.id }, 5, true)
  assert.equal(agent.agentUnseen, undefined)
  S.agentCall(s, { agent: 'bb', tabId: agent.id }, 10)
  assert.deepEqual(S.agentSweep(s, 10 + 119000), [])
  assert.deepEqual(S.agentSweep(s, 10 + 121000), [agent.id])
  assert.equal(agent.agentState, 'idle')
  S.handToAgent(s, { id: first.id, agent: 'bb' }, 6)
  const back = S.load(JSON.parse(JSON.stringify(S.persistable(s))))
  assert.deepEqual(back.tabs.map((t) => [t.id, t.agent, t.agentState]), [[first.id, 'bb', 'idle'], [agent.id, 'bb', 'idle']])
  assert.deepEqual(back.tabs.map((t) => t.agentHanded), [true, undefined])
})

test('finishing: an opened tab is archived, a handed one released, a taken-over one or any with the setting off shows done', () => {
  const s = S.load()
  const opened = S.createTab(s, { url: 'opened.example', agent: 'bb' }, 1)
  const handed = S.createTab(s, { url: 'handed.example' }, 2)
  S.handToAgent(s, { id: handed.id, agent: 'bb' }, 3)
  const taken = S.createTab(s, { url: 'taken.example', agent: 'bb' }, 4)
  S.takeOver(s, { id: taken.id }, 5)
  assert.deepEqual([opened, handed, taken].map((t) => S.agentEnd(s, t)), ['archive', 'release', 'done'])
  assert.deepEqual(S.agentFinish(s, { agent: 'bb', tabId: handed.id, summary: 'x' }, 6), handed)
  assert.deepEqual([handed.agent, handed.agentHanded, handed.agentState, handed.agentUnseen, handed.agentSummary, handed.agentControl], [undefined, undefined, undefined, undefined, undefined, undefined])
  S.agentFinish(s, { agent: 'bb', tabId: taken.id }, 7)
  assert.deepEqual([taken.agentState, taken.agentUnseen], ['done', true])
  s.settings.agentAutoArchive = false
  assert.equal(S.agentEnd(s, opened), 'done')
  assert.equal(S.load().settings.agentAutoArchive, true)
  assert.throws(() => S.setSettings(s, { agentAutoArchive: 'no' }), { code: 'bad_params' })
})

test('closing the active tab never lands on an agent tab, and an agent tab without a window stays off the desk', () => {
  const s = S.load()
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const agent = S.createTab(s, { url: 'agent.example', agent: 'bb' }, 2)
  const b = S.createTab(s, { url: 'b.example' }, 3)
  S.activateTab(s, { id: a.id }, 4)
  S.closeTab(s, { id: a.id }, 5)
  assert.equal(s.activeTabBySpace[s.activeSpaceId], b.id)
  S.closeTab(s, { id: b.id }, 6)
  assert.equal(s.activeTabBySpace[s.activeSpaceId], undefined)
  // With a favorite and an agent tab left, closing the last ordinary tab leaves none active.
  const fav = S.createTab(s, { url: 'fav.example', activate: false }, 7)
  S.setFavorite(s, { id: fav.id, favorite: true }, 7)
  const c = S.createTab(s, { url: 'c.example' }, 8)
  S.closeTab(s, { id: c.id }, 9)
  assert.equal(s.activeTabBySpace[s.activeSpaceId], undefined)
  // Made where there was no desk, it is still not a window when the desk comes.
  s.deskSize = { width: 1200, height: 800 }
  assert.equal(agent.desk, undefined)
  assert.deepEqual(S.shownTabs(s), [])
})

test('legacy folder labels migrate as literal names, including separators, with stable identity and empty records', () => {
  const s = S.load({
    spaces: [{ id: 'home', name: 'Home', color: '#4f6bed' }],
    tabs: [{ id: 'pin', spaceId: 'home', url: 'https://docs.example/', pinned: true, folder: 'Docs / Literal' }],
    collapsed: { 'home/Docs / Literal': true, 'home/Empty': true }
  })
  const value = s.folders.find((f) => f.name === 'Docs / Literal')
  assert.equal(value.parentId, null)
  assert.equal(value.collapsed, true)
  assert.equal(s.tabs[0].folderId, value.id)
  assert.ok(s.folders.some((f) => f.name === 'Empty'))
  const restored = S.load(JSON.parse(JSON.stringify(S.persistable(s))))
  assert.deepEqual(restored.folders, s.folders)
  assert.equal(restored.tabs[0].folderId, value.id)
})

test('nested folder moves carry descendants and tabs without changing sessions; deletion unwraps instead of losing content', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const work = S.createSpace(s, { name: 'Work' })
  const root = S.createFolder(s, { name: 'Docs' })
  const child = S.createFolder(s, { name: 'Specs', parentId: root.id })
  const empty = S.createFolder(s, { name: 'Empty', parentId: child.id })
  const tab = S.createTab(s, { url: 'docs.example' }, 1)
  S.setFolder(s, { id: tab.id, folderId: child.id }, 2)
  const partition = tab.sessionPartition
  const before = structuredClone(s)
  assert.throws(() => S.moveFolder(s, { id: root.id, parentId: empty.id }), { code: 'bad_params' })
  assert.deepEqual(s, before)
  assert.throws(() => S.updateFolder(s, { id: root.id, name: 'Changed', collapsed: 'true' }), { code: 'bad_params' })
  assert.deepEqual(s, before)
  S.updateFolder(s, { id: root.id, name: 'Reference', collapsed: true })
  assert.equal(tab.folder, 'Reference / Specs')
  S.moveFolder(s, { id: root.id, spaceId: work.id })
  assert.deepEqual([root.spaceId, child.spaceId, empty.spaceId, tab.spaceId], Array(4).fill(work.id))
  assert.equal(tab.sessionPartition, partition)
  assert.equal(s.activeTabBySpace[home], undefined)
  S.removeFolder(s, { id: child.id })
  assert.equal(empty.parentId, root.id)
  assert.equal(tab.folderId, root.id)
  S.removeFolder(s, { id: root.id })
  assert.equal(empty.parentId, null)
  assert.equal(tab.folderId, undefined)
  assert.equal(tab.folder, undefined)
  assert.equal(S.bucketOf(tab), 'active')
  assert.ok(s.tabs.includes(tab))
  assert.deepEqual(s.archive, [])
  assert.deepEqual(S.load(JSON.parse(JSON.stringify(S.persistable(s)))).folders, [empty])
})

test('a folder can be put on the Buoy and taken off, and the flag survives a save', () => {
  const s = S.load()
  const folder = S.createFolder(s, { name: 'Docs' })
  S.updateFolder(s, { id: folder.id, favorite: true })
  assert.equal(folder.favorite, true)
  assert.throws(() => S.updateFolder(s, { id: folder.id, favorite: 'yes' }), { code: 'bad_params' })
  assert.equal(folder.favorite, true)
  assert.equal(S.load(JSON.parse(JSON.stringify(S.persistable(s)))).folders[0].favorite, true)
  S.updateFolder(s, { id: folder.id, favorite: false })
  assert.equal('favorite' in folder, false)
  assert.equal('favorite' in S.load(JSON.parse(JSON.stringify(S.persistable(s)))).folders[0], false)
})

test('folder and trail boundaries reject private crossovers and repair malformed saved cycles', () => {
  const s = S.load({
    spaces: [{ id: 'home', name: 'Home' }],
    folders: [
      { id: 'a', name: 'A', spaceId: 'home', parentId: 'b' },
      { id: 'b', name: 'B', spaceId: 'home', parentId: 'a' },
      { id: 'orphan', name: 'Orphan', spaceId: 'home', parentId: 'missing' }
    ]
  })
  assert.equal(s.folders.find((f) => f.id === 'a').parentId, null)
  assert.equal(s.folders.find((f) => f.id === 'orphan').parentId, null)
  const privateSpace = S.openIncognito(s)
  const before = structuredClone(s)
  assert.throws(() => S.moveFolder(s, { id: 'a', spaceId: privateSpace.id }), { code: 'bad_params' })
  assert.deepEqual(s, before)
  const privateFolder = S.createFolder(s, { name: 'Private' })
  assert.equal(S.persistable(s).folders.some((f) => f.id === privateFolder.id), false)
})

test('collapsed trails hide descendants from selection, not live Layer windows, and activation reveals ancestors', () => {
  const s = S.load()
  const root = S.createTab(s, { url: 'root.example' }, 1)
  const child = S.createTab(s, { url: 'child.example', parentId: root.id }, 2)
  const leaf = S.createTab(s, { url: 'leaf.example', parentId: child.id }, 3)
  const other = S.createTab(s, { url: 'other.example' }, 4)
  S.setTrailCollapsed(s, { id: root.id, collapsed: true })
  assert.deepEqual(ids(S.visibleTabs(s)), [root.id, other.id])
  assert.deepEqual(ids(S.shownTabs(s)), [root.id, child.id, leaf.id, other.id])
  assert.equal(S.selectTab(s, { index: 1 }, 5).id, other.id)
  const loaded = S.load(JSON.parse(JSON.stringify(S.persistable(s))))
  assert.equal(S.getTab(loaded, root.id).trailCollapsed, true)
  S.activateTab(s, { id: leaf.id }, 6)
  assert.equal(root.trailCollapsed, undefined)
  assert.deepEqual(ids(S.visibleTabs(s)), [root.id, child.id, leaf.id, other.id])
})

test('profile migration is stable and assignments, rename and deletion never move existing sign-in stores', () => {
  const legacy = () => ({
    spaces: [{ id: 'work', name: 'Work', sessionPartition: 'persist:arc-work' }],
    tabs: [{ id: 'old', spaceId: 'work', url: 'https://old.example/', sessionPartition: 'persist:arc-work' }],
    archive: [{ id: 'archived', spaceId: 'work', url: 'https://archived.example/', sessionPartition: 'persist:arc-other' }]
  })
  const s = S.load(legacy())
  assert.deepEqual(S.load(legacy()).profiles, s.profiles)
  const imported = s.profiles.find((p) => p.partition === 'persist:arc-work')
  const profile = S.createProfile(s, { name: 'Personal' })
  S.assignProfile(s, { spaceId: 'work', profileId: profile.id })
  const tab = S.createTab(s, { url: 'new.example' }, 1)
  assert.equal(tab.sessionPartition, profile.partition)
  assert.equal(S.getTab(s, 'old').sessionPartition, imported.partition)
  S.updateProfile(s, { id: profile.id, name: 'Renamed' })
  S.closeTab(s, { id: tab.id }, 2)
  S.removeProfile(s, { id: profile.id })
  assert.equal(S.restore(s, { id: tab.id }, 3).sessionPartition, profile.partition)
  assert.equal(S.createTab(s, { url: 'default.example' }, 4).sessionPartition, 'persist:main')
  const loaded = S.load(JSON.parse(JSON.stringify(S.persistable(s))))
  assert.equal(S.getTab(loaded, tab.id).sessionPartition, profile.partition)
  assert.equal(loaded.profiles.some((p) => p.id === profile.id), false)
  const privateSpace = S.openIncognito(s)
  assert.throws(() => S.assignProfile(s, { spaceId: privateSpace.id, profileId: 'main' }), { code: 'bad_params' })
  assert.throws(() => S.createTab(s, { url: 'private.example', profileId: 'main' }, 5), { code: 'bad_params' })
  assert.throws(() => S.removeProfile(s, { id: 'main' }), { code: 'bad_params' })
})

test('external routing validates destinations, exact hosts outrank longest suffix, and lookalikes never match', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const work = S.createSpace(s, { name: 'Work' })
  const nested = S.createSpace(s, { name: 'Nested' })
  const profile = S.createProfile(s, { name: 'Work profile' })
  S.setLinkRule(s, { host: '*.example.com', spaceId: work.id, profileId: profile.id })
  S.setLinkRule(s, { host: '*.team.example.com', spaceId: nested.id })
  const exact = S.setLinkRule(s, { host: 'DOCS.team.example.com', spaceId: home })
  assert.equal(S.routeLink(s, { url: 'https://docs.team.example.com/path?q=1' }).spaceId, home)
  assert.equal(S.routeLink(s, { url: 'https://a.team.example.com/' }).spaceId, nested.id)
  const routed = S.routeLink(s, { url: 'https://docs.example.com/' })
  assert.deepEqual([routed.spaceId, routed.profileId, routed.sessionPartition], [work.id, profile.id, profile.partition])
  for (const url of ['https://example.com/', 'https://evilexample.com/', 'https://example.com.evil.test/']) assert.equal(S.routeLink(s, { url }).spaceId, home)
  for (const host of ['https://example.com', '*.com', '*example.com', 'example.com/path', 'example.com:443', 'user@example.com', '.example.com']) assert.throws(() => S.setLinkRule(s, { host, spaceId: home }), { code: 'bad_params' })
  const privateSpace = S.openIncognito(s)
  assert.throws(() => S.setLinkRule(s, { host: 'private.example', spaceId: privateSpace.id }), { code: 'bad_params' })
  assert.equal(S.routeLink(s, { url: 'https://unknown.example/' }).spaceId, home)
  assert.throws(() => S.routeLink(s, { url: 'file:///etc/passwd' }), { code: 'bad_params' })
  S.removeLinkRule(s, { id: exact.id })
  assert.equal(S.routeLink(s, { url: 'https://docs.team.example.com/' }).spaceId, nested.id)
  S.removeProfile(s, { id: profile.id })
  assert.equal(S.routeLink(s, { url: 'https://docs.example.com/' }).spaceId, home)
})

const openLink = (s, address, now) => {
  const { url, spaceId, needsSpace } = S.routeLink(s, { url: address })
  return S.createTab(s, { url, spaceId, needsSpace }, now)
}

test('a link from another app waits for its space only when no rule picks one and there are two to choose from', () => {
  const s = S.load()
  const waits = (url) => Boolean(S.routeLink(s, { url }).needsSpace)
  assert.equal(waits('https://a.example/'), false)
  S.openIncognito(s)
  assert.equal(waits('https://a.example/'), false, 'a link never opens in incognito, so it is not a choice')
  const work = S.createSpace(s, { name: 'Work' })
  assert.equal(waits('https://a.example/'), true)
  S.setLinkRule(s, { host: 'ruled.example', spaceId: work.id })
  assert.equal(waits('https://ruled.example/'), false)
})

test('a waiting link selects no space until it is given one, and then takes that space and its session', () => {
  const s = S.load()
  const home = s.spaces[0]
  const dev = S.createSpace(s, { name: 'Dev', profileId: S.createProfile(s, { name: 'Dev' }).id })
  const first = openLink(s, 'https://a.example/', 1)
  assert.deepEqual([first.needsSpace, S.bucketOf(first), s.activeTabId], [true, 'active', first.id])
  S.createTab(s, { url: 'https://dev.example/', spaceId: dev.id }, 2)
  S.activateTab(s, { id: first.id }, 3)
  assert.deepEqual([s.activeTabId, s.activeSpaceId], [first.id, dev.id], 'coming back to it keeps the space the user works in')
  const incognito = S.openIncognito(s)
  assert.throws(() => S.moveTab(s, { id: first.id, spaceId: incognito.id }, 4), { code: 'bad_params' })
  S.activateTab(s, { id: first.id }, 4)
  assert.deepEqual([first.needsSpace, S.isIncognito(s, s.activeSpaceId)], [true, false])
  // The space it stood in is an answer as much as any other.
  S.moveTab(s, { id: first.id, spaceId: home.id }, 5)
  assert.deepEqual([first.needsSpace, first.spaceId, first.sessionPartition, S.bucketOf(first), s.activeSpaceId], [undefined, home.id, home.sessionPartition, 'progress', home.id])
  const second = openLink(s, 'https://b.example/', 6)
  S.moveTab(s, { id: second.id, spaceId: dev.id }, 7)
  assert.deepEqual([second.needsSpace, second.spaceId, second.sessionPartition, second.profileId, S.bucketOf(second), s.activeSpaceId], [undefined, dev.id, dev.sessionPartition, dev.profileId, 'progress', dev.id])
})

test('a waiting link still waits after a new address, a restart and a trip through the archive', () => {
  const s = S.load()
  S.createSpace(s, { name: 'Work' })
  const { id } = openLink(s, 'https://a.example/', 1)
  S.navigateTab(s, { id, url: 'https://b.example/' }, 2)
  const restart = (state) => S.load(JSON.parse(JSON.stringify(S.persistable(state))))
  const next = restart(s)
  const tab = S.getTab(next, id)
  assert.deepEqual([tab.needsSpace, tab.url, S.bucketOf(tab), next.activeTabId], [true, 'https://b.example/', 'active', id])
  assert.deepEqual(S.closeTab(next, { id }, 3), { archived: id })
  const back = S.restore(restart(next), { id }, 4)
  assert.deepEqual([back.needsSpace, back.url, S.bucketOf(back)], [true, 'https://b.example/', 'active'])
})

test('no agent, split or peek can use a link that waits for its space', () => {
  const s = S.load()
  S.createSpace(s, { name: 'Work' })
  const page = S.createTab(s, { url: 'https://page.example/' }, 1)
  const { id } = openLink(s, 'https://a.example/', 2)
  for (const use of [() => S.handToAgent(s, { id, agent: 'omp' }, 3), () => S.agentRequest(s, { id, agent: 'omp' }), () => S.setSplit(s, { ids: [page.id, id] }, 3), () => S.createPeek(s, { url: 'https://b.example/', sourceId: id }, 3)]) assert.throws(use, { code: 'bad_params' })
})

test('split preserves identities, ratio and independent focus, rejects invalid pairs atomically and cleans removal', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const b = S.createTab(s, { url: 'b.example' }, 2)
  const c = S.createTab(s, { url: 'c.example' }, 3)
  const split = S.setSplit(s, { ids: [a.id, b.id], ratio: .35, activeId: a.id }, 4)
  assert.equal(S.activeTab(s), a)
  S.activateTab(s, { id: b.id }, 5)
  assert.equal(split.activeId, b.id)
  S.activateTab(s, { id: c.id }, 6)
  assert.equal(split.activeId, b.id)
  S.resizeSplit(s, { ratio: .65 })
  assert.deepEqual(S.load(JSON.parse(JSON.stringify(S.persistable(s)))).splitBySpace[home], { ids: [a.id, b.id], ratio: .65, activeId: b.id })
  assert.equal(S.sweep(s, {}, 1000 * HOUR).archived.includes(a.id), false)
  const work = S.createSpace(s, { name: 'Work' })
  const foreign = S.createTab(s, { url: 'foreign.example', spaceId: work.id }, 7)
  const agent = S.createTab(s, { url: 'agent.example', agent: 'omp' }, 8)
  const before = structuredClone(s)
  for (const params of [{ ids: [a.id, a.id] }, { ids: [a.id, foreign.id] }, { ids: [a.id, agent.id] }, { ids: [a.id, b.id], ratio: NaN }, { ids: [a.id, b.id], activeId: c.id }]) assert.throws(() => S.setSplit(s, params, 9), { code: 'bad_params' })
  assert.deepEqual(s, before)
  S.closeTab(s, { id: a.id }, 10)
  assert.equal(s.splitBySpace[home], undefined)
  S.restore(s, { id: a.id }, 11)
  S.setSplit(s, { ids: [a.id, b.id] }, 12)
  S.moveTab(s, { id: b.id, spaceId: work.id }, 13)
  assert.equal(s.splitBySpace[home], undefined)
})

test('user peek is same-session ephemeral state; promotion retains the exact tab and private promotion stays private', () => {
  const s = S.load()
  const source = S.createTab(s, { url: 'source.example' }, 1)
  source.sessionPartition = 'persist:source-session'
  const peek = S.createPeek(s, { url: 'https://target.example/', sourceId: source.id }, 2)
  assert.equal(peek.sessionPartition, source.sessionPartition)
  assert.equal(s.userPeek, peek.id)
  assert.equal(S.activeTab(s), source)
  assert.equal(S.visibleTabs(s).includes(peek), false)
  assert.equal(S.shownTabs(s).includes(peek), false)
  assert.equal(S.persistable(s).tabs.includes(peek), false)
  assert.equal(S.load(JSON.parse(JSON.stringify(s))).tabs.some((t) => t.id === peek.id), false)
  assert.deepEqual(S.sweep(s, {}, 1000 * HOUR).archived, [])
  assert.throws(() => S.setFolder(s, { id: peek.id, folder: 'Docs' }, 3), { code: 'bad_params' })
  assert.throws(() => S.setSplit(s, { ids: [source.id, peek.id] }, 3), { code: 'bad_params' })
  const promoted = S.promotePeek(s, {}, 4)
  assert.equal(promoted, peek)
  assert.equal(S.activeTab(s), peek)
  assert.equal(peek.sessionPartition, source.sessionPartition)
  assert.equal(peek.userPeek, undefined)
  assert.equal(s.userPeek, null)
  assert.ok(S.persistable(s).tabs.includes(peek))
  const transient = S.createPeek(s, { url: 'https://dismiss.example/' }, 5)
  assert.deepEqual(S.dismissPeek(s, {}), { closed: transient.id })
  assert.equal(S.findTab(s, transient.id), undefined)
  assert.deepEqual(s.archive, [])
  S.openIncognito(s)
  const privateSource = S.createTab(s, { url: 'private.example' }, 6)
  const privatePeek = S.createPeek(s, { url: 'https://private-target.example/' }, 7)
  assert.equal(privatePeek.sessionPartition, privateSource.sessionPartition)
  S.promotePeek(s, {}, 8)
  assert.equal(S.persistable(s).tabs.includes(privatePeek), false)
  S.closeTab(s, { id: privatePeek.id }, 9)
  assert.deepEqual(s.archive, [])
})

test('scalar browser settings reject partial invalid writes and persist valid nondefault choices', () => {
  const s = S.load()
  const before = structuredClone(s.settings)
  for (const params of [{ memorySaver: true, historyRetentionDays: -1 }, { downloadAskWhere: 1 }, { memorySaverMinutes: 0 }, { transcriptRetentionDays: 0 }, { downloadDirectory: 'bad\0path' }]) {
    assert.throws(() => S.setSettings(s, params), { code: 'bad_params' })
    assert.deepEqual(s.settings, before)
  }
  const values = { historyRetentionDays: 0, downloadAskWhere: true, downloadDirectory: '/home/user/Downloads', memorySaver: true, memorySaverMinutes: 10080, transcriptRecovery: true, transcriptRetentionDays: 3650 }
  S.setSettings(s, values)
  const loaded = S.load(JSON.parse(JSON.stringify(S.persistable(s))))
  for (const [key, value] of Object.entries(values)) assert.equal(loaded.settings[key], value)
})

test('split hide and explicit clearing release pairs, and private split metadata never persists', () => {
  const s = S.load()
  const a = S.createTab(s, { url: 'a.example' }, 1)
  const b = S.createTab(s, { url: 'b.example' }, 2)
  S.setSplit(s, { ids: [a.id, b.id] }, 3)
  S.hideDesk(s, { id: a.id })
  assert.equal(s.splitBySpace[a.spaceId], undefined)
  S.setSplit(s, { ids: [a.id, b.id] }, 4)
  S.clearSplit(s, {})
  assert.equal(s.splitBySpace[a.spaceId], undefined)
  assert.ok(S.findTab(s, a.id))
  assert.ok(S.findTab(s, b.id))
  S.openIncognito(s)
  const privateA = S.createTab(s, { url: 'private-a.example' }, 5)
  const privateB = S.createTab(s, { url: 'private-b.example' }, 6)
  S.setSplit(s, { ids: [privateA.id, privateB.id] }, 7)
  assert.ok(s.splitBySpace[privateA.spaceId])
  assert.deepEqual(S.persistable(s).splitBySpace, {})
})

test('replacing a peek drops only its ephemeral predecessor and invalid replacement leaves it intact', () => {
  const s = S.load()
  const source = S.createTab(s, { url: 'source.example' }, 1)
  const first = S.createPeek(s, { url: 'https://first.example/' }, 2)
  assert.throws(() => S.createPeek(s, { url: 'file:///private' }, 3), { code: 'bad_params' })
  assert.equal(s.userPeek, first.id)
  const second = S.createPeek(s, { url: 'https://second.example/' }, 4)
  assert.equal(S.findTab(s, first.id), undefined)
  assert.equal(S.findTab(s, source.id), source)
  assert.equal(s.userPeek, second.id)
  assert.deepEqual(S.closeTab(s, { id: second.id }, 5), { closed: second.id })
  assert.deepEqual(s.archive, [])
})

test('user peeks require an active-space source but allow independent nonselected Layer tabs', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const source = S.createTab(s, { url: 'source.example' }, 1)
  const selected = S.createTab(s, { url: 'selected.example' }, 2)
  const peek = S.createPeek(s, { sourceId: source.id, url: 'https://peek.example/' }, 3)
  assert.equal(S.activeTab(s), selected)
  S.activateSpace(s, { id: home })
  S.activateTab(s, { id: selected.id }, 4)
  assert.equal(s.userPeek, peek.id)
  const privateSpace = S.openIncognito(s)
  const privateSource = S.createTab(s, { url: 'private.example' }, 5)
  const privatePeek = S.createPeek(s, { url: 'https://private-peek.example/' }, 6)
  const before = structuredClone(s)
  assert.throws(() => S.createPeek(s, { sourceId: source.id, url: 'https://wrong-session.example/' }, 7), { code: 'bad_params' })
  assert.deepEqual(s, before)
  assert.equal(s.userPeek, privatePeek.id)
  S.activateSpace(s, { id: home })
  assert.equal(S.findTab(s, privatePeek.id), undefined)
  assert.throws(() => S.createPeek(s, { sourceId: privateSource.id, url: 'https://private-leak.example/' }, 8), { code: 'bad_params' })
  assert.equal(s.spaces.find((x) => x.id === privateSpace.id).incognito, true)
})

test('switching tabs, crossing incognito, or removing its space dismisses a peek without archiving it or retaining private content', () => {
  for (const transition of ['openIncognito', 'activateTab', 'removeSpace']) {
    const s = S.load()
    const home = s.activeSpaceId
    const homeTab = S.createTab(s, { url: 'home.example' }, 1)
    const work = S.createSpace(s, { name: 'Work' })
    S.activateSpace(s, { id: work.id })
    const source = S.createTab(s, { url: 'source.example' }, 2)
    const peek = S.createPeek(s, { url: 'https://peek.example/' }, 3)
    if (transition === 'openIncognito') S.openIncognito(s)
    if (transition === 'activateTab') S.activateTab(s, { id: homeTab.id }, 4)
    if (transition === 'removeSpace') S.removeSpace(s, { id: work.id }, 4)
    assert.equal(s.userPeek, null, transition)
    assert.equal(S.findTab(s, peek.id), undefined, transition)
    assert.equal(s.archive.some((t) => t.id === peek.id), false, transition)
    if (transition !== 'removeSpace') assert.equal(S.findTab(s, source.id), source)

    S.openIncognito(s)
    const privateSource = S.createTab(s, { url: 'private.example' }, 5)
    const privatePeek = S.createPeek(s, { url: 'https://private-peek.example/' }, 6)
    if (transition === 'activateTab') S.activateTab(s, { id: homeTab.id }, 7)
    else if (transition === 'removeSpace') S.removeSpace(s, { id: privateSource.spaceId }, 7)
    else S.activateSpace(s, { id: home })
    assert.equal(s.userPeek, null, `${transition}: private departure`)
    assert.equal(S.findTab(s, privatePeek.id), undefined)
    assert.equal(s.archive.some((t) => t.id === privatePeek.id), false)
  }
})

test('explicit folder index moves its tab subtree while preserving sibling order and identities', () => {
  const s = S.load()
  const a = S.createFolder(s, { name: 'A' })
  const b = S.createFolder(s, { name: 'B' })
  const child = S.createFolder(s, { name: 'Child', parentId: b.id })
  const empty = S.createFolder(s, { name: 'Empty' })
  const file = (label, folderId) => {
    const tab = S.createTab(s, { url: `${label}.example` }, 1)
    if (folderId) S.setFolder(s, { id: tab.id, folderId }, 2)
    else S.setFavorite(s, { id: tab.id, favorite: true }, 2)
    return tab
  }
  const favA = file('fav-a')
  const aTab = file('a', a.id)
  const favB = file('fav-b')
  const childTab = file('child', child.id)
  const favC = file('fav-c')
  const bTab = file('b', b.id)
  const selection = { ...s.activeTabBySpace }
  const partitions = s.tabs.map((t) => [t.id, t.sessionPartition])
  S.moveFolder(s, { id: b.id, index: 0 })
  assert.deepEqual(ids(s.tabs), ids([favA, childTab, bTab, aTab, favB, favC]))
  assert.deepEqual(ids(s.folders.filter((f) => !f.parentId)), [b.id, a.id, empty.id])
  assert.equal(child.parentId, b.id)
  assert.deepEqual(s.activeTabBySpace, selection)
  for (const [id, partition] of partitions) assert.equal(S.getTab(s, id).sessionPartition, partition)
  S.moveFolder(s, { id: b.id, index: 2 })
  assert.deepEqual(ids(s.tabs), ids([favA, aTab, childTab, bTab, favB, favC]))
  assert.deepEqual(ids(s.folders.filter((f) => !f.parentId)), [a.id, empty.id, b.id])
  const order = ids(s.tabs)
  S.moveFolder(s, { id: empty.id, index: 0 })
  assert.deepEqual(ids(s.tabs), order)
  assert.deepEqual(ids(s.folders.filter((f) => !f.parentId)), [empty.id, a.id, b.id])
})

test('nested folder index moves respect direct parent tabs and deeper descendants', () => {
  const s = S.load()
  const parent = S.createFolder(s, { name: 'Parent' })
  const a = S.createFolder(s, { name: 'A', parentId: parent.id })
  const b = S.createFolder(s, { name: 'B', parentId: parent.id })
  const deep = S.createFolder(s, { name: 'Deep', parentId: b.id })
  const tabs = [parent, a, parent, deep].map((f, index) => {
    const tab = S.createTab(s, { url: `tab-${index}.example` }, 1)
    S.setFolder(s, { id: tab.id, folderId: f.id }, 2)
    return tab
  })
  S.moveFolder(s, { id: b.id, index: 0 })
  assert.deepEqual(ids(s.tabs), ids([tabs[0], tabs[3], tabs[1], tabs[2]]))
  assert.deepEqual(ids(s.folders.filter((f) => f.parentId === parent.id)), [b.id, a.id])
  assert.equal(tabs[3].folderId, deep.id)
  assert.equal(tabs[3].folder, 'Parent / B / Deep')
})

const bucket = (s, tab) => S.bucketOf(S.findTab(s, tab.id))

test('buckets: a new tab is in progress, an imported or loaded tab is active, favorites and folder tabs have no status', () => {
  const s = S.load()
  const tab = S.createTab(s, { url: 'a.example' }, 0)
  assert.deepEqual([tab.status, bucket(s, tab)], ['progress', 'progress'])
  const fav = S.createTab(s, { url: 'fav.example' }, 0)
  S.setFavorite(s, { id: fav.id, favorite: true }, 0)
  const filed = S.createTab(s, { url: 'filed.example' }, 0)
  S.setFolder(s, { id: filed.id, folder: 'Docs' }, 0)
  assert.deepEqual([fav, filed].map((t) => [bucket(s, t), t.status, t.doneAt]), [['favorites', undefined, undefined], ['folders', undefined, undefined]])
  const counts = S.importSetup(s, { spaces: [{ name: 'Arc', pinned: [], tabs: [{ title: 'i', url: 'https://imported.example/' }], folders: [] }], favorites: [] }, 0)
  assert.deepEqual(counts, { spaces: 1, favorites: 0, pinned: 0, tabs: 1, already: 0, spaceIds: [s.spaces.find((x) => x.name === 'Arc').id] })
  assert.equal(S.bucketOf(s.tabs.find((t) => t.url === 'https://imported.example/')), 'active')
  const archived = S.createTab(s, { url: 'closed.example' }, 0)
  S.closeTab(s, { id: archived.id }, 1)
  assert.equal(bucket(s, S.restore(s, { id: archived.id }, 2)), 'progress')
  assert.equal(S.bucketOf({ favorite: true, folderId: 'f1', status: 'done' }), 'favorites')
})

test('buckets: settle moves a progress page to active when watched and unread when not, and nothing else', () => {
  const s = S.load()
  const [watched, away, again] = ['a', 'b', 'c'].map((x) => S.createTab(s, { url: `${x}.example` }, 0))
  assert.equal(S.settle(s, watched.id, true), true)
  assert.equal(S.settle(s, away.id, false), true)
  assert.deepEqual([watched, away, again].map((t) => bucket(s, t)), ['active', 'unread', 'progress'])
  assert.equal(S.settle(s, watched.id, false), false)
  assert.equal(S.settle(s, away.id, true), false)
  assert.deepEqual([bucket(s, watched), bucket(s, away)], ['active', 'unread'])
  assert.equal(S.settle(s, 'nope', true), false)
  S.navigateTab(s, { id: watched.id, url: 'https://other.example/' }, 1)
  S.navigateTab(s, { id: away.id, url: 'https://other.example/' }, 1)
  assert.deepEqual([bucket(s, watched), bucket(s, away)], ['active', 'unread'])
  const fav = S.createTab(s, { url: 'fav.example' }, 0)
  S.setFavorite(s, { id: fav.id, favorite: true }, 0)
  assert.equal(S.settle(s, fav.id, false), false)
  const chat = S.createTab(s, {}, 0, { id: 'c1', agent: 'Fake', title: 'Chat', favicon: '' })
  assert.deepEqual([S.settle(s, chat.id, false), bucket(s, chat)], [false, 'active'])
})

test('buckets: showing an unread or done tab makes it active; progress stays', () => {
  const s = S.load()
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((x) => S.createTab(s, { url: `${x}.example` }, 0))
  S.setBucket(s, { id: a.id, bucket: 'unread' }, 1)
  S.setBucket(s, { id: b.id, bucket: 'done' }, 1)
  S.activateTab(s, { id: a.id }, 2)
  assert.deepEqual([bucket(s, a), a.lastActiveAt], ['active', 2])
  S.activateTab(s, { id: b.id }, 3)
  assert.deepEqual([bucket(s, b), b.doneAt], ['active', undefined])
  S.activateTab(s, { id: c.id }, 4)
  assert.equal(bucket(s, c), 'progress')
  S.setBucket(s, { id: d.id, bucket: 'unread' }, 5)
  S.setBucket(s, { id: a.id, bucket: 'done' }, 5)
  S.cycleTab(s, { delta: -1 }, 6)
  assert.equal(S.activeTab(s), b)
  S.selectTab(s, { index: 0 }, 7)
  assert.equal(bucket(s, a), 'active')
})

test('buckets: activating a tab or closing the active tab marks the tab that appears active, while selecting a space leaves it unread', () => {
  const s = S.load()
  const home = s.activeSpaceId
  const work = S.createSpace(s, { name: 'Work' })
  const a = S.createTab(s, { url: 'a.example', spaceId: work.id }, 0)
  S.setBucket(s, { id: a.id, bucket: 'unread' }, 1)
  const b = S.createTab(s, { url: 'b.example', spaceId: home }, 0)
  S.activateTab(s, { id: b.id }, 1)
  assert.equal(bucket(s, a), 'unread')
  S.activateSpace(s, { id: work.id })
  assert.equal(bucket(s, a), 'unread', 'selecting a space does not activate or show its tabs')
  S.activateTab(s, { id: a.id }, 2)
  assert.equal(bucket(s, a), 'active')
  const c = S.createTab(s, { url: 'c.example', spaceId: work.id }, 2)
  S.setBucket(s, { id: a.id, bucket: 'done' }, 2)
  S.closeTab(s, { id: c.id }, 3)
  assert.deepEqual([S.activeTab(s), bucket(s, a)], [a, 'active'])
})

test('buckets: look moves only an unread or done active tab', () => {
  const s = S.load()
  assert.equal(S.look(s), false)
  const a = S.createTab(s, { url: 'a.example' }, 0)
  assert.equal(S.look(s), false)
  S.settle(s, a.id, false)
  assert.equal(S.look(s), true)
  assert.equal(bucket(s, a), 'active')
  assert.equal(S.look(s), false)
})

test('buckets: leaving favorites or folders puts the tab in active, entering clears its status', () => {
  const s = S.load()
  const a = S.createTab(s, { url: 'a.example' }, 0)
  S.setBucket(s, { id: a.id, bucket: 'unread' }, 1)
  S.setFavorite(s, { id: a.id, favorite: true }, 2)
  assert.deepEqual([bucket(s, a), a.status], ['favorites', undefined])
  S.setFavorite(s, { id: a.id, favorite: false }, 3)
  assert.deepEqual([bucket(s, a), a.status], ['active', 'active'])
  S.setFolder(s, { id: a.id, folder: 'Docs' }, 4)
  assert.deepEqual([bucket(s, a), a.status, a.favorite], ['folders', undefined, false])
  S.setFavorite(s, { id: a.id, favorite: true }, 5)
  assert.deepEqual([bucket(s, a), a.folderId], ['favorites', undefined])
  S.setFolder(s, { id: a.id, folder: 'Docs' }, 6)
  assert.deepEqual([bucket(s, a), a.status, a.favorite], ['folders', undefined, false])
  S.setFolder(s, { id: a.id, folderId: null }, 7)
  assert.deepEqual([bucket(s, a), a.status], ['active', 'active'])
  S.setBucket(s, { id: a.id, bucket: 'unread' }, 8)
  S.setFavorite(s, { id: a.id, favorite: false }, 9)
  S.setFolder(s, { id: a.id, folderId: null }, 9)
  assert.equal(bucket(s, a), 'unread')
})

test('buckets: setBucket moves a tab by hand and validates the bucket', () => {
  const s = S.load()
  const a = S.createTab(s, { url: 'a.example' }, 0)
  const b = S.createTab(s, { url: 'b.example' }, 0)
  assert.equal(bucket(s, a), 'progress')
  S.setBucket(s, { id: a.id, bucket: 'done' }, 5)
  assert.deepEqual([bucket(s, a), a.doneAt], ['done', 5])
  S.setBucket(s, { id: a.id, bucket: 'done' }, 9)
  assert.equal(a.doneAt, 5)
  S.setBucket(s, { id: a.id, bucket: 'unread' }, 10)
  assert.deepEqual([bucket(s, a), a.doneAt], ['unread', undefined])
  S.setBucket(s, { id: a.id, bucket: 'active' }, 11)
  assert.equal(bucket(s, a), 'active')
  S.setBucket(s, { id: a.id, bucket: 'favorites' }, 12)
  assert.deepEqual([bucket(s, a), a.favorite, a.status], ['favorites', true, undefined])
  S.setFolder(s, { id: a.id, folder: 'Docs' }, 13)
  assert.deepEqual([bucket(s, a), a.favorite, a.folder], ['folders', false, 'Docs'])
  S.setBucket(s, { id: a.id, bucket: 'done' }, 14)
  assert.deepEqual([bucket(s, a), a.favorite, a.folderId, a.status, a.doneAt], ['done', false, undefined, 'done', 14])
  S.setBucket(s, { id: a.id, bucket: 'favorites' }, 15)
  S.setBucket(s, { id: a.id, bucket: 'unread' }, 16)
  assert.deepEqual([bucket(s, a), a.favorite, a.folderId], ['unread', false, undefined])
  assert.equal(S.setBucket(s, { id: b.id, bucket: 'active' }, 19), b)
  for (const bucketName of ['progress', 'later', 'folders', 'nope', undefined, 3]) assert.throws(() => S.setBucket(s, { id: b.id, bucket: bucketName }, 20), { code: 'bad_params' })
  assert.throws(() => S.setBucket(s, { id: 'nope', bucket: 'done' }, 20), { code: 'not_found' })
  const agent = S.createTab(s, { url: 'agent.example', agent: 'omp' }, 0)
  assert.equal(S.setBucket(s, { id: agent.id, bucket: 'done' }, 20), agent)
  const source = S.activeTab(s)
  const peek = S.createPeek(s, { sourceId: source.id, url: 'https://peek.example/' }, 21)
  assert.throws(() => S.setBucket(s, { id: peek.id, bucket: 'done' }, 22), { code: 'bad_params' })
})

test('buckets: chatState follows a chat working and stopping, and leaves other tabs alone', () => {
  const s = S.load()
  const chat = S.createTab(s, {}, 0, { id: 'c1', agent: 'Fake', title: 'Chat', favicon: '' })
  assert.equal(S.chatState(s, chat.id, false, true), false)
  assert.equal(S.chatState(s, chat.id, true, true), true)
  assert.equal(bucket(s, chat), 'progress')
  assert.equal(S.chatState(s, chat.id, true, true), false)
  assert.equal(S.chatState(s, chat.id, false, false), true)
  assert.equal(bucket(s, chat), 'unread')
  assert.equal(S.chatState(s, chat.id, false, true), false)
  S.setBucket(s, { id: chat.id, bucket: 'done' }, 4)
  assert.equal(S.chatState(s, chat.id, true, false), true)
  assert.deepEqual([bucket(s, chat), chat.doneAt], ['progress', undefined])
  assert.equal(S.chatState(s, chat.id, false, true), true)
  assert.equal(bucket(s, chat), 'active')
  const web = S.createTab(s, { url: 'a.example' }, 0)
  assert.equal(S.chatState(s, web.id, true, false), false)
  assert.equal(S.chatState(s, 'nope', true, false), false)
  S.setFavorite(s, { id: chat.id, favorite: true }, 5)
  assert.equal(S.chatState(s, chat.id, true, false), false)
  assert.equal(bucket(s, chat), 'favorites')
})

test('buckets: the sweep settles pages that are not loading and never archives progress, favorite or folder tabs', () => {
  const s = S.load()
  const [loading, idle, fav, filed, active] = ['a', 'b', 'c', 'd', 'e'].map((x) => S.createTab(s, { url: `${x}.example` }, 0))
  S.setFavorite(s, { id: fav.id, favorite: true }, 0)
  S.setFolder(s, { id: filed.id, folder: 'Docs' }, 0)
  for (const tab of s.tabs) tab.lastActiveAt = 0
  assert.deepEqual(S.sweep(s, { loading: [loading.id, active.id] }, 1000 * HOUR), { archived: [idle.id], settled: [idle.id] })
  assert.deepEqual([loading, fav, filed, active].map((t) => bucket(s, t)), ['progress', 'favorites', 'folders', 'progress'])
  assert.deepEqual(S.sweep(s, { loading: [loading.id, active.id] }, 1100 * HOUR), { archived: [], settled: [] })
  assert.deepEqual(ids(s.tabs), [loading.id, fav.id, filed.id, active.id])
  S.settle(s, loading.id, false)
  assert.deepEqual(S.sweep(s, {}, 1100 * HOUR).archived, [loading.id])
  assert.equal(bucket(s, S.findTab(s, active.id)), 'unread')
})

test('buckets: a done tab is archived with the rest, a shown done tab is active again, and the active tab and a split pair stay', () => {
  const s = S.load()
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((x) => S.createTab(s, { url: `${x}.example` }, 0))
  for (const tab of s.tabs) S.settle(s, tab.id, false)
  S.setSplit(s, { ids: [a.id, b.id] }, 0)
  S.activateTab(s, { id: d.id }, 0)
  for (const tab of s.tabs) tab.lastActiveAt = 0
  assert.deepEqual(sweep(s, 1000 * HOUR), [c.id])
  assert.deepEqual([a, b, d].map((t) => bucket(s, t)), ['active', 'unread', 'active'])
  for (const tab of [a, b]) S.setBucket(s, { id: tab.id, bucket: 'done' }, 1000 * HOUR)
  assert.deepEqual(sweep(s, 1000 * HOUR), [])
  S.clearSplit(s)
  S.activateTab(s, { id: a.id }, 1000 * HOUR)
  assert.deepEqual([bucket(s, a), a.doneAt], ['active', undefined])
  assert.deepEqual(sweep(s, 1000 * HOUR + 1), [b.id])
  assert.deepEqual(ids(s.tabs), [a.id, d.id])
})

test('buckets: incognito tabs move through the buckets but are never archived or written', () => {
  const s = S.load()
  const space = S.openIncognito(s)
  const [a, b] = ['a', 'b'].map((x) => S.createTab(s, { url: `${x}.example` }, 0))
  assert.deepEqual([a, b].map((t) => bucket(s, t)), ['progress', 'progress'])
  S.settle(s, a.id, false)
  assert.equal(bucket(s, a), 'unread')
  S.setBucket(s, { id: b.id, bucket: 'unread' }, 1)
  S.activateTab(s, { id: a.id }, 2)
  assert.equal(bucket(s, a), 'active')
  assert.deepEqual(sweep(s, 1000 * HOUR), [])
  assert.deepEqual([bucket(s, b), s.archive.length], ['unread', 0])
  assert.equal(S.persistable(s).tabs.some((t) => t.spaceId === space.id), false)
})

test('buckets: status and doneAt are saved, and loading migrates legacy pinned tabs to favorites or folders', () => {
  const s = S.load()
  const space = s.spaces[0].id
  const tab = (id, fields) => ({ id, spaceId: space, url: `https://${id}.example/`, title: id, favicon: '', favorite: false, lastActiveAt: 1, createdAt: 1, sessionPartition: 'persist:main', ...fields })
  const loaded = S.load({
    spaces: s.spaces,
    folders: [{ id: 'f1', name: 'Docs', spaceId: space, parentId: null }],
    tabs: [
      tab('plain'), tab('unread', { status: 'unread' }), tab('done', { status: 'done', doneAt: 7 }), tab('nodone', { status: 'done' }), tab('progress', { status: 'progress' }), tab('junk', { status: 'sleeping', doneAt: 3 }),
      tab('fav', { favorite: true, status: 'unread' }), tab('pin', { pinned: true, status: 'done', doneAt: 5 }), tab('inFolder', { pinned: true, folderId: 'f1', status: 'done', doneAt: 5 })
    ]
  })
  assert.deepEqual(loaded.tabs.map((t) => [t.id, t.status, t.doneAt, S.bucketOf(t), t.favorite, t.pinned]), [
    ['plain', 'active', undefined, 'active', false, undefined], ['unread', 'unread', undefined, 'unread', false, undefined], ['done', 'done', 7, 'done', false, undefined], ['nodone', 'active', undefined, 'active', false, undefined], ['progress', 'active', undefined, 'active', false, undefined], ['junk', 'active', undefined, 'active', false, undefined],
    ['fav', undefined, undefined, 'favorites', true, undefined], ['pin', undefined, undefined, 'favorites', true, undefined], ['inFolder', undefined, undefined, 'folders', false, undefined]
  ])
  assert.equal(loaded.folders[0].favorite, undefined)
  const round = S.load(JSON.parse(JSON.stringify(S.persistable(loaded))))
  assert.deepEqual(round.tabs.map((t) => [t.status, t.doneAt]), loaded.tabs.map((t) => [t.status, t.doneAt]))
})

test('moving a tab to a space on another profile joins that session; the same profile keeps it', () => {
  const s = S.load()
  const dev = S.createSpace(s, { name: 'Dev', profileId: S.createProfile(s, { name: 'Dev' }).id })
  const other = S.createSpace(s, { name: 'Other', profileId: dev.profileId })
  const work = s.spaces[0]
  const tab = S.createTab(s, { url: 'https://work.example/', spaceId: dev.id }, 1)
  assert.equal(tab.sessionPartition, dev.sessionPartition)
  S.moveTab(s, { id: tab.id, spaceId: other.id }, 2)
  assert.deepEqual([tab.sessionPartition, tab.profileId], [dev.sessionPartition, dev.profileId])
  S.moveTab(s, { id: tab.id, spaceId: work.id }, 3)
  assert.deepEqual([tab.spaceId, tab.sessionPartition, tab.profileId], [work.id, work.sessionPartition, work.profileId])
})

test('moving a link peek to a space, its own included, makes it an active tab there', () => {
  const s = S.load()
  const dev = S.createSpace(s, { name: 'Dev', profileId: S.createProfile(s, { name: 'Dev' }).id })
  const home = s.spaces[0]
  const source = S.createTab(s, { url: 'https://home.example/' }, 1)
  assert.throws(() => S.moveTab(s, { id: source.id, spaceId: home.id, index: -1 }, 1), { code: 'bad_params' })
  const peek = S.createPeek(s, { url: 'https://work.example/', sourceId: source.id }, 2)
  assert.throws(() => S.moveTab(s, { id: peek.id }, 3), { code: 'bad_params' })
  S.moveTab(s, { id: peek.id, spaceId: home.id }, 3)
  assert.deepEqual([peek.userPeek, s.userPeek, s.activeTabBySpace[home.id]], [undefined, null, peek.id])
  const again = S.createPeek(s, { url: 'https://other.example/', sourceId: source.id }, 4)
  S.moveTab(s, { id: again.id, spaceId: dev.id }, 5)
  assert.deepEqual([again.userPeek, again.spaceId, again.sessionPartition, s.activeSpaceId, s.activeTabBySpace[dev.id]], [undefined, dev.id, dev.sessionPartition, dev.id, again.id])
})

test('moving a tab across the incognito boundary is still refused after sessions follow spaces', () => {
  const s = S.load()
  const home = s.spaces[0]
  const tab = S.createTab(s, { url: 'https://a.example/' }, 1)
  const incognito = S.openIncognito(s)
  const hidden = S.createTab(s, { url: 'https://b.example/' }, 2)
  assert.throws(() => S.moveTab(s, { id: tab.id, spaceId: incognito.id }, 3), { code: 'bad_params' })
  assert.throws(() => S.moveTab(s, { id: hidden.id, spaceId: home.id }, 3), { code: 'bad_params' })
  assert.equal(tab.sessionPartition, home.sessionPartition)
})

test('unloadTab hides a plain tab and picks the next shown tab without archiving it', () => {
  const s = S.load()
  s.deskSize = { width: 1200, height: 800 }
  const first = S.createTab(s, { url: 'https://a.example/' }, 1)
  const second = S.createTab(s, { url: 'https://b.example/' }, 2)
  assert.equal(s.activeTabId, second.id)
  assert.deepEqual(S.unloadTab(s, { id: second.id }), { unloaded: second.id })
  assert.equal(second.desk.hidden, true)
  assert.equal(s.activeTabId, first.id)
  assert.ok(S.findTab(s, second.id))
  assert.equal(s.archive.length, 0)
})

test('renameTab sets a persistent customTitle that survives navigation and clears on empty string', () => {
  const s = S.load()
  const tab = S.createTab(s, { url: 'https://a.example/' }, 1)
  S.renameTab(s, { id: tab.id, title: '  My Docs  ' }, 2)
  assert.equal(tab.customTitle, 'My Docs')
  assert.equal(tab.title, 'My Docs')
  S.navigateTab(s, { id: tab.id, url: 'https://a.example/page' }, 3)
  assert.equal(tab.title, 'My Docs')
  const reloaded = S.load(S.persistable(s))
  assert.equal(reloaded.tabs[0].customTitle, 'My Docs')
  S.renameTab(s, { id: tab.id, title: '   ' }, 4)
  assert.equal(tab.customTitle, undefined)
  assert.equal(tab.title, 'https://a.example/page')
})
