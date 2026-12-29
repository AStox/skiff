'use strict'
const { test, expect } = require('./fixtures')
const { withStandaloneSkiff } = require('./standalone')

// Where a page's view lives: the desk window (the one showing the shell) or the hidden agent window, and how that window stands.
const where = (skiff, path) => skiff.app.evaluate(({ BrowserWindow }, url) => {
  for (const w of BrowserWindow.getAllWindows()) {
    const pages = w.contentView.children.filter((v) => v.webContents?.getURL().startsWith('http'))
    const view = pages.find((v) => v.webContents.getURL() === url)
    if (view) return { desk: w.webContents.getURL().endsWith('/index.html'), front: view === pages.at(-1), bounds: view.getBounds(), visible: w.isVisible(), focused: w.isFocused(), focusable: w.isFocusable(), pageFocused: view.webContents.isFocused() }
  }
  return null
}, skiff.origin + path)
// Runs in the page through the main process, so Playwright's focus emulation plays no part.
const inPage = (skiff, path, code, gesture = false) => skiff.app.evaluate(({ webContents }, [url, code, gesture]) => {
  const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)
  return wc ? wc.executeJavaScript(code, gesture) : null
}, [skiff.origin + path, code, gesture])
const pageFocused = (skiff, path) => skiff.app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find((w) => w.getURL() === url).isFocused(), skiff.origin + path)
const deskWindow = (skiff) => skiff.app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().endsWith('/index.html'))
  return { focused: w.isFocused(), pages: w.contentView.children.filter((v) => v.webContents?.getURL().startsWith('http')).map((v) => ({ path: new URL(v.webContents.getURL()).pathname, ...v.getBounds() })) }
})
// Windows other than the desk that hold a page: the hidden agent window, which exists only while an agent tab has a page.
const agentWindows = (skiff) => skiff.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => !w.webContents.getURL().endsWith('/index.html') && w.contentView.children.some((v) => v.webContents?.getURL().startsWith('http'))).length)
const counters = (skiff, path) => inPage(skiff, path, '[window.ticks || 0, window.rafs || 0, document.visibilityState]')
// A hidden page that keeps repainting gets about one animation frame a second (see README), so frames only need to advance.
async function keepsRunning(skiff, path) {
  await expect.poll(async () => (await counters(skiff, path))?.[1] || 0).toBeGreaterThan(0)
  const [ticks, rafs] = await counters(skiff, path)
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const [ticks2, rafs2, visibility] = await counters(skiff, path)
  expect(ticks2 - ticks, 'interval ticks in 2.5s').toBeGreaterThan(20)
  expect(rafs2 - rafs, 'animation frames in 2.5s').toBeGreaterThan(0)
  return visibility
}
// The PNG's size, and how many sampled pixels show the page's green background or anything else.
const pixels = (skiff, png) => skiff.app.evaluate(({ nativeImage }, png) => {
  const image = nativeImage.createFromBuffer(Buffer.from(png, 'base64'))
  const bitmap = image.toBitmap()
  let green = 0
  let other = 0
  for (let i = 0; i < bitmap.length; i += 4 * 97) {
    const [b, g, r] = [bitmap[i], bitmap[i + 1], bitmap[i + 2]]
    if (Math.abs(r - 0x2f) < 12 && Math.abs(g - 0x9e) < 12 && Math.abs(b - 0x5b) < 12) green++
    else other++
  }
  return { ...image.getSize(), green, other }
}, png)
async function expectCaptured(skiff, id) {
  const shot = await skiff.rpc('ui.capture', { target: 'page', id })
  const seen = await pixels(skiff, shot.png)
  expect([seen.width, seen.height, shot.width, shot.height]).toEqual([1280, 800, 1280, 800])
  expect(seen.green / (seen.green + seen.other), 'the page background fills most of the capture').toBeGreaterThan(0.8)
  expect(seen.other, 'the heading and link show too').toBeGreaterThan(0)
}
const requested = (skiff, path) => skiff.requests.filter((url) => url === path).length

const shellPage = async (skiff, suffix) => {
  await expect.poll(() => skiff.app.context().pages().some((page) => page.url().endsWith(suffix))).toBe(true)
  return skiff.app.context().pages().find((page) => page.url().endsWith(suffix))
}

test('an agent tab is an ordinary tab that loads parked, never takes focus, keeps running, and the agent can capture and read it', async ({ skiff }) => {
  await skiff.rpc('tabs.create', { url: skiff.origin + '/user' })
  const page = await skiff.page('/user')
  await page.waitForLoadState()
  await skiff.rpc('ui.focusPage')
  await page.locator('input').focus()
  await expect.poll(() => pageFocused(skiff, '/user')).toBe(true)
  const before = await skiff.state()
  const windowFocused = (await deskWindow(skiff)).focused

  const tab = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent/one', agent: 'omp', activate: true })
  expect(tab).toMatchObject({ agent: 'omp', agentState: 'working', agentControl: 'agent', spaceId: before.activeSpaceId, sessionPartition: 'persist:main' })
  await expect.poll(() => where(skiff, '/agent/one')).toMatchObject({ desk: false, bounds: { x: 0, y: 0, width: 1280, height: 800 }, visible: false, focused: false, focusable: false, pageFocused: false })
  expect(await keepsRunning(skiff, '/agent/one')).toBe('visible')

  // It is a tab of the space like any other, and nothing else changed: the user's tab stays the active one.
  const after = await skiff.state()
  expect(after.tabs.map((t) => t.id).sort()).toEqual([...before.tabs.map((t) => t.id), tab.id].sort())
  expect(after.tabs.find((t) => t.id === tab.id)).toMatchObject({ spaceId: before.activeSpaceId, agent: 'omp', agentState: 'working', agentControl: 'agent', loading: false })
  expect(after.tabs.filter((t) => t.spaceId === before.activeSpaceId && t.agent).map((t) => t.id)).toEqual([tab.id])
  expect(after).not.toHaveProperty('agentTabs')
  expect(after).not.toHaveProperty('peek')
  expect([after.activeSpaceId, after.activeTabBySpace]).toEqual([before.activeSpaceId, before.activeTabBySpace])
  expect((await deskWindow(skiff)).pages.map((p) => p.path)).toEqual(['/user'])
  // The keyboard stays where the user left it.
  expect(await pageFocused(skiff, '/user')).toBe(true)
  expect((await deskWindow(skiff)).focused).toBe(windowFocused)
  await page.keyboard.type('still mine')
  await expect(page.locator('input')).toHaveValue('still mine')
  expect(await pageFocused(skiff, '/user')).toBe(true)
  expect((await where(skiff, '/agent/one')).pageFocused).toBe(false)

  await expectCaptured(skiff, tab.id)
  const read = await skiff.rpc('tabs.read', { id: tab.id })
  expect(read).toMatchObject({ title: 'Agent one', url: skiff.origin + '/agent/one', selection: '' })
  expect(read.text).toContain('Agent fixture /agent/one')
  // Saved like any tab: after a restart it is back, still omp's but idle, with no page and no hidden window.
  await skiff.restart()
  expect((await skiff.state()).tabs.filter((t) => t.agent).map((t) => [t.id, t.agent, t.agentState, t.agentControl])).toEqual([[tab.id, 'omp', 'idle', 'agent']])
  expect(await agentWindows(skiff)).toBe(0)
})

test('an agent tab behind the page in front does not load after a restart until it is shown', async ({ skiff }) => {
  await skiff.rpc('settings.set', { tabLayout: 'full' })
  const agents = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent/one', agent: 'omp' })
  await skiff.rpc('tabs.activate', { id: agents.id })
  const plain = await skiff.rpc('tabs.create', { url: skiff.origin + '/plain' })
  await skiff.rpc('tabs.create', { url: skiff.origin + '/user' })
  const lifecycle = async (tab) => (await skiff.state()).tabs.find((t) => t.id === tab.id).lifecycle
  await skiff.restart()
  // The background loader takes three tabs at a time, so it has been round once the plain one is loaded.
  await expect.poll(() => lifecycle(plain)).toBe('live')
  expect(await lifecycle(agents)).toBeUndefined()
  await skiff.rpc('tabs.activate', { id: agents.id })
  await expect.poll(() => lifecycle(agents)).toBe('live')
})

test('an agent tab starts as a hidden desk window with a badge and dot, picking its row puts it on the desk with its frame and no reload, hiding it parks it where the agent keeps working, and closing it archives it', async ({ skiff }) => {
  const user = (await skiff.rpc('tabs.create', { url: skiff.origin + '/user' })).id
  await skiff.page('/user')
  const tab = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent/one', agent: 'omp' })
  await keepsRunning(skiff, '/agent/one')
  await inPage(skiff, '/agent/one', 'window.__mark = 42')
  const loads = requested(skiff, '/agent/one')
  expect(loads).toBe(1)
  // It starts as a hidden desk window, so its page is parked.
  expect(await where(skiff, '/agent/one')).toMatchObject({ desk: false, visible: false })
  expect(await inPage(skiff, '/agent/one', 'window.__mark')).toBe(42)

  const hidden = await skiff.state()
  expect(hidden.tabs.find((t) => t.id === tab.id).desk.hidden).toBe(true)
  const buoy = await skiff.bar()
  const icon = buoy.locator(`.buoy-tab[data-tab-id="${tab.id}"]`)
  await expect(icon).toHaveAttribute('aria-label', 'Agent one, omp working')
  await expect(icon.locator('.agent-dot')).toHaveAttribute('data-state', 'working')

  // The card's tab list shows it like any tab, marked as the agent's and as a window that is not on the desk.
  await skiff.card()
  const row = buoy.locator(`#list [data-tab-id="${tab.id}"]`)
  await expect(row.locator('.label')).toHaveText('Agent one')
  await expect(row.locator('.when')).toHaveText('omp working')
  await expect(row.locator('.agent-dot')).toHaveAttribute('data-state', 'working')
  await expect(row).toHaveClass(/hidden-win/)

  await row.locator('.row-main').click()
  await expect.poll(async () => (await skiff.state()).activeTabBySpace[hidden.activeSpaceId]).toBe(tab.id)
  const shown = await skiff.state()
  const rect = shown.tabs.find((t) => t.id === tab.id).desk
  expect(rect.hidden).toBeFalsy()
  // Its frame is thicker than a plain one: the page sits 10px in, with the agent's 44px rail on the left.
  await expect.poll(() => where(skiff, '/agent/one')).toMatchObject({ desk: true, front: true, bounds: { x: rect.x + 44, y: rect.y + 10, width: rect.width - 54, height: rect.height - 20 } })
  await expect(buoy.locator('#buoy')).not.toHaveClass(/open/)
  expect(await inPage(skiff, '/agent/one', 'window.__mark')).toBe(42)
  expect(requested(skiff, '/agent/one')).toBe(loads)
  expect(shown.tabs.map((t) => t.id).sort()).toEqual(hidden.tabs.map((t) => t.id).sort())
  // Its frame lies right under it and names it.
  const stack = () => skiff.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/index.html')).contentView.children.map((v) => v.webContents.getURL()))
  const order = await stack()
  const at = order.indexOf(skiff.origin + '/agent/one')
  expect(order[at - 1]).toContain(`/frame.html?tab=${tab.id}`)
  expect(order.slice(0, at).filter((url) => url.startsWith('http'))).toEqual([skiff.origin + '/user'])
  const frame = await shellPage(skiff, `/frame.html?tab=${tab.id}`)
  await expect(frame.locator('#ear-title')).toHaveText('Agent one')

  // Hidden again it is parked and keeps working; desk.show brings it back in front, still the same page.
  await skiff.rpc('desk.hide', { id: tab.id })
  await expect.poll(() => where(skiff, '/agent/one')).toMatchObject({ desk: false, visible: false })
  expect((await skiff.state()).tabs.find((t) => t.id === tab.id).desk.hidden).toBe(true)
  expect((await deskWindow(skiff)).pages.map((p) => p.path)).toEqual(['/user'])
  await keepsRunning(skiff, '/agent/one')
  await skiff.rpc('desk.show', { id: tab.id })
  await expect.poll(() => where(skiff, '/agent/one')).toMatchObject({ desk: true, front: true })
  expect(await inPage(skiff, '/agent/one', 'window.__mark')).toBe(42)
  expect(requested(skiff, '/agent/one')).toBe(loads)
  await skiff.rpc('desk.hide', { id: tab.id })
  await expect.poll(() => where(skiff, '/agent/one')).toMatchObject({ desk: false, visible: false })

  // The agent keeps driving it while parked: navigate, read, capture.
  await skiff.rpc('tabs.navigate', { id: tab.id, url: skiff.origin + '/agent/two' })
  await expect.poll(() => where(skiff, '/agent/two')).toMatchObject({ desk: false, visible: false })
  await keepsRunning(skiff, '/agent/two')
  expect(await skiff.rpc('tabs.read', { id: tab.id })).toMatchObject({ title: 'Agent two', url: skiff.origin + '/agent/two' })
  await expectCaptured(skiff, tab.id)
  // A link it opens in a new tab is another tab of the same agent, parked; the user's active tab and focus stay as they were.
  const quiet = await skiff.state()
  await inPage(skiff, '/agent/two', "document.querySelector('a[target]').click()", true)
  await expect.poll(async () => (await skiff.state()).tabs.filter((t) => t.agent).map((t) => [t.agent, new URL(t.url).pathname]).sort()).toEqual([['omp', '/agent/opened'], ['omp', '/agent/two']])
  await expect.poll(() => where(skiff, '/agent/opened')).toMatchObject({ desk: false, visible: false })
  const opened = await skiff.state()
  expect(opened.activeTabBySpace).toEqual(quiet.activeTabBySpace)
  expect(opened.tabs.find((t) => t.url.endsWith('/agent/opened'))).toMatchObject({ agent: 'omp' })

  // The pill follows agent tabs as they open and close, across agents.
  const claude = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent/three', agent: 'claude' })
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${claude.id}"]`)).toHaveAttribute('aria-label', /, claude working$/)
  await skiff.rpc('tabs.close', { id: claude.id })
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${claude.id}"]`)).toHaveCount(0)

  // Closing it while it shows archives it like any tab, as a plain one to restore; closing the last agent tab takes the hidden window with it.
  await skiff.rpc('tabs.activate', { id: tab.id })
  await expect.poll(() => where(skiff, '/agent/two')).toMatchObject({ desk: true })
  const archived = (await skiff.state()).archive.length
  expect(await skiff.rpc('tabs.close', { id: tab.id })).toEqual({ archived: tab.id })
  const closed = await skiff.state()
  const rest = closed.tabs.filter((t) => t.agent)
  expect([closed.archive.length, rest.length]).toEqual([archived + 1, 1])
  expect(closed.tabs.some((t) => t.id === tab.id)).toBe(false)
  expect(closed.archive[0]).not.toHaveProperty('agent')
  await skiff.rpc('tabs.close', { id: rest[0].id })
  expect((await skiff.state()).archive.length).toBe(archived + 2)
  await expect(buoy.locator('.buoy-tab .agent-dot')).toHaveCount(0)
  await expect.poll(async () => (await deskWindow(skiff)).pages.map((p) => p.path)).toEqual(['/user'])
  await expect.poll(() => agentWindows(skiff)).toBe(0)
  expect((await skiff.state()).tabs.map((t) => t.id)).toEqual([user])
  const restored = await skiff.rpc('archive.restore', { id: tab.id })
  expect(restored.agent).toBeUndefined()
})

test('closing a folder or favorite agent tab unloads it, releases the agent, and drops a folder one from the Buoy', async ({ skiff }) => {
  const buoy = await skiff.bar()
  const filed = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent/one', agent: 'bb' })
  await skiff.rpc('tabs.setFolder', { id: filed.id, folder: 'Saved' })
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${filed.id}"].agent-tab`)).toHaveCount(1)

  expect(await skiff.rpc('tabs.close', { id: filed.id })).toEqual({ unloaded: filed.id })
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${filed.id}"]`)).toHaveCount(0)
  await expect.poll(() => agentWindows(skiff)).toBe(0)
  const afterFiled = (await skiff.state()).tabs.find((t) => t.id === filed.id)
  expect(afterFiled).toMatchObject({ folder: 'Saved', favorite: false })
  expect(afterFiled.agent).toBeUndefined()

  const fav = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent/two' })
  await skiff.rpc('tabs.setFavorite', { id: fav.id, favorite: true })
  await skiff.rpc('tabs.handToAgent', { id: fav.id, agent: 'bb' })
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${fav.id}"].agent-tab`)).toHaveCount(1)

  expect(await skiff.rpc('tabs.close', { id: fav.id })).toEqual({ unloaded: fav.id })
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${fav.id}"]`)).toHaveCount(1)
  await expect(buoy.locator(`.buoy-tab[data-tab-id="${fav.id}"].agent-tab`)).toHaveCount(0)
  await expect.poll(() => agentWindows(skiff)).toBe(0)
  const afterFav = (await skiff.state()).tabs.find((t) => t.id === fav.id)
  expect(afterFav).toMatchObject({ favorite: true })
  expect(afterFav.agent).toBeUndefined()
})

test('an agent tab shares its space\'s session and never opens in the incognito space', async ({ skiff }) => {
  await skiff.rpc('tabs.create', { url: skiff.origin + '/agent/set-cookie' })
  await skiff.page('/agent/set-cookie')
  await expect.poll(() => inPage(skiff, '/agent/set-cookie', 'document.cookie')).toBe('agent-session=shared')

  const tab = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent/one', agent: 'omp' })
  await expect.poll(async () => (await skiff.rpc('tabs.read', { id: tab.id })).text).toContain('cookie: agent-session=shared')
  expect(skiff.cookied).toContain('/agent/one')

  const home = (await skiff.state()).activeSpaceId
  const incognito = await skiff.rpc('incognito.open')
  const refused = await skiff.shell.evaluate((p) => window.skiff.call('tabs.create', p).then(() => null, (e) => ({ code: e.code, message: e.message })), { url: skiff.origin + '/agent/two', agent: 'omp', spaceId: incognito.id })
  expect(refused).toEqual({ code: 'bad_params', message: 'Agent tabs cannot open in the incognito space' })
  // Without a space it goes to the first normal one, not the incognito space the user is in.
  const second = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent/three', agent: 'omp' })
  expect(second).toMatchObject({ spaceId: home, sessionPartition: 'persist:main' })
  const agents = (await skiff.state()).tabs.filter((t) => t.agent)
  expect(agents.map((t) => t.id).sort()).toEqual([tab.id, second.id].sort())
  expect(agents.every((t) => t.spaceId === home)).toBe(true)
})

// Playwright's debugger connection keeps a hidden page rendering by itself, so this runs a second Skiff with nothing attached and checks it over the command API only.
test('without a debugger attached, a hidden agent page keeps its timers and animation frames running and can be captured', async ({ skiff }) => {
  await withStandaloneSkiff(skiff, async (rpc) => {
    const tab = await rpc('tabs.create', { url: skiff.origin + '/agent/live', agent: 'omp' })
    const sample = async () => {
      const match = /ticks (\d+) frames (\d+)/.exec((await rpc('tabs.read', { id: tab.id })).text)
      return match ? [Number(match[1]), Number(match[2])] : [0, 0]
    }
    await expect.poll(async () => (await sample())[0], { timeout: 10_000 }).toBeGreaterThan(0)
    const runs = async (what) => {
      const [ticks, frames] = await sample()
      await new Promise((resolve) => setTimeout(resolve, 2500))
      const [ticks2, frames2] = await sample()
      expect(ticks2 - ticks, `${what}: interval ticks in 2.5s`).toBeGreaterThan(20)
      expect(frames2 - frames, `${what}: animation frames in 2.5s`).toBeGreaterThan(0)
      const shot = await rpc('ui.capture', { target: 'page', id: tab.id })
      const seen = await pixels(skiff, shot.png)
      expect([seen.width, seen.height]).toEqual([1280, 800])
      expect(seen.green / (seen.green + seen.other), what).toBeGreaterThan(0.8)
    }
    await runs('hidden')
    // Shown on the desk like any tab, then parked again by hiding it.
    await rpc('tabs.activate', { id: tab.id })
    expect((await rpc('state.get')).activeTabBySpace[(await rpc('state.get')).activeSpaceId]).toBe(tab.id)
    const user = await rpc('tabs.create', { url: skiff.origin + '/user' })
    await rpc('desk.hide', { id: tab.id })
    await runs('after being shown')
    const state = await rpc('state.get')
    expect(state.tabs.map((t) => t.id).sort()).toEqual([tab.id, user.id].sort())
    expect(state.tabs.find((t) => t.id === tab.id)).toMatchObject({ agent: 'omp' })
  })
})
