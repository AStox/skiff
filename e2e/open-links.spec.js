'use strict'
const { test, expect } = require('./fixtures')

// Another app in front: a plain window that has the keyboard, as under Xvfb (no window manager) is the closest thing to bb.
const putOtherAppInFront = async (skiff, deskId) => {
  await skiff.app.evaluate(({ BrowserWindow }) => {
    global.__away = new BrowserWindow({ x: 1200, y: 600, width: 200, height: 200 })
    global.__away.focus()
  })
  await expect.poll(() => skiff.app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isFocused(), deskId)).toBe(false)
}
const deskFocused = (skiff, deskId) => skiff.app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isFocused(), deskId)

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
