'use strict'
const { test, expect, dragStart, dragOver } = require('./fixtures')

const shellPage = async (skiff, suffix) => {
  await expect.poll(() => skiff.app.context().pages().some((page) => page.url().endsWith(suffix) && !page.isClosed())).toBe(true)
  return skiff.app.context().pages().find((page) => page.url().endsWith(suffix) && !page.isClosed())
}
const floatOpen = (skiff, file) => skiff.app.context().pages().some((page) => page.url().endsWith(file) && !page.isClosed())
const tabsAction = (skiff) => skiff.rpc('ui.emit', { name: 'buoy', data: { action: 'tabs' }, focus: false })
const pillFolder = (buoy, id) => buoy.locator(`#buoy-dock .buoy-folder[data-folder-id="${id}"]`)
const folderOf = async (skiff, id) => (await skiff.state()).folders.find((f) => f.id === id)

// The menu is native, so the spec plays the person: the next ui.menu records its labels and picks one.
const pickFromMenu = (skiff, label) => skiff.app.evaluate(({ Menu }, label) => {
  const popup = Menu.prototype.popup
  Menu.prototype.popup = function (options) {
    Menu.prototype.popup = popup
    global.__menuLabels = this.items.filter((item) => item.type !== 'separator').map((item) => item.label)
    this.items.find((item) => item.label === label).click()
    options.callback()
  }
}, label)

const pinnedIn = async (skiff, folderId, path) => {
  const id = (await skiff.rpc('tabs.create', { url: `${skiff.origin}${path}`, activate: false })).id
  await skiff.rpc('tabs.setPinned', { id, pinned: true, folderId })
  return id
}

// A folder of three pinned tabs, and one plain tab so something else is active.
async function seed(skiff, { favorite = true } = {}) {
  const folder = await skiff.rpc('folders.create', { name: 'Infra' })
  const tabs = []
  for (const path of ['/one?a', '/two?b', '/three?c']) tabs.push(await pinnedIn(skiff, folder.id, path))
  const plain = (await skiff.rpc('tabs.create', { url: `${skiff.origin}/one?plain` })).id
  if (favorite) await skiff.rpc('folders.update', { id: folder.id, favorite: true })
  return { folder, tabs, plain, space: (await skiff.state()).activeSpaceId }
}

test('a folder on the Buoy opens a list of its tabs, a second click closes it and a row makes that tab the active one', async ({ skiff }) => {
  const { folder, tabs, plain, space } = await seed(skiff)
  const buoy = await skiff.bar()
  const button = pillFolder(buoy, folder.id)
  await expect(button).toBeVisible()
  await expect(button).toHaveAttribute('aria-label', 'Infra, folder')
  await expect(button.locator('.fname')).toHaveText('Infra')
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  expect((await skiff.state()).activeTabBySpace[space]).toBe(plain)

  await button.click()
  const list = await shellPage(skiff, '/tablist.html')
  await expect(button).toHaveAttribute('aria-expanded', 'true')
  await expect(list.locator('#tablist')).toHaveAttribute('aria-label', 'Infra')
  const head = list.locator('#tablist-rows > li.folder-head')
  await expect(head).toHaveCount(1)
  await expect(head.locator('.label')).toHaveText('Infra')
  await expect(head.locator('.count')).toHaveText('3')
  await expect(list.locator('#tablist-rows > li')).toHaveCount(4)
  expect(await list.locator('#tablist-rows > li.row').evaluateAll((rows) => rows.map((r) => r.dataset.tabId))).toEqual(tabs)
  await expect(list.locator('#tablist .hidden-win')).toHaveCount(0)

  await button.click()
  await expect.poll(() => floatOpen(skiff, '/tablist.html')).toBe(false)
  await expect(button).toHaveAttribute('aria-expanded', 'false')

  await button.click()
  const again = await shellPage(skiff, '/tablist.html')
  await expect(again.locator('#tablist-rows > li.row')).toHaveCount(3)
  await again.locator(`[data-tab-id="${tabs[1]}"] .row-main`).click()
  await expect.poll(async () => (await skiff.state()).activeTabBySpace[space]).toBe(tabs[1])
  await expect.poll(() => floatOpen(skiff, '/tablist.html')).toBe(false)
  await expect(button).toHaveAttribute('aria-expanded', 'false')
})

test('a subfolder\'s tabs show in the list under its name', async ({ skiff }) => {
  const root = await skiff.rpc('folders.create', { name: 'Docs' })
  const child = await skiff.rpc('folders.create', { name: 'Specs', parentId: root.id })
  const top = await pinnedIn(skiff, root.id, '/one?top')
  const deep = await pinnedIn(skiff, child.id, '/two?deep')
  await skiff.rpc('folders.update', { id: root.id, favorite: true })
  const buoy = await skiff.bar()
  await expect(pillFolder(buoy, child.id)).toHaveCount(0)
  await pillFolder(buoy, root.id).click()
  const list = await shellPage(skiff, '/tablist.html')
  await expect(list.locator('#tablist-rows > li')).toHaveCount(4)
  expect(await list.locator('#tablist-rows > li').evaluateAll((lis) => lis.map((li) => li.dataset.tabId || li.textContent))).toEqual(['Docs2', top, 'Specs', deep])
})

test('the tabs action while a folder is listed switches to the plain tab list', async ({ skiff }) => {
  const { folder } = await seed(skiff)
  const buoy = await skiff.bar()
  const button = pillFolder(buoy, folder.id)
  await button.click()
  const list = await shellPage(skiff, '/tablist.html')
  await expect(list.locator('#tablist-rows > li.folder-head')).toHaveCount(1)
  await expect(button).toHaveAttribute('aria-expanded', 'true')

  await tabsAction(skiff)
  await expect(list.locator('#tablist-rows > li.folder-head')).toHaveCount(0)
  await expect(list.locator('#tablist-rows > li.row').first()).toBeVisible()
  await expect(list.locator('#tablist')).toHaveAttribute('aria-label', 'Active tabs')
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  expect(floatOpen(skiff, '/tablist.html')).toBe(true)
})

test('Remove from Buoy on the pill takes the folder off but leaves it under Pinned', async ({ skiff }) => {
  const { folder } = await seed(skiff)
  const buoy = await skiff.bar()
  await pickFromMenu(skiff, 'Remove from Buoy')
  await pillFolder(buoy, folder.id).click({ button: 'right' })
  await expect.poll(async () => (await folderOf(skiff, folder.id)).favorite).toBeUndefined()
  expect(await skiff.app.evaluate(() => global.__menuLabels)).toEqual(['Remove from Buoy'])
  await expect(pillFolder(buoy, folder.id)).toHaveCount(0)
  const card = await skiff.card()
  await expect(card.locator(`#list li[data-folder-id="${folder.id}"]`)).toBeVisible()
  await expect(card.locator('#favorites .folder-tile')).toHaveCount(0)
})

test('Show on Buoy from the card adds a tile that shows only that folder; All tabs and Escape bring the list back', async ({ skiff }) => {
  const { folder, tabs, plain } = await seed(skiff, { favorite: false })
  const card = await skiff.card()
  await pickFromMenu(skiff, 'Show on Buoy')
  await card.locator(`#list li[data-folder-id="${folder.id}"]`).click({ button: 'right' })
  await expect.poll(async () => (await folderOf(skiff, folder.id)).favorite).toBe(true)
  expect(await skiff.app.evaluate(() => global.__menuLabels)).toEqual(['Show on Buoy'])
  await expect(pillFolder(await skiff.bar(), folder.id)).toHaveCount(1)

  const tile = card.locator(`#favorites .folder-tile[data-folder-id="${folder.id}"]`)
  await expect(tile).toBeVisible()
  await expect(tile.locator('.fname')).toHaveText('Infra')
  await tile.locator('.tile-main').click()
  await expect(tile).toHaveClass(/current/)
  await expect(card.locator('#list .folder-view')).toHaveCount(1)
  await expect(card.locator('#list .folder-view .count')).toHaveText('3')
  expect(await card.locator('#list li.row[data-tab-id]').evaluateAll((rows) => rows.map((r) => r.dataset.tabId))).toEqual(tabs)
  await expect(card.locator(`#list [data-tab-id="${plain}"]`)).toHaveCount(0)
  await expect(card.locator('#chips .chip[aria-pressed="true"]')).toHaveCount(0)

  await card.locator('#folder-all').click()
  await expect(card.locator('#list .folder-view')).toHaveCount(0)
  await expect(card.locator(`#list [data-tab-id="${plain}"]`)).toBeVisible()
  await expect(tile).not.toHaveClass(/current/)

  await tile.locator('.tile-main').click()
  await expect(card.locator('#list .folder-view')).toHaveCount(1)
  await card.keyboard.press('Escape')
  await expect(card.locator('#list .folder-view')).toHaveCount(0)
  await expect(card.locator('#buoy.open')).toHaveCount(1)
  await expect(card.locator(`#list [data-tab-id="${plain}"]`)).toBeVisible()
})

test('dragging a folder head from Pinned onto the favorites row puts it on the Buoy', async ({ skiff }) => {
  const { folder } = await seed(skiff, { favorite: false })
  const card = await skiff.card()
  const head = card.locator(`#list li[data-folder-id="${folder.id}"]`)
  await dragStart(card, head)
  const zone = card.locator('#favorites .drop-zone')
  await expect(zone).toBeVisible()
  await dragOver(card, zone)
  await expect(card.locator('#favorites')).toHaveClass(/drop-target/)
  await expect(card.locator('#drag-caption')).toHaveText('Show on Buoy')
  await card.mouse.up()
  await expect.poll(async () => (await folderOf(skiff, folder.id)).favorite).toBe(true)
  await expect(card.locator(`#favorites .folder-tile[data-folder-id="${folder.id}"]`)).toBeVisible()
  await expect(head).toBeVisible()
  await expect(card.locator('.drop-zone')).toHaveCount(0)
})
