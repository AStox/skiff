'use strict'
const { test, expect } = require('./fixtures')

const shellPage = async (skiff, suffix) => {
  await expect.poll(() => skiff.app.context().pages().some((page) => page.url().endsWith(suffix) && !page.isClosed())).toBe(true)
  return skiff.app.context().pages().find((page) => page.url().endsWith(suffix) && !page.isClosed())
}
const floatOpen = (skiff, file) => skiff.app.context().pages().some((page) => page.url().endsWith(file) && !page.isClosed())
const createTab = async (skiff, path, params = {}) => (await skiff.rpc('tabs.create', { url: `${skiff.origin}${path}`, ...params })).id
const icon = (buoy, id) => buoy.locator(`.buoy-tab[data-tab-id="${id}"]`)
const items = (buoy) => buoy.locator('#buoy-dock .buoy-agent')
const active = async (skiff) => (await skiff.state()).activeTabId
const listed = (list) => list.locator('#tablist-rows > li.row').evaluateAll((rows) => rows.map((r) => r.dataset.tabId))

test('an agent\'s tabs are one item that lists them: a second click closes the list, a row goes to its tab, and the item follows tabs as they come and go', async ({ skiff }) => {
  const user = await createTab(skiff, '/one?mine')
  const first = await createTab(skiff, '/one?a', { agent: 'bb' })
  const buoy = await skiff.bar()
  // One tab looks as any agent tab does.
  await expect(icon(buoy, first)).toHaveAttribute('data-agent-state', 'working')
  await expect(items(buoy)).toHaveCount(0)

  const ids = [first]
  for (const path of ['/two?b', '/one?c', '/two?d', '/one?e']) ids.push(await createTab(skiff, path, { agent: 'bb' }))
  const item = items(buoy)
  await expect(item).toHaveCount(1)
  for (const id of ids) await expect(icon(buoy, id)).toHaveCount(0)
  await expect(icon(buoy, user)).toHaveCount(1)
  await expect(item.locator('.favicon')).toHaveCount(3)
  await expect(item.locator('.rest')).toHaveText('+2')
  await expect(item).toHaveAttribute('data-agent-state', 'working')
  await expect(item).toHaveAttribute('aria-label', /^bb working, 5 tabs: /)
  await expect(item).toHaveAttribute('aria-expanded', 'false')
  await expect(item).not.toHaveClass(/current/)

  await item.click()
  const list = await shellPage(skiff, '/tablist.html')
  await expect(item).toHaveAttribute('aria-expanded', 'true')
  await expect(list.locator('#tablist')).toHaveAttribute('aria-label', 'bb')
  await expect(list.locator('.agent-head .label')).toHaveText('bb')
  await expect(list.locator('.agent-head .count')).toHaveText('5')
  expect(await listed(list)).toEqual(ids)
  expect(await active(skiff)).toBe(user)

  // A tab the agent closes leaves the open list.
  await skiff.rpc('tabs.close', { id: ids[4] })
  await expect.poll(() => listed(list)).toEqual(ids.slice(0, 4))
  await expect(item.locator('.rest')).toHaveText('+1')

  await item.click()
  await expect.poll(() => floatOpen(skiff, '/tablist.html')).toBe(false)
  await expect(item).toHaveAttribute('aria-expanded', 'false')

  await item.click()
  const again = await shellPage(skiff, '/tablist.html')
  await again.locator(`[data-tab-id="${ids[1]}"] .row-main`).click()
  await expect.poll(() => active(skiff)).toBe(ids[1])
  await expect.poll(() => floatOpen(skiff, '/tablist.html')).toBe(false)
  await expect(item).toHaveClass(/current/)

  // Down to one it is a plain agent icon again.
  for (const id of ids.slice(1, 4)) await skiff.rpc('tabs.close', { id })
  await expect(items(buoy)).toHaveCount(0)
  await expect(icon(buoy, first)).toHaveClass(/agent-tab/)
})

test('the list opens centred over the item, and the plain tab list still opens from the pill\'s side', async ({ skiff }) => {
  for (let i = 0; i < 10; i++) await createTab(skiff, `/one?mine${i}`)
  for (const path of ['/one?a', '/two?b']) await createTab(skiff, path, { agent: 'bb' })
  const buoy = await skiff.bar()
  const spot = (page, selector) => page.locator(selector).evaluate((el) => { const b = el.getBoundingClientRect(); return { left: screenX + b.x, middle: screenX + b.x + b.width / 2 } })
  await items(buoy).click()
  const list = await shellPage(skiff, '/tablist.html')
  await expect(list.locator('.agent-head')).toBeVisible()
  const item = await spot(buoy, '.buoy-agent')
  await expect.poll(async () => Math.abs((await spot(list, '#tablist')).middle - item.middle)).toBeLessThan(2)
  await skiff.rpc('ui.emit', { name: 'buoy', data: { action: 'tabs' }, focus: false })
  await expect(list.locator('.agent-head')).toHaveCount(0)
  const pill = await spot(buoy, '#buoy')
  await expect.poll(async () => Math.abs((await spot(list, '#tablist')).left - pill.left)).toBeLessThan(2)
})

test('the list closes when the agent has finished with its tabs', async ({ skiff }) => {
  await createTab(skiff, '/one?mine')
  const ids = [await createTab(skiff, '/one?a', { agent: 'bb' }), await createTab(skiff, '/two?b', { agent: 'bb' })]
  const buoy = await skiff.bar()
  await items(buoy).click()
  const list = await shellPage(skiff, '/tablist.html')
  await expect.poll(() => listed(list)).toEqual(ids)
  for (const id of ids) await skiff.rpc('agent.finish', { tabId: id, agent: 'bb' })
  await expect.poll(() => floatOpen(skiff, '/tablist.html')).toBe(false)
  await expect(items(buoy)).toHaveCount(0)
})

test('two conversations of one agent name are two items, and an agent in two spaces has one in each', async ({ skiff }) => {
  const home = (await skiff.state()).activeSpaceId
  await createTab(skiff, '/one?mine')
  const pair = async (params) => [await createTab(skiff, '/one', { agent: 'bb', ...params }), await createTab(skiff, '/two', { agent: 'bb', ...params })]
  const one = await pair({ thread: 'thr_first' })
  const two = await pair({ thread: 'thr_second' })
  const other = (await skiff.rpc('spaces.create', { name: 'Second' })).id
  const away = await pair({ thread: 'thr_first', spaceId: other })
  const buoy = await skiff.bar()
  await expect(items(buoy)).toHaveCount(3)
  await expect(buoy.locator(`.buoy-seg[data-space-id="${home}"] .buoy-agent`)).toHaveCount(2)
  await expect(buoy.locator(`.buoy-seg[data-space-id="${other}"] .buoy-agent`)).toHaveCount(1)
  for (const [n, ids] of [[0, one], [1, two], [2, away]]) {
    await items(buoy).nth(n).click()
    const list = await shellPage(skiff, '/tablist.html')
    await expect.poll(() => listed(list)).toEqual(ids)
  }
})

test('the most urgent tab gives the item its state, and a click goes to the one that waits for an answer', async ({ skiff }) => {
  await createTab(skiff, '/one?mine')
  const ids = [await createTab(skiff, '/one?a', { agent: 'bb' }), await createTab(skiff, '/two?b', { agent: 'bb' }), await createTab(skiff, '/one?c', { agent: 'bb' })]
  const buoy = await skiff.bar()
  const item = items(buoy)
  for (const id of ids) await skiff.rpc('agent.giveBack', { id })
  await expect(item).toHaveAttribute('data-agent-state', 'idle')
  await expect(item).not.toHaveClass(/agent-working/)
  await skiff.rpc('tabs.snapshot', { tabId: ids[1], agent: 'bb' })
  await expect(item).toHaveAttribute('data-agent-state', 'working')
  await expect(item).toHaveClass(/agent-working/)

  const asking = skiff.http('agent.requestTab', { id: ids[2], agent: 'Claude' })
  await expect(item).toHaveAttribute('data-agent-state', 'asking')
  await expect(item.locator('.buoy-ask')).toHaveText('?')
  await expect(item).toHaveAttribute('aria-label', /^Claude wants this tab: /)
  await item.click()
  await expect.poll(() => active(skiff)).toBe(ids[2])
  expect(floatOpen(skiff, '/tablist.html')).toBe(false)
  await skiff.rpc('agent.answerTab', { id: ids[2], allow: false })
  await asking
  await expect(item).toHaveAttribute('data-agent-state', 'working')
})

test('a favorite handed to an agent keeps its place, and the item folds into +N as all its tabs', async ({ skiff }) => {
  const fav = await createTab(skiff, '/one?fav')
  await skiff.rpc('tabs.setFavorite', { id: fav, favorite: true })
  await skiff.rpc('tabs.handToAgent', { id: fav, agent: 'bb' })
  const held = []
  for (const path of ['/one?a', '/two?b', '/one?c']) held.push(await createTab(skiff, path, { agent: 'bb' }))
  const buoy = await skiff.bar()
  await expect(icon(buoy, fav)).toHaveClass(/buoy-fav.*agent-tab/)
  await expect(items(buoy)).toHaveAttribute('aria-label', /, 3 tabs: /)
  // So short a pill holds neither the item nor its neighbours, and the count is of tabs.
  await buoy.evaluate(() => { places.shared = { ...places.shared, maxWidth: 120 }; dockKeys.delete(document.getElementById('buoy-dock')); renderPill() })
  await expect(items(buoy)).toHaveCount(0)
  await expect(buoy.locator('#buoy-more')).toHaveText(/^\+[34]$/)
})

test('in a column the item stacks its icons and stays as narrow as the pill', async ({ skiff }) => {
  await createTab(skiff, '/one?mine')
  for (const path of ['/one?a', '/two?b', '/one?c', '/two?d']) await createTab(skiff, path, { agent: 'bb' })
  await skiff.rpc('settings.set', { buoyOrientation: 'vertical' })
  const buoy = await skiff.bar()
  await expect(buoy.locator('#buoy.vertical')).toHaveCount(1)
  const box = await items(buoy).boundingBox()
  expect(box.width).toBe(24)
  expect(box.height).toBeGreaterThan(40)
  expect((await buoy.locator('#buoy').boundingBox()).width).toBe(30)
  await items(buoy).click()
  expect((await listed(await shellPage(skiff, '/tablist.html'))).length).toBe(4)
})
