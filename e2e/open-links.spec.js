'use strict'
const { test, expect } = require('./fixtures')

// Another app in front: a plain window that has the keyboard, as under Xvfb (no window manager) is the closest thing to bb.
const putOtherAppInFront = async (skiff, deskId) => {
  await skiff.app.evaluate(({ BrowserWindow }) => {
    global.__away = new BrowserWindow({ x: 1200, y: 600, width: 200, height: 200 })
    global.__away.focus()
  })
  await expect.poll(() => skiff.app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isFocused(), deskId)).toBe(false)
  // Skiff counts as left 100ms after that. This window claims the keyboard for as long as it lives, so a raise before then is taken for its.
  await skiff.shell.waitForTimeout(150)
}
const deskFocused = (skiff, deskId) => skiff.app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isFocused(), deskId)
const openUrl = (skiff, url) => skiff.app.evaluate(({ app }, u) => app.emit('open-url', { preventDefault() {} }, u), url)
// Work and Dev, each with a session of its own.
const twoSpaces = async (skiff) => {
  const [work] = (await skiff.state()).spaces
  await skiff.rpc('spaces.update', { id: work.id, name: 'Work' })
  const dev = await skiff.rpc('spaces.create', { name: 'Dev' })
  await skiff.rpc('profiles.assign', { spaceId: dev.id, profileId: (await skiff.rpc('profiles.create', { name: 'Dev' })).id })
  return { work, dev }
}
// The question a waiting link's tab shows, and that tab.
const question = async (skiff, url) => {
  await expect.poll(() => skiff.state().then((s) => s.tabs.some((t) => t.url === url && t.needsSpace))).toBe(true)
  const { id } = (await skiff.state()).tabs.find((t) => t.url === url)
  const at = (p) => !p.isClosed() && p.url().endsWith(`/choose-space.html?id=${id}`)
  await expect.poll(() => skiff.app.context().pages().some(at)).toBe(true)
  const page = skiff.app.context().pages().find(at)
  await expect(page.getByRole('heading', { name: 'Open in which space?' })).toBeVisible()
  return { id, page }
}
// An answer closes the question's page before the key press is over, which Playwright reports as an error.
const answer = (page, key) => page.keyboard.press(key).catch((error) => { if (!/has been closed/.test(error.message)) throw error })
const tabOf = async (skiff, id) => (await skiff.state()).tabs.find((t) => t.id === id)
// The address of the page that has the keyboard.
const keyboardIn = (skiff) => skiff.app.evaluate(({ webContents }) => webContents.getFocusedWebContents()?.getURL() || '')

test('a link another app opens brings Skiff in front; an agent tab stays behind', async ({ skiff }) => {
  const deskId = await skiff.onDesk((win) => win.id)
  await putOtherAppInFront(skiff, deskId)

  // An agent opens a tab in the background: nothing comes forward.
  const agent = await skiff.rpc('tabs.create', { url: `${skiff.origin}/agent/one`, agent: 'omp', activate: false })
  await skiff.shell.waitForTimeout(500)
  expect(await deskFocused(skiff, deskId)).toBe(false)
  expect((await skiff.state()).tabs.some((t) => t.id === agent.id)).toBe(true)

  // open-url, the way macOS hands a link to the default browser.
  await skiff.app.evaluate(({ app }, url) => app.emit('open-url', { preventDefault() {} }, url), `${skiff.origin}/from-open-url`)
  await expect.poll(() => skiff.state().then((s) => s.tabs.some((t) => t.url === `${skiff.origin}/from-open-url`))).toBe(true)
  await expect.poll(() => deskFocused(skiff, deskId)).toBe(true)
  const opened = (await skiff.state()).tabs.find((t) => t.url === `${skiff.origin}/from-open-url`)
  const state = await skiff.state()
  expect(state.activeTabBySpace[state.activeSpaceId]).toBe(opened.id)

  // A second launch with a URL argument takes the same path.
  await skiff.app.evaluate(({ BrowserWindow }) => { global.__away.destroy(); global.__away = null })
  await putOtherAppInFront(skiff, deskId)
  await skiff.app.evaluate(({ app }, url) => app.emit('second-instance', {}, [process.execPath, url], process.cwd()), `${skiff.origin}/from-second`)
  await expect.poll(() => skiff.state().then((s) => s.tabs.some((t) => t.url === `${skiff.origin}/from-second`))).toBe(true)
  await expect.poll(() => deskFocused(skiff, deskId)).toBe(true)
})

test('a skiff://tab link shows that tab and brings Skiff in front', async ({ skiff }) => {
  const deskId = await skiff.onDesk((win) => win.id)
  const shown = async () => { const s = await skiff.state(); return s.activeTabBySpace[s.activeSpaceId] }
  const agent = await skiff.rpc('tabs.create', { url: `${skiff.origin}/agent/sign-in`, agent: 'bb', activate: false })
  expect(await shown()).not.toBe(agent.id)
  await putOtherAppInFront(skiff, deskId)

  // From another app (bb), as macOS hands it over.
  await skiff.app.evaluate(({ app }, url) => app.emit('open-url', { preventDefault() {} }, url), `skiff://tab/${agent.id}`)
  await expect.poll(shown).toBe(agent.id)
  await expect.poll(() => deskFocused(skiff, deskId)).toBe(true)
  const tabs = (await skiff.state()).tabs.length

  // From a page in Skiff (bb's web app opens app links with location.assign).
  const other = await skiff.rpc('tabs.create', { url: `${skiff.origin}/links-page` })
  await expect.poll(shown).toBe(other.id)
  await (await skiff.page('/links-page')).evaluate((url) => location.assign(url), `skiff://tab/${agent.id}`)
  await expect.poll(shown).toBe(agent.id)

  // A tab its agent has finished with went to the archive: the link brings it back.
  await skiff.rpc('agent.finish', { tabId: agent.id, agent: 'bb' })
  await expect.poll(() => skiff.state().then((s) => s.tabs.some((t) => t.id === agent.id))).toBe(false)
  await skiff.app.evaluate(({ app }, url) => app.emit('open-url', { preventDefault() {} }, url), `skiff://tab/${agent.id}`)
  await expect.poll(shown).toBe(agent.id)
  expect((await skiff.state()).tabs.find((t) => t.id === agent.id).url).toBe(`${skiff.origin}/agent/sign-in`)

  // A tab that is gone for good still brings Skiff in front and opens nothing.
  await skiff.app.evaluate(({ BrowserWindow }) => { global.__away?.destroy(); global.__away = null })
  await putOtherAppInFront(skiff, deskId)
  await skiff.app.evaluate(({ app }) => app.emit('open-url', { preventDefault() {} }, 'skiff://tab/tgone0000'))
  await expect.poll(() => deskFocused(skiff, deskId)).toBe(true)
  expect(await shown()).toBe(agent.id)
  expect((await skiff.state()).tabs.length).toBe(tabs + 1)
})

test('closing the tab a link from another app opened hands the front back to that app', async ({ skiff }) => {
  const deskId = await skiff.onDesk((win) => win.id)
  const open = (url) => skiff.app.evaluate(({ app }, u) => app.emit('open-url', { preventDefault() {} }, u), url)
  const tabAt = async (path) => { await expect.poll(() => skiff.state().then((s) => s.tabs.some((t) => t.url === `${skiff.origin}${path}`))).toBe(true); return (await skiff.state()).tabs.find((t) => t.url === `${skiff.origin}${path}`) }
  const restored = () => skiff.app.evaluate(() => global.__restored.slice())
  const inFront = (front) => expect.poll(() => skiff.rpc('ui.inFront').then((r) => r.front)).toBe(front)
  const reset = () => skiff.app.evaluate(() => { global.__restored.length = 0; global.__away?.destroy(); global.__away = null })
  const away = async () => { await putOtherAppInFront(skiff, deskId); await inFront(false) }
  const deskBack = async () => {
    await skiff.app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).focus(), deskId)
    await expect.poll(() => deskFocused(skiff, deskId)).toBe(true)
    await inFront(true)
  }

  // 1. The link's tab is the one on top and Skiff stayed in front: closing it gives the keyboard back to the other app.
  await away()
  await open(`${skiff.origin}/handback-1`)
  const first = await tabAt('/handback-1')
  await expect.poll(() => deskFocused(skiff, deskId)).toBe(true)
  await inFront(true)
  await skiff.rpc('tabs.close', { id: first.id })
  await expect.poll(restored).toEqual(['away'])
  await expect.poll(() => deskFocused(skiff, deskId)).toBe(false)

  // 2. Another tab became the active one in between: closing the link's tab stays in Skiff.
  await reset()
  const other = await skiff.rpc('tabs.create', { url: `${skiff.origin}/handback-other` })
  await away()
  await open(`${skiff.origin}/handback-2`)
  const second = await tabAt('/handback-2')
  await expect.poll(() => deskFocused(skiff, deskId)).toBe(true)
  await skiff.rpc('tabs.activate', { id: other.id })
  await skiff.rpc('tabs.activate', { id: second.id })
  await skiff.rpc('tabs.close', { id: second.id })
  await expect.poll(() => skiff.state().then((s) => s.tabs.some((t) => t.id === second.id))).toBe(false)
  expect(await restored()).toEqual([])
  expect(await deskFocused(skiff, deskId)).toBe(true)

  // 3. Skiff was already in front when the link arrived: nothing to hand back.
  await reset()
  await deskBack()
  await open(`${skiff.origin}/handback-3`)
  const third = await tabAt('/handback-3')
  await skiff.rpc('tabs.close', { id: third.id })
  await expect.poll(() => skiff.state().then((s) => s.tabs.some((t) => t.id === third.id))).toBe(false)
  expect(await restored()).toEqual([])

  // 4. The person went back to the other app and raised Skiff again themselves: not Skiff's to hand back.
  await reset()
  await away()
  await open(`${skiff.origin}/handback-4`)
  const fourth = await tabAt('/handback-4')
  await inFront(true)
  await skiff.app.evaluate(() => global.__away.focus())
  await inFront(false)
  await skiff.rpc('ui.raise')
  await inFront(true)
  await skiff.rpc('tabs.close', { id: fourth.id })
  await expect.poll(() => skiff.state().then((s) => s.tabs.some((t) => t.id === fourth.id))).toBe(false)
  expect(await restored()).toEqual([])
})

test('a link from another app asks for its space, loads nothing before the answer, and opens in the space picked', async ({ skiff }) => {
  const deskId = await skiff.onDesk((win) => win.id)
  const { work, dev } = await twoSpaces(skiff)
  const link = `${skiff.origin}/asked?for=space`
  await putOtherAppInFront(skiff, deskId)
  await openUrl(skiff, link)
  const { id, page } = await question(skiff, link)
  await expect.poll(() => deskFocused(skiff, deskId)).toBe(true)
  await expect.poll(() => keyboardIn(skiff)).toBe(page.url())
  await expect(page.locator('#link')).toHaveText(link.replace('http://', ''))
  await expect(page.locator('#spaces .name')).toHaveText(['Work', 'Dev'])

  // It is in no space yet: the Buoy keeps its icon apart from both spaces' own.
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/work-page`, spaceId: work.id })
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/dev-page`, spaceId: dev.id })
  await skiff.rpc('tabs.activate', { id })
  const icon = `.buoy-tab[data-tab-id="${id}"]`
  const buoy = await skiff.bar()
  await expect(buoy.locator(`#buoy-dock > ${icon}`)).toHaveAttribute('aria-label', 'Choose a space for 127.0.0.1')
  await expect(buoy.locator('.buoy-seg')).toHaveCount(2)
  // A space added meanwhile is one more choice; Enter alone picks none.
  await skiff.rpc('spaces.create', { name: 'Third' })
  await expect(page.locator('#spaces .name')).toHaveText(['Work', 'Dev', 'Third'])
  await page.keyboard.press('Enter')
  await skiff.shell.waitForTimeout(300)
  expect(await tabOf(skiff, id)).toMatchObject({ needsSpace: true, spaceId: null, title: 'Choose a space' })
  expect(skiff.requests).not.toContain('/asked?for=space')

  await answer(page, '2')
  await expect.poll(() => tabOf(skiff, id)).toMatchObject({ spaceId: dev.id, sessionPartition: (await skiff.state()).spaces.find((s) => s.id === dev.id).sessionPartition, title: 'Fixture reading' })
  expect(await tabOf(skiff, id)).not.toHaveProperty('needsSpace')
  expect((await skiff.state()).activeSpaceId).toBe(dev.id)
  await expect.poll(() => keyboardIn(skiff)).toBe(link)
  await expect(buoy.locator(`.buoy-seg[data-space-id="${dev.id}"] ${icon}`)).toHaveCount(1)
})

test('a link that is not given a space opens nothing and hands the front back; it asks again when reopened', async ({ skiff }) => {
  const deskId = await skiff.onDesk((win) => win.id)
  const { work } = await twoSpaces(skiff)
  const link = `${skiff.origin}/declined`
  const inFront = (front) => expect.poll(() => skiff.rpc('ui.inFront').then((r) => r.front)).toBe(front)
  await putOtherAppInFront(skiff, deskId)
  await inFront(false)
  await openUrl(skiff, link)
  const { id, page } = await question(skiff, link)
  await inFront(true)
  await answer(page, 'Escape')
  await expect.poll(() => tabOf(skiff, id)).toBeUndefined()
  await expect.poll(() => skiff.app.evaluate(() => global.__restored.slice())).toEqual(['away'])
  await expect.poll(() => deskFocused(skiff, deskId)).toBe(false)

  await skiff.rpc('archive.restore')
  const again = await question(skiff, link)
  expect(again.id).toBe(id)
  expect(skiff.requests).not.toContain('/declined')
  await again.page.getByRole('button', { name: 'Work' }).click()
  await expect.poll(() => tabOf(skiff, id)).toMatchObject({ spaceId: work.id, title: 'Fixture reading' })
})

test('a link left waiting stays as it is behind other tabs and through a restart, and nothing else can load it', async ({ skiff }) => {
  const { dev } = await twoSpaces(skiff)
  const link = `${skiff.origin}/left-waiting`
  await openUrl(skiff, link)
  const { id } = await question(skiff, link)
  const other = await skiff.rpc('tabs.create', { url: `${skiff.origin}/other`, spaceId: dev.id })
  await skiff.rpc('tabs.activate', { id })
  expect((await skiff.state()).activeSpaceId, 'looking at it changes no space').toBe(dev.id)

  // Its address can change and be copied, but it stays a question; neither agents nor page tools reach it.
  const moved = `${skiff.origin}/still-waiting`
  await skiff.rpc('tabs.navigate', { id, url: moved })
  expect(await skiff.rpc('tabs.copyUrl', { id })).toEqual({ url: moved })
  await expect((await question(skiff, moved)).page.locator('#rest')).toHaveText('/still-waiting')
  for (const [method, params] of [['tabs.read', { id }], ['find.open', { id }], ['tabs.recover', { id }], ['tabs.duplicate', { id }], ['agent.requestTab', { tabId: id, agent: 'omp' }]]) await expect(skiff.rpc(method, params), method).rejects.toThrow('bad_params')
  expect((await skiff.rpc('tabs.list')).tabs.map((t) => t.id)).toEqual([other.id])

  await skiff.restart()
  const { page } = await question(skiff, moved)
  expect(skiff.requests.filter((url) => url.endsWith('waiting'))).toEqual([])
  await page.keyboard.press('ArrowUp')
  await answer(page, 'Enter')
  await expect.poll(() => tabOf(skiff, id)).toMatchObject({ spaceId: dev.id, title: 'Fixture reading' })

  // A rule for the host is the answer, so that link is not asked about.
  await skiff.rpc('links.setRule', { host: '127.0.0.1', spaceId: dev.id })
  await openUrl(skiff, `${skiff.origin}/ruled`)
  await expect.poll(() => skiff.state().then((s) => s.tabs.find((t) => t.url === `${skiff.origin}/ruled`))).toMatchObject({ spaceId: dev.id, title: 'Fixture reading' })
})

test('remembering a space for a domain saves a rule and opens later links there without asking', async ({ skiff }) => {
  const { work, dev } = await twoSpaces(skiff)
  const first = `${skiff.origin}/remember-one`
  const second = `${skiff.origin}/remember-two`
  await openUrl(skiff, first)
  const q1 = await question(skiff, first)
  await openUrl(skiff, second)
  const q2 = await question(skiff, second)

  // Shortcut R toggles the checkbox; picking Dev saves a rule for the host and opens the tab there.
  await expect(q2.page.getByRole('checkbox', { name: 'Remember space for 127.0.0.1' })).not.toBeChecked()
  await q2.page.keyboard.press('r')
  await expect(q2.page.getByRole('checkbox', { name: 'Remember space for 127.0.0.1' })).toBeChecked()
  await answer(q2.page, '2')
  await expect.poll(() => tabOf(skiff, q2.id)).toMatchObject({ spaceId: dev.id, title: 'Fixture reading' })
  expect((await skiff.state()).linkRules).toMatchObject([{ host: '127.0.0.1', spaceId: dev.id }])

  // A new external link for that domain now skips the prompt and opens straight in Dev.
  const third = `${skiff.origin}/remember-three`
  await openUrl(skiff, third)
  await expect.poll(() => skiff.state().then((s) => s.tabs.find((t) => t.url === third))).toMatchObject({ spaceId: dev.id, title: 'Fixture reading' })

  // A second tab that was already waiting can still update the existing rule by checking the box and picking Work.
  await skiff.rpc('tabs.activate', { id: q1.id })
  await q1.page.getByRole('checkbox', { name: 'Remember space for 127.0.0.1' }).click()
  await q1.page.getByRole('button', { name: 'Work' }).click()
  await expect.poll(() => tabOf(skiff, q1.id)).toMatchObject({ spaceId: work.id, title: 'Fixture reading' })
  expect((await skiff.state()).linkRules).toMatchObject([{ host: '127.0.0.1', spaceId: work.id }])

  // Later links follow the updated rule.
  const fourth = `${skiff.origin}/remember-four`
  await openUrl(skiff, fourth)
  await expect.poll(() => skiff.state().then((s) => s.tabs.find((t) => t.url === fourth))).toMatchObject({ spaceId: work.id, title: 'Fixture reading' })
})
