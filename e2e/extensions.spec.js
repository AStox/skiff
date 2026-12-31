'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { test, expect } = require('./fixtures')

test.use({ fixtureOptions: { extensions: true } })

const fixture = path.join(__dirname, 'extension')
const expected = { name: 'Skiff test extension', version: '1.0', popup: 'popup.html', options: 'options.html', builtin: false, state: 'ready', error: '' }

const list = (skiff) => skiff.rpc('extensions.list')
const callCode = (skiff, method, params) => skiff.shell.evaluate(({ method, params }) => window.skiff.call(method, params).then(() => 'ok', (error) => error.code), { method, params })
const dataset = (page) => page.evaluate(() => ({ ...document.documentElement.dataset }))
const activeTab = async (skiff) => { const state = await skiff.state(); return state.tabs.find((tab) => tab.id === state.activeTabBySpace[state.activeSpaceId]) }
const contentsId = (skiff, url) => skiff.app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find((wc) => wc.getURL() === url)?.id, url)
// Playwright lists every webContents, extension pages included; the popup carries a tabId query.
const pageMatching = async (skiff, pattern) => {
  await expect.poll(() => skiff.app.context().pages().some((page) => pattern.test(page.url()))).toBe(true)
  return skiff.app.context().pages().find((page) => pattern.test(page.url()))
}
// Tab events only reach listeners once the background page is up; adding resolves before that.
// The popup's view is a child of the Buoy's window, over the panel's body.
const popupView = (skiff) => skiff.app.evaluate(({ BrowserWindow }) => {
  const host = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/buoy.html'))
  return host.contentView.children.find((view) => /\/popup\.html/.test(view.webContents?.getURL() || ''))?.getBounds() ?? null
})
const bodyBox = async (card) => card.locator('#ext-body').boundingBox()
const stable = async (card) => {
  let last = ''
  await expect.poll(async () => { const now = JSON.stringify(await bodyBox(card)); const same = now === last; last = now; return same }).toBe(true)
  return bodyBox(card)
}
const sameBox = (a, b) => Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1
const viewOnBody = (skiff, card) => expect.poll(async () => {
  const view = await popupView(skiff)
  const body = await bodyBox(card)
  return Boolean(view && body && sameBox(view, body))
}).toBe(true)
const panelIs = (card, shown) => expect(card.locator('#buoy.open.ext:not(.morphing)')).toHaveCount(shown ? 1 : 0)
// Real X input, as the desk sees a person's: positions are screen pixels.
const pointer = (point) => execFileSync('python3', [path.join(__dirname, 'native-pointer.py'), JSON.stringify(point)], { timeout: 10000 })
const origin = (skiff, url) => skiff.app.evaluate(({ BrowserWindow }, url) => {
  const host = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(url))
  return { ...host.getContentBounds(), xid: host.getNativeWindowHandle().readUInt32LE(0) }
}, url)
const popupContents = (skiff) => skiff.app.evaluate(({ webContents }) => webContents.getAllWebContents().find((wc) => /\/popup\.html/.test(wc.getURL())) ? true : false)
const sendKey = (skiff, keyCode) => skiff.app.evaluate(({ webContents }, keyCode) => {
  const wc = webContents.getAllWebContents().find((w) => /\/popup\.html/.test(w.getURL()))
  wc.sendInputEvent({ type: 'keyDown', keyCode })
  wc.sendInputEvent({ type: 'keyUp', keyCode })
}, keyCode)
const backgroundReady = (skiff) => expect.poll(() => skiff.app.evaluate(({ webContents }) => webContents.getAllWebContents().some((wc) => wc.getURL().endsWith('/bg.html') && !wc.isLoading()))).toBe(true)

async function openFixture(skiff, query) {
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/ext/page?${query}` })
  const page = await skiff.page(`/ext/page?${query}`)
  await expect.poll(() => page.evaluate(() => document.readyState)).toBe('complete')
  return page
}

test('an unpacked extension blocks, redirects, injects, reports tabs, shows its popup and options, survives a restart and leaves cleanly', async ({ skiff }) => {
  const folder = path.join(skiff.data, 'extensions')
  let id

  await test.step('add', async () => {
    expect(await list(skiff)).toEqual([])
    const entry = await skiff.rpc('extensions.add', { path: fixture })
    expect(entry).toMatchObject(expected)
    expect(path.dirname(entry.path)).toBe(folder)
    expect(fs.existsSync(path.join(entry.path, 'manifest.json'))).toBe(true)
    expect(await list(skiff)).toEqual([entry])
    id = entry.id
    await backgroundReady(skiff)
  })

  let pageUrl
  await test.step('a page under the extension', async () => {
    const page = await openFixture(skiff, 'first')
    pageUrl = page.url()
    await expect.poll(() => dataset(page)).toMatchObject({ cs: 'ran', ok: 'ran', blocked: 'error', redirect: 'stub', frameId: '0' })
    const data = await dataset(page)
    expect(data.unexpected).toBeUndefined()
    expect(data.tabId).toBe(String(await contentsId(skiff, pageUrl)))
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.getElementById('hide-me')).display)).toBe('none')
    const inFrame = (candidate) => candidate.url().endsWith('/ext/frame')
    await expect.poll(() => page.frames().some(inFrame)).toBe(true)
    const frame = page.frames().find(inFrame)
    await expect.poll(() => frame.evaluate(() => ({ ...document.documentElement.dataset }))).toMatchObject({ cs: 'ran', frameId: expect.stringMatching(/^[1-9]\d*$/) })
  })

  await test.step('popup', async () => {
    expect(await skiff.rpc('extensions.closePopup')).toBeNull()
    expect(await skiff.rpc('extensions.popup', { id, bounds: { x: 300, y: 100, width: 400, height: 500 } })).toMatchObject(expected)
    const popup = await pageMatching(skiff, /\/popup\.html(\?|$)/)
    await expect(popup.locator('#events')).toContainText('"what":"committed"')
    await expect(popup.locator('#events')).toContainText(pageUrl)
    await expect(popup.locator('#events')).toContainText('"what":"activated"')
    await expect(popup.locator('#active')).toContainText('/ext/page')
    await expect.poll(async () => (await popupView(skiff))?.width).toBeLessThanOrEqual(400)
    const bounds = await popupView(skiff)
    expect(bounds.x).toBe(300)
    expect(bounds.y).toBe(100)
    expect(bounds.width).toBeGreaterThanOrEqual(150)
    expect(bounds.height).toBeLessThanOrEqual(500)
    await popup.locator('#open-options').click()
    await expect.poll(async () => (await activeTab(skiff))?.url).toBe(`chrome-extension://${id}/options.html`)
    await expect((await pageMatching(skiff, /\/options\.html$/)).locator('#options-title')).toBeVisible()
  })

  await test.step('strict-blocking a navigation keeps the extension interstitial instead of Skiff error-page.html', async () => {
    await skiff.rpc('tabs.create', { url: skiff.origin + '/ext/strict-blocked' })
    const blocked = `chrome-extension://${id}/options.html?blocked=1`
    await expect.poll(async () => (await activeTab(skiff))?.url).toBe(blocked)
    const interstitial = await pageMatching(skiff, /\/options\.html\?blocked=1$/)
    await expect(interstitial.locator('#options-title')).toBeVisible()
    // Give any delayed ERR_BLOCKED_BY_CLIENT handler a chance to clobber the page; it must stay on the interstitial.
    await interstitial.waitForTimeout(400)
    expect(interstitial.url()).toBe(blocked)
  })

  await test.step('options from the command', async () => {
    await skiff.rpc('tabs.create', { url: skiff.origin + '/second' })
    await expect.poll(async () => (await activeTab(skiff))?.url).toBe(skiff.origin + '/second')
    await skiff.rpc('extensions.open', { id })
    await expect.poll(async () => (await activeTab(skiff))?.url).toBe(`chrome-extension://${id}/options.html`)
    await expect((await pageMatching(skiff, /\/options\.html$/)).locator('#options-title')).toBeVisible()
  })

  await test.step('restart', async () => {
    await skiff.restart()
    expect(await list(skiff)).toEqual([expect.objectContaining(expected)])
    await backgroundReady(skiff)
    const page = await openFixture(skiff, 'again')
    await expect.poll(() => dataset(page)).toMatchObject({ cs: 'ran', blocked: 'error', redirect: 'stub' })
    expect((await dataset(page)).unexpected).toBeUndefined()
  })

  await test.step('remove', async () => {
    expect(await skiff.rpc('extensions.remove', { id })).toBeNull()
    expect(await list(skiff)).toEqual([])
    expect(fs.existsSync(folder) ? fs.readdirSync(folder) : []).toEqual([])
    const page = await openFixture(skiff, 'removed')
    await expect.poll(() => dataset(page)).toMatchObject({ ok: 'ran', blocked: 'loaded', unexpected: 'served' })
    expect((await dataset(page)).cs).toBeUndefined()
  })
})

test('the open card has one button per extension with a popup, drawing its icon and opening its popup, and drops it when the extension is removed', async ({ skiff }) => {
  await openFixture(skiff, 'card')
  const card = await skiff.card()
  const buttons = card.locator('.palette-nav [data-extension-id]')
  await expect(buttons).toHaveCount(0)

  const entry = await skiff.rpc('extensions.add', { path: fixture })
  expect(entry.icon).toMatch(/^data:image\/png;base64,/)
  const button = card.locator('.palette-nav').getByRole('button', { name: expected.name })
  await expect(button).toHaveCount(1)
  await expect(button).toHaveAttribute('title', expected.name)
  await expect.poll(() => button.locator('img').evaluate((img) => img.naturalWidth)).toBeGreaterThan(0)
  const reload = await card.locator('#reload').boundingBox()
  const mine = await button.boundingBox()
  expect(mine.x).toBeGreaterThan(reload.x + reload.width)
  expect(Math.abs(mine.y + mine.height / 2 - reload.y - reload.height / 2)).toBeLessThan(1)

  await button.click()
  await panelIs(card, true)
  await expect(card.locator('#ext-name')).toHaveText(expected.name)

  await skiff.rpc('extensions.remove', { id: entry.id })
  await expect(buttons).toHaveCount(0)
  await panelIs(card, false)
  await expect(card.locator('#buoy')).not.toHaveClass(/open/)
})

test.describe('the panel', () => {
  let entry
  let page
  test.beforeEach(async ({ skiff }) => {
    entry = await skiff.rpc('extensions.add', { path: fixture })
    await backgroundReady(skiff)
    page = await openFixture(skiff, 'panel')
  })
  const openPanel = async (skiff) => {
    const card = await skiff.card()
    await card.getByRole('button', { name: expected.name }).click()
    await panelIs(card, true)
    await pageMatching(skiff, /\/popup\.html(\?|$)/)
    await viewOnBody(skiff, card)
    return card
  }

  test('the card turns into the extension\'s panel, with the popup over its body and nothing beside it, and back into the command bar or the pill', async ({ skiff }) => {
    const card = await openPanel(skiff)
    await expect(card.locator('#ext-name')).toHaveText(expected.name)
    await expect.poll(() => card.locator('#ext-icon img').evaluate((img) => img.naturalWidth)).toBeGreaterThan(0)
    const body = await bodyBox(card)
    expect(body.width).toBe(320)
    expect(body.height).toBeGreaterThanOrEqual(240)
    expect(await skiff.onDesk((win) => win.contentView.children.some((view) => /\/popup\.html/.test(view.webContents?.getURL() || '')))).toBe(false)
    await expect(card.locator('#palette-input')).toBeHidden()

    await card.locator('#ext-back').click()
    await expect(card.locator('#palette-input')).toBeVisible()
    await panelIs(card, false)
    await expect.poll(() => popupView(skiff)).toBeNull()
    await expect.poll(() => popupContents(skiff)).toBe(false)

    await card.getByRole('button', { name: expected.name }).click()
    await panelIs(card, true)
    await skiff.shortcut('CmdOrCtrl+T')
    await expect(card.locator('#palette-input')).toBeVisible()
    await expect(card.locator('#palette-input')).toBeFocused()
    await expect.poll(() => popupView(skiff)).toBeNull()

    await card.getByRole('button', { name: expected.name }).click()
    await panelIs(card, true)
    await card.locator('#ext-close').click()
    await expect(card.locator('#buoy')).not.toHaveClass(/open/)
    await expect.poll(() => popupView(skiff)).toBeNull()
    await expect.poll(() => popupContents(skiff)).toBe(false)
  })

  test('Cmd+Shift+U opens the same panel, another extension replaces it, and its own close ends it', async ({ skiff }) => {
    const card = await skiff.card()
    await skiff.shortcut('CmdOrCtrl+Shift+U')
    await panelIs(card, true)
    await expect(card.locator('#ext-name')).toHaveText(expected.name)
    await viewOnBody(skiff, card)

    const other = await skiff.rpc('extensions.add', { path: path.join(__dirname, 'extension-mv3') })
    await skiff.rpc('extensions.popup', { id: other.id, bounds: { x: 300, y: 100, width: 400, height: 500 } })
    await expect(card.locator('#ext-name')).toHaveText(other.name)
    await panelIs(card, true)
    await expect.poll(() => skiff.app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((wc) => /\/popup\.html/.test(wc.getURL())).map((wc) => new URL(wc.getURL()).host))).toEqual([other.id])

    await skiff.rpc('extensions.popup', { id: entry.id, bounds: { x: 300, y: 100, width: 400, height: 500 } })
    const popup = await pageMatching(skiff, new RegExp(`${entry.id}/popup\\.html`))
    await expect(popup.locator('#events')).toBeVisible()
    popup.evaluate(() => window.close()).catch(() => {})
    await expect(card.locator('#buoy')).not.toHaveClass(/open/)
    await expect.poll(() => popupView(skiff)).toBeNull()
  })

  test('typing the start of a word of its name suggests it, and Enter opens its panel', async ({ skiff }) => {
    const card = await skiff.card()
    await expect(card.locator('#palette-input')).toBeFocused()
    await card.keyboard.type('xten')
    await expect(card.locator('#palette-results [role="option"] .label').filter({ hasText: expected.name })).toHaveCount(0)
    await card.locator('#palette-input').fill('')
    await card.keyboard.type('test ext')
    const row = card.locator('#palette-results [role="option"]').first()
    await expect(row.locator('.label')).toHaveText(expected.name)
    await expect(row.locator('.when')).toHaveText('Open panel')
    await expect.poll(() => row.locator('img.extension-icon').evaluate((img) => img.naturalWidth)).toBeGreaterThan(0)
    await card.keyboard.press('Enter')
    await panelIs(card, true)
    await expect(card.locator('#ext-name')).toHaveText(expected.name)
    await viewOnBody(skiff, card)
  })

  test('it stays open through a real click on a page and on the popup, takes keys, and closes on Escape', async ({ skiff }) => {
    await page.evaluate(() => addEventListener('mousedown', () => { document.documentElement.dataset.clicked = 'yes' }))
    const card = await openPanel(skiff)
    const popup = await pageMatching(skiff, /\/popup\.html(\?|$)/)
    await expect(popup.locator('#events')).toBeVisible()

    const desk = await skiff.onDesk((win, origin) => ({ content: win.getContentBounds(), view: win.contentView.children.find((v) => v.webContents?.getURL().startsWith(origin))?.getBounds() }), skiff.origin)
    pointer({ x: desk.content.x + desk.view.x + 30, y: desk.content.y + desk.view.y + 30, click: true })
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.clicked)).toBe('yes')
    await page.waitForTimeout(500)
    await panelIs(card, true)
    expect(await popupView(skiff)).not.toBeNull()

    const host = await origin(skiff, '/buoy.html')
    const view = await popupView(skiff)
    await popup.evaluate(() => { document.getElementById('open-options').addEventListener('click', () => { document.documentElement.dataset.pressed = 'yes' }) })
    const button = await popup.locator('#open-options').boundingBox()
    pointer({ x: host.x + view.x + button.x + 20, y: host.y + view.y + button.y + 5, click: true, raise: host.xid })
    await expect.poll(() => popup.evaluate(() => document.documentElement.dataset.pressed)).toBe('yes')
    await panelIs(card, true)

    // A wallet copies an address the way Rabby does, with the async clipboard API from a click.
    await skiff.app.evaluate(({ clipboard }) => clipboard.writeText('before'))
    await popup.evaluate(() => { document.getElementById('open-options').addEventListener('click', () => navigator.clipboard.writeText('0xC0FFEE').then(() => { document.documentElement.dataset.copied = 'yes' }, (e) => { document.documentElement.dataset.copied = e.message })) })
    pointer({ x: host.x + view.x + button.x + 20, y: host.y + view.y + button.y + 5, click: true, raise: host.xid })
    await expect.poll(() => popup.evaluate(() => document.documentElement.dataset.copied)).toBe('yes')
    expect(await skiff.app.evaluate(({ clipboard }) => clipboard.readText())).toBe('0xC0FFEE')
    await panelIs(card, true)

    await sendKey(skiff, 'A')
    await expect(popup.locator('#keys')).toContainText('a')
    await panelIs(card, true)

    await sendKey(skiff, 'Escape')
    await expect(card.locator('#buoy')).not.toHaveClass(/open/)
    await expect.poll(() => popupView(skiff)).toBeNull()
    await expect.poll(() => popupContents(skiff)).toBe(false)
  })

  test('the header drags it anywhere on the desk with the popup following, and the next open lands where it was left', async ({ skiff }) => {
    const card = await openPanel(skiff)
    const before = await bodyBox(card)
    const host = await origin(skiff, '/buoy.html')
    const head = await card.locator('#ext-head').boundingBox()
    const from = { x: host.x + head.x + 60, y: host.y + head.y + head.height / 2 }
    pointer({ x: from.x, y: from.y, drag: { x: from.x - 180, y: from.y + 90 }, raise: host.xid })
    await expect.poll(async () => Math.round((await bodyBox(card)).x - before.x)).toBe(-180)
    expect(Math.round((await bodyBox(card)).y - before.y)).toBe(90)
    await viewOnBody(skiff, card)
    await panelIs(card, true)

    pointer({ x: from.x - 180, y: from.y + 90, drag: { x: host.x + host.width + 500, y: host.y + host.height + 500 }, raise: host.xid })
    const size = await card.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    await expect.poll(async () => { const box = await bodyBox(card); return box.x + box.width + 14 >= size.width && box.y + box.height + 14 >= size.height }).toBe(true)
    const corner = await stable(card)
    expect(corner.x + corner.width).toBeLessThanOrEqual(size.width)
    expect(corner.y + corner.height).toBeLessThanOrEqual(size.height)
    await viewOnBody(skiff, card)

    await card.locator('#ext-close').click()
    await expect.poll(() => popupView(skiff)).toBeNull()
    await skiff.shortcut('CmdOrCtrl+Shift+U')
    await expect(card.locator('#ext-name')).toHaveText(expected.name)
    await panelIs(card, true)
    await expect.poll(async () => { const box = await bodyBox(card); return box.width === corner.width && box.height === corner.height && Math.abs(box.x - corner.x) <= 1 && Math.abs(box.y - corner.y) <= 1 }).toBe(true)
    await viewOnBody(skiff, card)
  })

  test('with the Buoy as a column the card still becomes the panel and closes back into the column', async ({ skiff }) => {
    await skiff.rpc('settings.set', { buoyOrientation: 'vertical' })
    const card = await openPanel(skiff)
    await card.locator('#ext-close').click()
    await expect(card.locator('#buoy')).not.toHaveClass(/open/)
    await expect(card.locator('#buoy')).toHaveClass(/vertical/)
    await expect.poll(async () => (await card.locator('#buoy').boundingBox()).width).toBe(30)
    expect((await card.locator('#buoy').boundingBox()).height).toBeGreaterThan(30)
    await expect.poll(() => popupView(skiff)).toBeNull()
  })

  test('the frame follows the popup\'s size, also when its content changes after it loaded', async ({ skiff }) => {
    const card = await openPanel(skiff)
    const popup = await pageMatching(skiff, /\/popup\.html(\?|$)/)
    await popup.evaluate(() => { document.getElementById('events').hidden = true })
    await expect.poll(async () => (await bodyBox(card)).height).toBe(240)
    await popup.evaluate(() => { document.body.style.height = '420px' })
    await expect.poll(async () => (await bodyBox(card)).height).toBe(420)
    await viewOnBody(skiff, card)
    await popup.evaluate(() => { document.body.style.height = '120px' })
    await expect.poll(async () => (await bodyBox(card)).height).toBe(120)
    await viewOnBody(skiff, card)
    await popup.evaluate(() => { document.body.style.height = '2000px' })
    await expect.poll(async () => (await bodyBox(card)).height).toBe(600)
    await viewOnBody(skiff, card)
  })

  test('another app taking the keyboard closes it, as it closes the card', async ({ skiff }) => {
    await skiff.rpc('ui.raise')
    const card = await openPanel(skiff)
    await skiff.onDesk((win) => win.focus())
    await new Promise((resolve) => setTimeout(resolve, 400))
    await panelIs(card, true)
    await skiff.app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) w.blur() })
    await expect(card.locator('#buoy')).not.toHaveClass(/open/)
    await expect.poll(() => popupView(skiff)).toBeNull()
  })
})

// uBlock Origin inserts a host's cosmetic filters once per document with identical CSS each time; a second page of the same tab got none (Reddit's ads came back on every navigation after the first).
test('CSS an extension inserts is inserted again when the tab loads another page that gets the same CSS', async ({ skiff }) => {
  await skiff.rpc('extensions.add', { path: fixture })
  await backgroundReady(skiff)
  const hidden = (page) => page.evaluate(() => getComputedStyle(document.getElementById('hide-me')).display)
  const first = await openFixture(skiff, 'one')
  await expect.poll(() => hidden(first)).toBe('none')
  await skiff.rpc('tabs.navigate', { id: (await activeTab(skiff)).id, url: `${skiff.origin}/ext/page?two` })
  const second = await skiff.page('/ext/page?two')
  await expect.poll(() => second.evaluate(() => document.readyState)).toBe('complete')
  await expect.poll(() => hidden(second)).toBe('none')
})

// uBlock Origin registers a host's scriptlets on onBeforeNavigate: without the redirect target and the iframe, YouTube opened as youtube.com loads unfiltered.
test('an extension hears onBeforeNavigate for a redirect target and an iframe', async ({ skiff }) => {
  const entry = await skiff.rpc('extensions.add', { path: fixture })
  await backgroundReady(skiff)
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/ext/hop` })
  const page = await skiff.page('/ext/page?hopped')
  await expect.poll(() => page.frames().some((frame) => frame.url().endsWith('/ext/frame'))).toBe(true)
  expect(await skiff.rpc('extensions.popup', { id: entry.id, bounds: { x: 300, y: 20, width: 400, height: 500 } })).toMatchObject({ name: 'Skiff test extension' })
  const popup = await pageMatching(skiff, /\/popup\.html(\?|$)/)
  await expect(popup.locator('#events')).toContainText('"what":"before","frameId":0,"parentFrameId":-1,"url":"' + skiff.origin + '/ext/hop"')
  await expect(popup.locator('#events')).toContainText('"what":"before","frameId":0,"parentFrameId":-1,"url":"' + skiff.origin + '/ext/page?hopped"')
  const events = JSON.parse(await popup.locator('#events').textContent())
  expect(events.find((e) => e.what === 'before' && e.url === `${skiff.origin}/ext/frame`)).toMatchObject({ parentFrameId: 0, frameId: expect.any(Number) })
  expect(events.find((e) => e.what === 'before' && e.url === `${skiff.origin}/ext/frame`).frameId).toBeGreaterThan(0)
})

// Rabby's shape: a Manifest V3 worker that registers a main world script, a page that asks it, and an approval window it opens and removes.
test.describe('Manifest V3', () => {
  const mv3 = path.join(__dirname, 'extension-mv3')
  const approvals = (skiff) => skiff.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => /\/approve\.html/.test(w.webContents.getURL())).map((w) => ({ ...w.getBounds(), focused: w.isFocused(), child: Boolean(w.getParentWindow()) })))
  const closeApproval = (skiff) => skiff.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => /\/approve\.html/.test(w.webContents.getURL())).close())
  const workerRunning = (skiff) => skiff.app.evaluate(({ session }) => Object.values(session.fromPartition('persist:main').serviceWorkers.getAllRunning()).some((w) => w.scriptUrl.endsWith('/sw.js')))
  const workerStatuses = (skiff) => skiff.app.evaluate(() => global.__workerStatuses)

  test('its worker, main world script, popup and approval window work, and the worker keeps working after Chromium stops it', async ({ skiff }) => {
    await skiff.app.evaluate(({ session }) => {
      global.__workerStatuses = []
      session.fromPartition('persist:main').serviceWorkers.on('running-status-changed', (details) => global.__workerStatuses.push(details.runningStatus))
    })
    const entry = await skiff.rpc('extensions.add', { path: mv3 })
    expect(entry).toMatchObject({ name: 'Skiff MV3 test extension', popup: 'popup.html', state: 'ready', error: '' })
    await expect.poll(() => workerRunning(skiff)).toBe(true)

    await skiff.rpc('tabs.create', { url: `${skiff.origin}/ext/mv3` })
    const page = await skiff.page('/ext/mv3')
    await test.step('the script the worker registered runs before the page\'s own', async () => {
      await expect.poll(() => dataset(page)).toMatchObject({ atStart: 'loading' })
    })

    const ask = (method) => page.evaluate((method) => window.skiffMv3.request(method), method)
    const approvalFor = async (method) => {
      const window = await pageMatching(skiff, new RegExp(`/approve\\.html\\?method=${method}$`))
      await expect(window.locator('#method')).toHaveText(method)
      return window
    }

    await test.step('an approval window opens at the top right of Skiff, takes focus and closes when the worker removes it', async () => {
      const answer = ask('connect')
      const window = await approvalFor('connect')
      const main = await skiff.onDesk((win) => win.getBounds())
      expect(await approvals(skiff)).toEqual([{ x: main.x + main.width - 360, y: main.y, width: 360, height: 420, focused: true, child: true }])
      await window.locator('#approve').click()
      expect(await answer).toEqual({ result: 'approved:connect' })
      await expect.poll(() => approvals(skiff)).toEqual([])
    })

    await test.step('the action popup shows what the worker heard of tabs', async () => {
      await skiff.rpc('extensions.popup', { id: entry.id, bounds: { x: 300, y: 20, width: 400, height: 500 } })
      await expect((await pageMatching(skiff, /\/popup\.html(\?|$)/)).locator('#events')).toContainText(`${skiff.origin}/ext/mv3`)
      await skiff.rpc('extensions.closePopup')
    })

    await test.step('focus going to the approval window leaves the request pending; going back to Skiff rejects it', async () => {
      const answer = ask('focus')
      await approvalFor('focus')
      expect(await Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve('pending'), 1500))])).toBe('pending')
      await skiff.onDesk((win) => win.focus())
      expect(await answer).toEqual({ error: 'rejected' })
      await expect.poll(() => approvals(skiff)).toEqual([])
    })

    await test.step('focus leaving Skiff for another app rejects it', async () => {
      const answer = ask('away')
      await approvalFor('away')
      expect(await Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve('pending'), 1500))])).toBe('pending')
      await skiff.app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) w.blur() })
      expect(await answer).toEqual({ error: 'rejected' })
      await expect.poll(() => approvals(skiff)).toEqual([])
    })

    await test.step('closing the window by hand rejects the request', async () => {
      const answer = ask('sign')
      await approvalFor('sign')
      await closeApproval(skiff)
      expect(await answer).toEqual({ error: 'rejected' })
      expect(await approvals(skiff)).toEqual([])
    })

    await test.step('a stopped worker starts again when the page asks, and the window still opens', async () => {
      const cdp = await skiff.app.context().newCDPSession(page)
      await cdp.send('ServiceWorker.enable')
      await cdp.send('ServiceWorker.stopAllWorkers')
      await expect.poll(() => workerStatuses(skiff)).toContain('stopped')
      const answer = ask('again')
      await (await approvalFor('again')).locator('#approve').click()
      expect(await answer).toEqual({ result: 'approved:again' })
      expect((await workerStatuses(skiff)).lastIndexOf('running')).toBeGreaterThan((await workerStatuses(skiff)).indexOf('stopped'))
    })

    await test.step('a popup window only ever shows the extension\'s own pages', async () => {
      await skiff.rpc('extensions.popup', { id: entry.id, bounds: { x: 300, y: 20, width: 400, height: 500 } })
      const popup = await pageMatching(skiff, /\/popup\.html(\?|$)/)
      const windows = () => skiff.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
      const before = await windows()
      expect(await popup.evaluate(() => chrome.windows.create({ type: 'popup', url: 'http://127.0.0.1:1/' }).then(() => 'opened', () => 'refused'))).toBe('refused')
      expect(await windows()).toBe(before)
      await skiff.rpc('extensions.closePopup')
    })

    await test.step('action.setPopup updates the popup dynamically, tabs.getCurrent answers extension tabs, and scuttled globals do not break popup sizing', async () => {
      await skiff.rpc('extensions.open', { id: entry.id, page: 'popup.html' })
      const tab = await pageMatching(skiff, new RegExp(`^chrome-extension://${entry.id}/popup\\.html$`))
      const tabUrl = `chrome-extension://${entry.id}/popup.html`
      const current = await tab.evaluate(() => chrome.tabs.getCurrent())
      expect(current).toMatchObject({ url: tabUrl, active: true })
      expect(await tab.evaluate(() => chrome.tabs.TAB_ID_NONE)).toBe(-1)

      await tab.evaluate(() => chrome.action.setPopup({ popup: 'approve.html?method=dyn' }))
      await expect.poll(async () => (await list(skiff)).find((e) => e.id === entry.id)?.popup).toBe('approve.html?method=dyn')
      expect(await tab.evaluate(() => chrome.action.getPopup({}))).toBe(`chrome-extension://${entry.id}/approve.html?method=dyn`)
      expect(await tab.evaluate(() => chrome.action.setPopup({ popup: 'https://example.test/evil.html' }).then(() => 'ok', () => 'refused'))).toBe('refused')
      expect(await tab.evaluate(() => typeof chrome.action.openPopup)).toBe('undefined')

      await tab.evaluate(() => chrome.action.setPopup({ popup: 'popup.html' }))
      await expect.poll(async () => (await list(skiff)).find((e) => e.id === entry.id)?.popup).toBe('popup.html')
      await skiff.rpc('extensions.popup', { id: entry.id, bounds: { x: 300, y: 20, width: 400, height: 500 } })
      const popup = await pageMatching(skiff, /\/popup\.html\?tabId=/)
      expect(await popup.evaluate(() => chrome.tabs.getCurrent())).toBeUndefined()
      await popup.evaluate(() => {
        Object.defineProperty(globalThis, 'requestAnimationFrame', { get() { throw new Error('scuttled') }, configurable: true })
        document.body.style.height = '180px'
      })
      await expect.poll(async () => (await popupView(skiff))?.height).toBe(180)
      await skiff.rpc('extensions.closePopup')

      await skiff.rpc('tabs.create', { url: `${skiff.origin}/ext/mv3?other` })
      await expect.poll(async () => (await activeTab(skiff))?.url).toBe(`${skiff.origin}/ext/mv3?other`)
      await tab.evaluate((id) => chrome.tabs.update(id, { highlighted: true }), current.id)
      await expect.poll(async () => (await activeTab(skiff))?.url).toBe(tabUrl)

      expect(await tab.evaluate(() => chrome.identity.getRedirectURL())).toBe(`https://${entry.id}.chromiumapp.org/`)
      expect(await tab.evaluate(() => chrome.identity.getRedirectURL('cb'))).toBe(`https://${entry.id}.chromiumapp.org/cb`)
      const redirect = `https://${entry.id}.chromiumapp.org/cb?code=ok`
      expect(await tab.evaluate((url) => chrome.identity.launchWebAuthFlow({ interactive: true, url }), `${skiff.origin}/ext/auth?to=${encodeURIComponent(redirect)}`)).toBe(redirect)
      const cancelled = tab.evaluate((url) => chrome.identity.launchWebAuthFlow({ interactive: true, url }).then(() => 'ok', () => 'cancelled'), `${skiff.origin}/ext/mv3?auth`)
      const authWin = await pageMatching(skiff, /\/ext\/mv3\?auth$/)
      await authWin.close()
      expect(await cancelled).toBe('cancelled')

      const normalWins = await tab.evaluate(() => chrome.windows.getAll({ windowTypes: ['normal'], populate: true }))
      expect(normalWins).toHaveLength(1)
      expect(normalWins[0].tabs.some((t) => t.url === tabUrl)).toBe(true)
      expect(await tab.evaluate(() => chrome.windows.getAll({ windowTypes: ['popup'], populate: true }))).toEqual([])
      const pendingPop = ask('popcheck')
      await approvalFor('popcheck')
      const popupWins = await tab.evaluate(() => chrome.windows.getAll({ windowTypes: ['popup'], populate: true }))
      expect(popupWins).toHaveLength(1)
      expect(popupWins[0].tabs[0].url).toContain('/approve.html?method=popcheck')
      await closeApproval(skiff)
      expect(await pendingPop).toEqual({ error: 'rejected' })
    })
  })

  test('a website\'s own service worker still registers, controls its page and answers a fetch, with no extension API', async ({ skiff }) => {
    await skiff.rpc('extensions.add', { path: mv3 })
    await skiff.rpc('tabs.create', { url: `${skiff.origin}/ext/web-sw` })
    const page = await skiff.page('/ext/web-sw')
    await expect.poll(() => dataset(page)).toMatchObject({ sw: 'from worker, chrome is undefined' })
  })

  test('a window opened without a popup type is still a tab for an extension that asks for one', async ({ skiff }) => {
    const entry = await skiff.rpc('extensions.add', { path: fixture })
    await backgroundReady(skiff)
    await openFixture(skiff, 'window')
    await skiff.rpc('extensions.popup', { id: entry.id, bounds: { x: 300, y: 20, width: 400, height: 500 } })
    const popup = await pageMatching(skiff, /\/popup\.html(\?|$)/)
    const windows = () => skiff.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    const before = await windows()
    await popup.evaluate(() => chrome.runtime.sendMessage({ what: 'openWindow' }))
    await expect.poll(async () => (await activeTab(skiff))?.url).toBe(`chrome-extension://${entry.id}/options.html`)
    expect(await windows()).toBe(before)
  })
})

test('extension commands reject bad input with the usual codes', async ({ skiff }) => {
  expect(await callCode(skiff, 'extensions.add', { path: path.join(skiff.root, 'missing') })).toBe('not_found')
  expect(await callCode(skiff, 'extensions.add', { path: skiff.home })).toBe('bad_params')
  expect(await callCode(skiff, 'extensions.open', { id: 'nope' })).toBe('not_found')
  expect(await callCode(skiff, 'extensions.remove', { id: 'nope' })).toBe('not_found')
  expect(await list(skiff)).toEqual([])
})

test.describe('built in', () => {
  test.use({ fixtureOptions: { extensions: true, builtin: true } })

  const BUILTIN = 'Skiff test extension'
  const entryOf = async (skiff) => (await list(skiff)).find((entry) => entry.name === BUILTIN)
  const isPopup = (page) => /\/popup\.html(\?|$)/.test(page.url())
  // The popup is reloaded for every read: its install count comes from the background page's storage.
  async function installsOf(skiff, id) {
    await skiff.rpc('extensions.closePopup')
    await expect.poll(() => skiff.app.context().pages().some(isPopup)).toBe(false)
    await skiff.rpc('extensions.popup', { id, bounds: { x: 300, y: 20, width: 400, height: 500 } })
    return (await pageMatching(skiff, /\/popup\.html(\?|$)/)).locator('#installs')
  }
  async function blockedPage(skiff, query) {
    await backgroundReady(skiff)
    const page = await openFixture(skiff, query)
    await expect.poll(() => dataset(page)).toMatchObject({ cs: 'ran', blocked: 'error' })
    expect((await dataset(page)).unexpected).toBeUndefined()
  }

  test('the built-in extension is installed at first launch, updated in place with its storage, and present at the next start without a check', async ({ skiff }) => {
    let id

    await test.step('installed at launch', async () => {
      await expect.poll(() => entryOf(skiff)).toMatchObject({ builtin: true, state: 'ready', version: '1.0', error: '', id: expect.stringMatching(/./) })
      const entry = await entryOf(skiff)
      id = entry.id
      expect(path.dirname(entry.path)).toBe(path.join(skiff.data, 'extensions'))
      expect(await list(skiff)).toEqual([entry])
      await blockedPage(skiff, 'builtin')
      await expect(await installsOf(skiff, id)).toHaveText('1')
      expect(await callCode(skiff, 'extensions.remove', { id })).toBe('bad_params')
    })

    await test.step('updated in place', async () => {
      skiff.release.version = '2.0'
      const updated = (await skiff.rpc('extensions.update')).find((entry) => entry.name === BUILTIN)
      expect(updated).toMatchObject({ id, version: '2.0', state: 'ready', error: '' })
      expect(await entryOf(skiff)).toEqual(updated)
      await blockedPage(skiff, 'updated')
      await expect(await installsOf(skiff, id)).toHaveText('2')
    })

    await test.step('a check that finds nothing newer leaves it alone', async () => {
      const same = (await skiff.rpc('extensions.update')).find((entry) => entry.name === BUILTIN)
      expect(same).toMatchObject({ id, version: '2.0', state: 'ready', error: '' })
      await expect(await installsOf(skiff, id)).toHaveText('2')
    })

    await test.step('a failed check keeps the installed copy', async () => {
      skiff.release.version = null
      const failed = (await skiff.rpc('extensions.update')).find((entry) => entry.name === BUILTIN)
      expect(failed).toMatchObject({ id, version: '2.0', state: 'failed', error: expect.stringMatching(/./) })
      expect(await entryOf(skiff)).toEqual(failed)
      await blockedPage(skiff, 'failed')
    })

    await test.step('restart', async () => {
      await skiff.restart()
      await expect.poll(() => entryOf(skiff)).toMatchObject({ id, version: '2.0', state: 'ready', error: '' })
      await blockedPage(skiff, 'restarted')
    })
  })

  const requested = (skiff, query) => skiff.requests.some((url) => url.includes(query))
  const killBackground = (skiff) => skiff.app.evaluate(({ webContents }) => {
    process.kill(webContents.getAllWebContents().find((wc) => wc.getType() === 'backgroundPage').getOSProcessId(), 'SIGKILL')
  })
  const stateOf = async (skiff) => (await entryOf(skiff))?.state
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  test('page loads wait until the built-in is ready; a killed background page is reloaded by itself and no open tab reloads', async ({ skiff }) => {
    await expect.poll(() => stateOf(skiff)).toBe('ready')
    const { id, path: folder } = await entryOf(skiff)
    await blockedPage(skiff, 'first')
    await expect(await installsOf(skiff, id)).toHaveText('1')
    // The extension now waits 4s before it says it listens for navigations: the window to watch the gate in.
    fs.writeFileSync(path.join(folder, 'hold.json'), '{"ms": 4000}')

    await test.step('a killed background page', async () => {
      const open = await skiff.page('/ext/page?first')
      const origin = await open.evaluate(() => performance.timeOrigin)
      await killBackground(skiff)
      await expect.poll(() => stateOf(skiff)).toBe('restarting')
      await skiff.rpc('tabs.create', { url: `${skiff.origin}/ext/page?crash` })
      await pause(1500)
      expect(requested(skiff, 'crash')).toBe(false)
      await expect.poll(() => stateOf(skiff), { timeout: 15000 }).toBe('ready')
      await expect.poll(() => requested(skiff, 'crash')).toBe(true)
      const page = await skiff.page('/ext/page?crash')
      await expect.poll(() => dataset(page)).toMatchObject({ cs: 'ran', blocked: 'error' })
      expect(await open.evaluate(() => performance.timeOrigin)).toBe(origin)
      expect(await entryOf(skiff)).toMatchObject({ id, version: '1.0', error: '' })
      await expect(await installsOf(skiff, id)).toHaveText('2')
    })

    await test.step('startup', async () => {
      await skiff.restart()
      await skiff.rpc('tabs.create', { url: `${skiff.origin}/ext/page?start` })
      await pause(1500)
      expect(requested(skiff, 'start')).toBe(false)
      await expect.poll(() => requested(skiff, 'start'), { timeout: 15000 }).toBe(true)
      const page = await skiff.page('/ext/page?start')
      await expect.poll(() => dataset(page)).toMatchObject({ cs: 'ran', blocked: 'error' })
      expect(await stateOf(skiff)).toBe('ready')
    })
  })

  test('incognito runs the built-in extension and keeps nothing a site stored there after closing it or a restart', async ({ skiff }) => {
    await expect.poll(() => stateOf(skiff)).toBe('ready')
    const { id } = await entryOf(skiff)
    const stored = (page) => page.evaluate(async () => ({ cookie: document.cookie, local: localStorage.getItem('secret'), databases: (await indexedDB.databases()).map((d) => d.name) }))
    const plant = (page) => page.evaluate(() => new Promise((resolve, reject) => {
      document.cookie = 'secret=1; path=/'
      localStorage.setItem('secret', '1')
      const request = indexedDB.open('secret-db', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('s')
      request.onsuccess = () => { request.result.close(); resolve() }
      request.onerror = () => reject(request.error)
    }))
    async function incognitoPage(query) {
      const space = await skiff.rpc('incognito.open')
      await skiff.rpc('tabs.create', { url: `${skiff.origin}/ext/page?${query}`, spaceId: space.id })
      const page = await skiff.page(`/ext/page?${query}`)
      await expect.poll(() => dataset(page)).toMatchObject({ cs: 'ran', blocked: 'error' })
      return { space, page }
    }
    const empty = { cookie: '', local: null, databases: [] }

    const first = await incognitoPage('private-one')
    expect((await dataset(first.page)).unexpected).toBeUndefined()
    expect(await stored(first.page)).toEqual(empty)
    await plant(first.page)
    expect(await stored(first.page)).toEqual({ cookie: 'secret=1', local: '1', databases: ['secret-db'] })
    await expect(await installsOf(skiff, id)).toHaveText('1')

    await test.step('closing the space wipes the site data and leaves the extension alone', async () => {
      await skiff.rpc('spaces.remove', { id: first.space.id })
      expect(await skiff.app.evaluate(({ session }) => session.fromPartition('persist:incognito').cookies.get({}))).toEqual([])
      const again = await incognitoPage('private-two')
      expect(await stored(again.page)).toEqual(empty)
      await plant(again.page)
    })

    await test.step('a restart wipes what a missing close left, and the extension keeps its own storage', async () => {
      await skiff.restart()
      const after = await incognitoPage('private-three')
      expect(await stored(after.page)).toEqual(empty)
      await expect(await installsOf(skiff, id)).toHaveText('2')
    })
  })
})
