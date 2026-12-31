'use strict'
const { test, expect } = require('./fixtures')

// Linux has no macOS desktops, so the entry fakes two: ids 3 and 1, Desktop 1 and Desktop 2, the first current.
test.use({ fixtureOptions: { desktops: [3, 1] } })

const shellPage = async (skiff, suffix) => {
  const at = (page) => page.url().endsWith(suffix) && !page.isClosed()
  await expect.poll(() => skiff.app.context().pages().some(at)).toBe(true)
  const page = skiff.app.context().pages().find(at)
  await page.emulateMedia({ colorScheme: 'light' })
  return page
}
const deskWindows = async (skiff) => (await skiff.app.evaluate(() => global.__skiffDesktops.windows())).sort((a, b) => a.desktop - b.desktop)
const childrenOn = async (skiff, desktop) => (await deskWindows(skiff)).find((w) => w.desktop === desktop)?.children ?? []
const children = async (skiff) => childrenOn(skiff, await skiff.app.evaluate(() => global.__skiffDesktops.current))
const exposed = async (skiff) => (await children(skiff)).includes('expose.html')
const pagesOn = async (skiff, desktop) => (await childrenOn(skiff, desktop)).filter((name) => name.startsWith('/')).sort()
const pages = async (skiff) => (await children(skiff)).filter((name) => name.startsWith('/')).sort()
const switchTo = async (skiff, id) => {
  await skiff.app.evaluate((_, id) => global.__skiffDesktops.switchTo(id), id)
  await expect.poll(async () => (await skiff.state()).desktops.current).toBe(id)
}
const byPath = async (skiff) => Object.fromEntries((await skiff.state()).tabs.map((t) => [new URL(t.url).pathname, t]))

test('tabs belong to the desktop they open on, the desk shows only that desktop\'s pages, and a tab from another desktop moves here when picked', async ({ skiff }) => {
  expect((await skiff.state()).desktops).toEqual({ current: 3, list: [{ id: 3, number: 1 }, { id: 1, number: 2 }] })
  // One desk window per desktop, none visible on every desktop; only the Buoy's float is, over full-screen apps too.
  expect(await deskWindows(skiff)).toEqual([{ id: expect.any(Number), desktop: 3, allWorkspaces: false, children: expect.any(Array) }])
  expect((await skiff.audit()).allWorkspaces.filter((call) => !call.visibleOnFullScreen)).toEqual([])
  const one = (await skiff.rpc('tabs.create', { url: `${skiff.origin}/one` })).id
  const two = (await skiff.rpc('tabs.create', { url: `${skiff.origin}/two` })).id
  await expect.poll(() => pages(skiff)).toEqual(['/one', '/two'])

  // Desktop 2: nothing of Desktop 1 shows, and a tab opened now belongs to Desktop 2.
  await switchTo(skiff, 1)
  await expect.poll(() => pages(skiff)).toEqual([])
  let state = await skiff.state()
  expect(state.activeTabBySpace[state.activeSpaceId]).toBeUndefined()
  const three = (await skiff.rpc('tabs.create', { url: `${skiff.origin}/three` })).id
  await expect.poll(() => pages(skiff)).toEqual(['/three'])
  // Desktop 2 has its own window; Desktop 1's still holds its own pages and only those.
  const windows = await deskWindows(skiff)
  expect(windows.map((w) => [w.desktop, w.allWorkspaces])).toEqual([[1, false], [3, false]])
  expect(await pagesOn(skiff, 1)).toEqual(['/three'])
  expect(await pagesOn(skiff, 3)).toEqual(['/one', '/two'])
  state = await skiff.state()
  expect(state.tabs.map((t) => [t.id, t.desktopId])).toEqual([[one, 3], [two, 3], [three, 1]])
  const listed = (await skiff.rpc('tabs.list')).tabs
  expect(listed.map((t) => [t.id, t.desktop])).toEqual([[one, 1], [two, 1], [three, 2]])

  // Back on Desktop 1 the tab left active there shows again, and Ctrl+Tab order stays on this desktop.
  await switchTo(skiff, 3)
  await expect.poll(() => pages(skiff)).toEqual(['/one', '/two'])
  expect((await deskWindows(skiff)).map((w) => w.id)).toEqual(windows.map((w) => w.id))
  expect(await pagesOn(skiff, 1)).toEqual(['/three'])
  state = await skiff.state()
  expect(state.activeTabBySpace[state.activeSpaceId]).toBe(two)
  expect((await skiff.rpc('tabs.select', { index: -1 })).id).toBe(two)
  expect((await skiff.rpc('tabs.cycle', { delta: 1 })).id).toBe(one)
  expect((await skiff.rpc('tabs.cycle', { delta: 1 })).id).toBe(two)

  // Picking a tab of Desktop 2 by the API brings it here; Skiff never changes desktops.
  await skiff.rpc('tabs.activate', { id: three })
  await expect.poll(() => pages(skiff)).toEqual(['/one', '/three', '/two'])
  expect(await pagesOn(skiff, 1)).toEqual([])
  expect((await byPath(skiff))['/three'].desktopId).toBe(3)
  expect((await skiff.state()).desktops.current).toBe(3)
})

test('a favorite closed on one desktop stays closed after a visit to the other, and each desktop keeps a window active', async ({ skiff }) => {
  const favorite = async (path) => {
    const { id } = await skiff.rpc('tabs.create', { url: `${skiff.origin}${path}` })
    await skiff.rpc('tabs.setFavorite', { id, favorite: true })
    return id
  }
  const active = async () => { const state = await skiff.state(); return state.activeTabBySpace[state.activeSpaceId] }
  const x = await favorite('/x')
  const top = await favorite('/top')
  await switchTo(skiff, 1)
  const inbox = await favorite('/inbox')
  await switchTo(skiff, 3)
  await skiff.rpc('tabs.activate', { id: x })
  await expect.poll(() => pages(skiff)).toEqual(['/top', '/x'])
  await skiff.shortcut('CmdOrCtrl+W')
  await expect.poll(() => pages(skiff)).toEqual(['/top'])

  // Desktop 2: its window is the active tab without a click.
  await switchTo(skiff, 1)
  await expect.poll(active).toBe(inbox)
  await skiff.rpc('tabs.activate', { id: inbox })

  // Back on Desktop 1 the closed favorite was the last one used there, and it stays closed.
  await switchTo(skiff, 3)
  await expect.poll(active).toBe(top)
  expect(await pages(skiff)).toEqual(['/top'])
  expect(await pagesOn(skiff, 1)).toEqual(['/inbox'])
  expect((await byPath(skiff))['/x'].desk.hidden).toBe(true)
})

test('the tab list and exposé show the space\'s tabs of every desktop under their desktop, and picking one from the other desktop moves it here', async ({ skiff }) => {
  const one = (await skiff.rpc('tabs.create', { url: `${skiff.origin}/one` })).id
  const two = (await skiff.rpc('tabs.create', { url: `${skiff.origin}/two` })).id
  await switchTo(skiff, 1)
  const three = (await skiff.rpc('tabs.create', { url: `${skiff.origin}/three` })).id
  await switchTo(skiff, 3)
  await expect.poll(() => pages(skiff)).toEqual(['/one', '/two'])

  // The tab list: a heading per desktop in desktop order, this one marked, each tab under its own.
  const buoy = await shellPage(skiff, '/buoy.html')
  // The pill shows the space's tabs of every desktop.
  for (const id of [one, two, three]) await expect(buoy.locator(`.buoy-tab[data-tab-id="${id}"]`)).toBeVisible()
  await skiff.rpc('ui.emit', { name: 'buoy', data: { action: 'tabs' }, focus: false })
  await expect.poll(() => skiff.app.context().pages().filter((p) => p.url().endsWith('/tablist.html') && !p.isClosed()).length).toBe(1)
  const list = await shellPage(skiff, '/tablist.html')
  await expect(list.locator('#tablist .desk-head')).toHaveText(['Desktop 1 · this desktop', 'Desktop 2'])
  expect(await list.locator('#tablist-rows > li').evaluateAll((items) => items.map((li) => li.dataset.tabId || li.textContent))).toEqual(['Desktop 1 · this desktop', one, two, 'Desktop 2', three])
  await list.keyboard.press('Escape').catch(() => {})
  await expect.poll(() => skiff.app.context().pages().filter((p) => p.url().endsWith('/tablist.html') && !p.isClosed()).length).toBe(0)

  // Exposé: this desktop's windows as ever, the other desktop's tab in a labelled tray group with no picture.
  await skiff.rpc('ui.emit', { name: 'expose', focus: false })
  await expect.poll(() => exposed(skiff)).toBe(true)
  const expose = await shellPage(skiff, '/expose.html')
  await expect(expose.locator('.slot')).toHaveCount(3)
  await expect(expose.locator('.slot:not(.shelved)')).toHaveCount(2)
  await expect(expose.locator('.tray-group .tray-label')).toHaveText('Desktop 2')
  const other = expose.locator(`.slot[data-tab-id="${three}"]`)
  await expect(other).toHaveClass(/shelved/)
  await expect(other).toHaveAttribute('aria-label', 'Fixture reading, Desktop 2')
  await expect(other.locator('img.shot')).toHaveCount(0)
  await expect(other.locator('.blank')).toHaveText('Fixture reading')
  await expect(expose.locator('html')).toHaveClass(/\bsettled\b/)
  await other.click()
  await expect.poll(() => exposed(skiff)).toBe(false)
  await expect.poll(() => pages(skiff)).toEqual(['/one', '/three', '/two'])
  const state = await skiff.state()
  expect(state.activeTabBySpace[state.activeSpaceId]).toBe(three)
  expect(state.tabs.map((t) => t.desktopId)).toEqual([3, 3, 3])
  expect(state.desktops.current).toBe(3)

  // With every tab here, Desktop 2 has none and its group and heading are gone.
  await skiff.rpc('ui.emit', { name: 'expose', focus: false })
  await expect.poll(() => exposed(skiff)).toBe(true)
  const again = await shellPage(skiff, '/expose.html')
  await expect(again.locator('.slot')).toHaveCount(3)
  await expect(again.locator('.tray-group')).toHaveCount(0)
  await skiff.rpc('ui.emit', { name: 'expose', focus: false })
  await expect.poll(() => exposed(skiff)).toBe(false)
})

test('tabs on a desktop that no longer exists join the current one, and with one desktop nothing is labelled', async ({ skiff }) => {
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/one` })
  await switchTo(skiff, 1)
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/two` })
  await skiff.app.evaluate(() => { global.__skiffDesktops.ids = [1] })
  await skiff.app.evaluate(() => global.__skiffDesktops.switchTo(1))
  await expect.poll(async () => (await skiff.state()).desktops.list.length).toBe(1)
  const state = await skiff.state()
  expect(state.tabs.map((t) => t.desktopId)).toEqual([1, 1])
  await expect.poll(() => pages(skiff)).toEqual(['/one', '/two'])
  await shellPage(skiff, '/buoy.html')
  await skiff.rpc('ui.emit', { name: 'buoy', data: { action: 'tabs' }, focus: false })
  const list = await shellPage(skiff, '/tablist.html')
  await expect(list.locator('#tablist .row')).toHaveCount(2)
  await expect(list.locator('#tablist .desk-head')).toHaveCount(0)
})

test('a desktop that no longer exists loses its window, and a desktop that comes back gets a new one', async ({ skiff }) => {
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/one` })
  await switchTo(skiff, 1)
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/two` })
  await expect.poll(async () => (await deskWindows(skiff)).map((w) => w.desktop)).toEqual([1, 3])
  await skiff.app.evaluate(() => { global.__skiffDesktops.ids = [1] })
  await skiff.app.evaluate(() => global.__skiffDesktops.switchTo(1))
  await expect.poll(async () => (await deskWindows(skiff)).map((w) => w.desktop)).toEqual([1])
  await expect.poll(() => pagesOn(skiff, 1)).toEqual(['/one', '/two'])
  await skiff.app.evaluate(() => { global.__skiffDesktops.ids = [3, 1] })
  await switchTo(skiff, 3)
  await expect.poll(async () => (await deskWindows(skiff)).map((w) => w.desktop)).toEqual([1, 3])
})

test('an empty desktop in an arranged layout draws no space border and marks no tab active', async ({ skiff }) => {
  await skiff.rpc('settings.set', { tabLayout: 'nest' })
  const one = (await skiff.rpc('tabs.create', { url: `${skiff.origin}/one` })).id
  await expect.poll(() => pages(skiff)).toEqual(['/one'])
  const basePages = () => skiff.app.context().pages().filter((p) => p.url().endsWith('/index.html') && !p.isClosed())
  const desk1 = basePages()[0]
  await expect(desk1.locator('html')).toHaveClass(/\bedged\b/)
  const buoy = await shellPage(skiff, '/buoy.html')
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${one}"]`)).toHaveClass(/\bcurrent\b/)

  await switchTo(skiff, 1)
  await expect.poll(() => basePages().length).toBe(2)
  const desk2 = basePages().find((p) => p !== desk1)
  const state = await skiff.state()
  expect(state.activeTabId).toBeNull()
  expect(state.activeTabBySpace[state.activeSpaceId]).toBe(one)
  await expect(desk2.locator('html')).not.toHaveClass(/\bedged\b/)
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${one}"]`)).not.toHaveClass(/\bcurrent\b/)
})

test('switching desktops to another app clears the Buoy highlight when the parked desk window blurs', async ({ skiff }) => {
  const one = (await skiff.rpc('tabs.create', { url: `${skiff.origin}/one` })).id
  await expect.poll(() => pages(skiff)).toEqual(['/one'])
  const buoy = await shellPage(skiff, '/buoy.html')
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${one}"]`)).toHaveClass(/\bcurrent\b/)

  // Desktop 3's window is still focused when macOS parks it during a switch to Desktop 1, then blurs as the other app on Desktop 1 takes focus.
  await switchTo(skiff, 1)
  const two = (await skiff.rpc('tabs.create', { url: `${skiff.origin}/two` })).id
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${two}"]`)).toHaveClass(/\bcurrent\b/)

  await skiff.app.evaluate(({ BrowserWindow }) => {
    const parked = BrowserWindow.getAllWindows().find((w) => w.isFocused() && w.webContents.getURL().endsWith('/index.html'))
    global.__away = new BrowserWindow({ x: 1200, y: 600, width: 200, height: 200 })
    global.__away.focus()
    parked?.blur()
  })
  try {
    await expect.poll(async () => (await skiff.rpc('ui.inFront')).front).toBe(false)
    await expect(buoy.locator(`.buoy-tab[data-tab-id="${two}"]`)).not.toHaveClass(/\bcurrent\b/)
  } finally {
    await skiff.app.evaluate(() => { global.__away?.destroy(); global.__away = null })
  }
})
