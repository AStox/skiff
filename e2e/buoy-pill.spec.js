'use strict'
const { test, expect } = require('./fixtures')

const floatOpen = (skiff, file) => skiff.app.context().pages().some((page) => page.url().endsWith(file) && !page.isClosed())
const icon = (buoy, id) => buoy.locator(`.buoy-tab[data-tab-id="${id}"]`)
const tabOf = async (skiff, id) => (await skiff.state()).tabs.find((t) => t.id === id)
const createTab = async (skiff, path, params = {}) => (await skiff.rpc('tabs.create', { url: `${skiff.origin}${path}`, ...params })).id

test('a favorite is grey until its page is open and in colour after; an ordinary tab has an icon that brings it forward', async ({ skiff }) => {
  const space = (await skiff.state()).activeSpaceId
  const fav = await createTab(skiff, '/one?fav')
  await skiff.rpc('tabs.setFavorite', { id: fav, favorite: true })
  await skiff.rpc('desk.hide', { id: fav })
  const other = await createTab(skiff, '/two')
  const here = await createTab(skiff, '/one?here')
  // After a restart a favorite hidden from the desk has no page until it is used.
  await skiff.restart()
  expect((await tabOf(skiff, fav)).lifecycle).toBeUndefined()
  const buoy = await skiff.bar()
  const closed = icon(buoy, fav)
  await expect(closed).toHaveClass(/buoy-fav/)
  await expect(closed).toHaveClass(/closed/)
  await expect(closed.locator('.favicon')).toHaveCSS('filter', 'grayscale(1)')
  await expect(closed.locator('.favicon')).toHaveCSS('opacity', '0.42')

  await skiff.rpc('tabs.activate', { id: fav })
  await expect.poll(async () => (await tabOf(skiff, fav)).lifecycle).toBe('live')
  await expect(closed).not.toHaveClass(/closed/)
  await expect(closed.locator('.favicon')).toHaveCSS('filter', 'none')
  await expect(closed.locator('.favicon')).toHaveCSS('opacity', '1')
  await expect(closed).toHaveClass(/current/)

  // An ordinary open tab is an icon after the favorites, titled and labelled, and a click picks it.
  const tab = icon(buoy, other)
  await expect(tab).not.toHaveClass(/buoy-fav/)
  await expect(tab).toHaveAttribute('aria-label', 'Fixture reading')
  await expect(tab).toHaveAttribute('title', 'Fixture reading')
  expect(await buoy.locator('.buoy-tab[data-tab-id]').evaluateAll((els) => els.map((el) => el.dataset.tabId))).toEqual([fav, other, here])
  await tab.click()
  await expect.poll(async () => (await skiff.state()).activeTabBySpace[space]).toBe(other)
  await expect(tab).toHaveClass(/current/)
  await expect(closed).not.toHaveClass(/current/)
  expect((await skiff.state()).activeSpaceId).toBe(space)
})

// The menu is native, so the spec plays the person: the next ui.menu records its labels and picks one (optionally inside a submenu).
const pickFromMenu = (skiff, label, sublabel = null) => skiff.app.evaluate(({ Menu }, { label, sublabel }) => {
  const popup = Menu.prototype.popup
  Menu.prototype.popup = function (options) {
    Menu.prototype.popup = popup
    global.__menuLabels = this.items.filter((item) => item.type !== 'separator').map((item) => item.label)
    const entry = this.items.find((item) => item.label === label)
    const target = sublabel ? entry.submenu.items.find((item) => item.label === sublabel) : entry
    target.click()
    options.callback()
  }
}, { label, sublabel })

test('a right click on a favorite opens its menu; Remove from Favorites keeps an open one as a tab and archives a closed one', async ({ skiff }) => {
  const open = await createTab(skiff, '/one?open')
  await skiff.rpc('tabs.setFavorite', { id: open, favorite: true })
  const shut = await createTab(skiff, '/two?shut')
  await skiff.rpc('tabs.setFavorite', { id: shut, favorite: true })
  await skiff.rpc('tabs.close', { id: shut })
  const buoy = await skiff.bar()
  await expect(icon(buoy, shut)).toHaveClass(/closed/)
  await expect(icon(buoy, open)).not.toHaveClass(/closed/)

  await pickFromMenu(skiff, 'Remove from Favorites')
  await icon(buoy, open).click({ button: 'right' })
  await expect.poll(async () => (await tabOf(skiff, open)).favorite).toBe(false)
  expect(await skiff.app.evaluate(() => global.__menuLabels)).toEqual([
    'Reload', 'Mute Tab', 'Copy Link', 'Rename Tab', 'Remove from Favorites', 'Save Page…', 'Print…', 'View Page Source', 'Unload Tab', 'Close Tab'
  ])
  await expect(icon(buoy, open)).not.toHaveClass(/buoy-fav/)

  await pickFromMenu(skiff, 'Remove from Favorites')
  await icon(buoy, shut).click({ button: 'right' })
  await expect.poll(() => tabOf(skiff, shut)).toBeUndefined()
  expect(await skiff.app.evaluate(() => global.__menuLabels)).toEqual([
    'Reload', 'Mute Tab', 'Copy Link', 'Rename Tab', 'Remove from Favorites', 'Save Page…', 'Print…', 'View Page Source', 'Unload Tab'
  ])
  expect((await skiff.state()).archive.some((entry) => entry.url.endsWith('/two?shut'))).toBe(true)
})

test('a right click on a plain tab exposes the tab actions: Close, Unload, Rename, Mute, Move to Folder and Move to Space', async ({ skiff }) => {
  const work = (await skiff.rpc('spaces.create', { name: 'Work' })).id
  const folder = await skiff.rpc('folders.create', { name: 'Docs' })
  const id = await createTab(skiff, '/one?plain')
  const buoy = await skiff.bar()

  await pickFromMenu(skiff, 'Mute Tab')
  await icon(buoy, id).click({ button: 'right' })
  await expect.poll(async () => (await tabOf(skiff, id)).muted).toBe(true)
  expect(await skiff.app.evaluate(() => global.__menuLabels)).toEqual([
    'Reload', 'Mute Tab', 'Copy Link', 'Rename Tab', 'Add to Favorites', 'Move to Folder', 'Move to Space', 'Save Page…', 'Print…', 'View Page Source', 'Unload Tab', 'Close Tab'
  ])

  await pickFromMenu(skiff, 'Rename Tab')
  await icon(buoy, id).click({ button: 'right' })
  await expect(buoy.locator('#rename-tab')).toBeVisible()
  await buoy.locator('#rename-tab-input').fill('Custom Label')
  await buoy.locator('#rename-tab-save').click()
  await expect.poll(async () => (await tabOf(skiff, id)).title).toBe('Custom Label')

  await pickFromMenu(skiff, 'Move to Folder', 'Docs')
  await icon(buoy, id).click({ button: 'right' })
  await expect.poll(async () => (await tabOf(skiff, id)).folderId).toBe(folder.id)

  await pickFromMenu(skiff, 'Move to Space', 'Work')
  await icon(buoy, id).click({ button: 'right' })
  await expect.poll(async () => (await tabOf(skiff, id)).spaceId).toBe(work)

  const other = await createTab(skiff, '/two?unload')
  await pickFromMenu(skiff, 'Unload Tab')
  await icon(buoy, other).click({ button: 'right' })
  await expect.poll(async () => (await tabOf(skiff, other)).lifecycle).toBe('sleeping')

  await pickFromMenu(skiff, 'Close Tab')
  await icon(buoy, other).click({ button: 'right' })
  await expect.poll(() => tabOf(skiff, other)).toBeUndefined()
  expect((await skiff.state()).archive.some((entry) => entry.url.endsWith('/two?unload'))).toBe(true)
  await expect(icon(buoy, other)).toHaveCount(0)
})

test('an agent tab\'s icon is marked while its layer shows: working (pulsing), idle or taken over (steady), or asked for; done looks ordinary', async ({ skiff }) => {
  await skiff.rpc('settings.set', { agentAutoArchive: false })
  const id = await createTab(skiff, '/one?agent', { agent: 'omp' })
  const buoy = await skiff.bar()
  const tab = icon(buoy, id)
  const dot = tab.locator('.agent-dot')
  const title = 'Fixture reading'
  await expect(dot).toHaveAttribute('data-state', 'working')
  await expect(tab).toHaveAttribute('aria-label', `${title}, omp working`)
  await expect(tab).toHaveAttribute('title', `${title}, omp working`)
  await expect(dot).toHaveCSS('background-color', 'rgb(122, 90, 248)')

  await skiff.rpc('agent.giveBack', { id })
  await expect(dot).toHaveAttribute('data-state', 'idle')
  await expect(tab).toHaveAttribute('aria-label', `${title}, omp idle`)
  await expect(dot).toHaveCSS('animation-name', 'none')

  await skiff.rpc('agent.takeOver', { id })
  await expect(dot).toHaveAttribute('data-state', 'idle')
  await expect(tab).toHaveAttribute('aria-label', `${title}, omp idle`)
  await expect(dot).toHaveCSS('background-color', 'rgb(122, 90, 248)')
  await expect(dot).toHaveCSS('animation-name', 'none')

  await skiff.rpc('agent.giveBack', { id })
  await skiff.rpc('tabs.activate', { id })
  await skiff.rpc('tabs.activate', { id: await createTab(skiff, '/two') })
  await skiff.rpc('agent.finish', { tabId: id, agent: 'omp', summary: 'done' })
  await expect.poll(async () => (await tabOf(skiff, id)).agentState).toBe('done')
  await expect(dot).toHaveCount(0)
  await expect(tab).toHaveAttribute('aria-label', title)
  await expect(tab.locator('.buoy-unread')).toHaveCount(1)
  await skiff.rpc('tabs.activate', { id })
  await expect(tab.locator('.buoy-unread')).toHaveCount(0)
})

test('a tab an agent holds stays marked in the pill while it is idle, with no working ring, and loses the mark when the agent finishes', async ({ skiff }) => {
  await skiff.rpc('settings.set', { agentAutoArchive: false })
  const id = await createTab(skiff, '/one?held')
  await skiff.rpc('tabs.handToAgent', { id, agent: 'omp' })
  const buoy = await skiff.bar()
  const tab = icon(buoy, id)
  await expect(tab).toHaveAttribute('data-agent-state', 'idle')
  await expect(tab).toHaveClass(/agent-tab/)
  await expect(tab).not.toHaveClass(/agent-working/)
  await expect(tab).toHaveAttribute('aria-label', 'Fixture reading, omp idle')
  await skiff.rpc('agent.finish', { tabId: id, agent: 'omp' })
  await expect(tab).not.toHaveClass(/agent-tab/)
  await expect(tab).toHaveAttribute('aria-label', 'Fixture reading')
})

test('a working dot pulses, steady under reduced motion, and a tab an agent asks for shows a red dot with the words', async ({ skiff }) => {
  const user = await createTab(skiff, '/one?asked')
  const agentTab = await createTab(skiff, '/two', { agent: 'omp' })
  const buoy = await skiff.bar()
  const working = icon(buoy, agentTab).locator('.agent-dot')
  await expect(working).toHaveAttribute('data-state', 'working')
  const ring = () => working.evaluate((el) => getComputedStyle(el, '::after').animationName)
  await expect.poll(ring).toBe('agent-ping')
  await buoy.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(ring).toBe('none')
  await buoy.emulateMedia({ reducedMotion: 'no-preference' })
  // The whole icon carries a ring while the agent acts: an arc that circles it, a steady ring with reduced motion, gone once it is idle.
  const tile = icon(buoy, agentTab)
  const arc = () => tile.evaluate((el) => getComputedStyle(el, '::before').animationName)
  const ringColour = () => tile.evaluate((el) => getComputedStyle(el, '::before').backgroundColor)
  await expect(tile).toHaveClass(/agent-working/)
  await expect.poll(arc).toBe('agent-ring')
  await buoy.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(arc).toBe('none')
  await expect.poll(ringColour).toBe('rgb(122, 90, 248)')
  await buoy.emulateMedia({ colorScheme: 'dark' })
  await expect.poll(ringColour).toBe('rgb(155, 130, 251)')
  await buoy.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
  await skiff.rpc('agent.giveBack', { id: agentTab })
  await expect(tile).not.toHaveClass(/agent-working/)

  const asking = skiff.http('agent.requestTab', { id: user, agent: 'bb' })
  await expect(icon(buoy, user).locator('.agent-dot')).toHaveAttribute('data-state', 'asking')
  await expect(icon(buoy, user)).toHaveAttribute('aria-label', 'Fixture reading, bb asks for this tab')
  await expect(icon(buoy, user).locator('.agent-dot')).toHaveCSS('background-color', 'rgb(229, 72, 77)')
  await skiff.rpc('agent.answerTab', { id: user, allow: false })
  await asking.catch(() => {})
  await expect(icon(buoy, user).locator('.agent-dot')).toHaveCount(0)
  await expect(icon(buoy, user)).toHaveAttribute('aria-label', 'Fixture reading')
})

test('an unread tab shows a dot on its icon, and an icon carries one mark: the agent dot, else the speaker, else the dot', async ({ skiff }) => {
  const buoy = await skiff.bar()
  const id = await createTab(skiff, '/two', { activate: false })
  await expect.poll(async () => (await tabOf(skiff, id)).bucket).toBe('unread')
  const dot = icon(buoy, id).locator('.buoy-unread')
  await expect(dot).toBeVisible()
  const box = await dot.boundingBox()
  expect([box.width, box.height]).toEqual([6, 6])
  await expect(dot).toHaveCSS('background-color', await buoy.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()).then((hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`))

  await skiff.rpc('tabs.activate', { id })
  await expect(icon(buoy, id).locator('.buoy-unread')).toHaveCount(0)

  // An icon carries one mark, the first that applies.
  const marks = await buoy.evaluate(() => {
    const tab = { id: 'x', url: 'https://example.com', bucket: 'unread', protections: { audible: true } }
    const kinds = (t) => dockMark(t)?.className
    return [kinds({ ...tab, agent: 'omp', agentState: 'working' }), kinds({ ...tab, agentRequest: { agent: 'omp' } }), kinds(tab), kinds({ ...tab, protections: {} }), kinds({ ...tab, bucket: 'active', protections: {} })]
  })
  expect(marks).toEqual(['agent-dot', 'agent-dot', 'speaker', 'buoy-unread', undefined])
})

test('a page whose title starts with an unread count marks its icon, favorites included, and a bracketed number elsewhere does not', async ({ skiff }) => {
  const buoy = await skiff.bar()
  const fav = await createTab(skiff, '/one')
  await skiff.rpc('tabs.setFavorite', { id: fav, favorite: true })
  const plain = await createTab(skiff, '/two')
  const favPage = await skiff.page('/one')
  const plainPage = await skiff.page('/two')
  await expect(icon(buoy, fav).locator('.buoy-unread')).toHaveCount(0)

  await favPage.evaluate(() => { document.title = '(3) WhatsApp' })
  await expect(icon(buoy, fav).locator('.buoy-unread')).toBeVisible()
  await expect(icon(buoy, fav)).toHaveAttribute('aria-label', '(3) WhatsApp, 3 unread')
  await plainPage.evaluate(() => { document.title = 'Movie (2024) - IMDb' })
  await expect(icon(buoy, plain)).toHaveAttribute('aria-label', 'Movie (2024) - IMDb')
  await expect(icon(buoy, plain).locator('.buoy-unread')).toHaveCount(0)
  await plainPage.evaluate(() => { document.title = 'Inbox (12) - me@example.com - Gmail' })
  await expect(icon(buoy, plain).locator('.buoy-unread')).toBeVisible()

  await favPage.evaluate(() => { document.title = 'WhatsApp' })
  await expect(icon(buoy, fav).locator('.buoy-unread')).toHaveCount(0)

  const counts = await buoy.evaluate(() => ['(3) WhatsApp', '(12) Messenger', '(9+) Chat', 'Inbox (3) - a@b.c - Gmail', 'Movie (2024)', 'Movie (2024) - IMDb', 'Docs (3) - notes', '(0) Idle', '(2024) Film', '(3)x', ''].map((title) => siteNotice({ title })))
  expect(counts).toEqual(['3', '12', '9+', '3', '', '', '', '', '', '', ''])
  // An icon carries one mark: the agent's dot and the speaker come before the notice.
  const marks = await buoy.evaluate(() => {
    const tab = { id: 'x', url: 'https://example.com', title: '(2) Chat', bucket: 'active' }
    return [dockMark({ ...tab, agent: 'omp', agentState: 'working' })?.className, dockMark({ ...tab, protections: { audible: true } })?.className, dockMark(tab)?.className]
  })
  expect(marks).toEqual(['agent-dot', 'speaker', 'buoy-unread'])
})

const segments = (buoy) => buoy.locator('#buoy-dock').evaluate((box) => [...box.children].map((seg) => ({ space: seg.dataset.spaceId, active: seg.classList.contains('active'), ids: [...seg.children].map((el) => (el.classList.contains('buoy-sep') ? '|' : el.dataset.tabId)) })))

test('every space has a segment on a background in its colour, the active one stronger, each icon of another space names it, and picking one switches to its space', async ({ skiff }) => {
  const first = (await skiff.state()).activeSpaceId
  const agentTab = await createTab(skiff, '/one?far', { agent: 'omp' })
  const plain = await createTab(skiff, '/one?plain')
  const second = (await skiff.rpc('spaces.create', { name: 'Second' })).id
  await skiff.rpc('spaces.activate', { id: second })
  const fav = await createTab(skiff, '/two?fav')
  await skiff.rpc('tabs.setFavorite', { id: fav, favorite: true })
  const mine = await createTab(skiff, '/two?mine')
  const buoy = await skiff.bar()
  const ids = () => buoy.locator('.buoy-tab[data-tab-id]').evaluateAll((els) => els.map((el) => el.dataset.tabId))
  // The spaces keep their order whichever is active; each segment is its favorites, a hairline, then its open tabs.
  await expect.poll(ids).toEqual([agentTab, plain, fav, mine])
  await expect(icon(buoy, agentTab).locator('.agent-dot')).toHaveAttribute('data-state', 'working')
  expect(await segments(buoy)).toEqual([{ space: first, active: false, ids: [agentTab, plain] }, { space: second, active: true, ids: [fav, '|', mine] }])
  expect(await buoy.locator('#buoy-dock .buoy-space').count()).toBe(0)
  const spaces = (await skiff.state()).spaces
  const paint = () => buoy.evaluate(({ first, second }) => {
    const color = (el) => getComputedStyle(el).backgroundColor
    const seg = (id) => document.querySelector(`.buoy-seg[data-space-id="${id}"]`)
    return { pill: color(document.querySelector('#buoy')), first: color(seg(first)), second: color(seg(second)), accents: [first, second].map((id) => seg(id).style.getPropertyValue('--accent')) }
  }, { first, second })
  const looks = await paint()
  expect(looks.accents).toEqual(spaces.filter((s) => [first, second].includes(s.id)).map((s) => s.color))
  expect(new Set([looks.pill, looks.first, looks.second]).size).toBe(3)
  // Only the other space's icons name their space.
  const firstSpace = spaces.find((s) => s.id === first)
  await expect(icon(buoy, plain)).toHaveAttribute('aria-label', `${(await tabOf(skiff, plain)).title}, in ${firstSpace.name}`)
  await expect(icon(buoy, agentTab)).toHaveAttribute('aria-label', new RegExp(`, omp working, in ${firstSpace.name}$`))
  await expect(icon(buoy, mine)).not.toHaveAttribute('aria-label', /, in /)

  await icon(buoy, plain).click()
  await expect.poll(async () => (await skiff.state()).activeSpaceId).toBe(first)
  await expect.poll(async () => (await skiff.state()).activeTabBySpace[first]).toBe(plain)
  // Seen from the first space the order is the same and the stronger tint moved with the active space.
  await expect.poll(async () => (await segments(buoy)).map((s) => s.active)).toEqual([true, false])
  expect(await ids()).toEqual([agentTab, plain, fav, mine])
  expect(await icon(buoy, mine).getAttribute('aria-label')).toMatch(/, in Second$/)
  // A favorite of another space works as a pick too.
  await icon(buoy, fav).click()
  await expect.poll(async () => (await skiff.state()).activeSpaceId).toBe(second)
  await expect.poll(async () => (await skiff.state()).activeTabBySpace[second]).toBe(fav)
  // Finished, the agent tab is archived and no pill lists it.
  await skiff.rpc('agent.finish', { tabId: agentTab, agent: 'omp', summary: 'done' })
  await expect.poll(ids).toEqual([plain, fav, mine])
  expect((await segments(buoy)).map((s) => s.ids)).toEqual([[plain], [fav, '|', mine]])
})

test('the space\'s name shows beside the logo after a space switch, then goes; its text is set all the while', async ({ skiff }) => {
  const first = (await skiff.state()).activeSpaceId
  const buoy = await skiff.bar()
  const name = buoy.locator('#buoy-name')
  await expect(name).not.toBeEmpty()
  await expect(name).toBeHidden()
  const firstName = await name.textContent()
  const second = (await skiff.rpc('spaces.create', { name: 'Second' })).id
  await skiff.rpc('spaces.activate', { id: second })
  await expect(name).toBeVisible()
  await expect(name).toHaveText('Second')
  const [logo, label] = await buoy.evaluate(() => ['#buoy-logo', '#buoy-name'].map((s) => document.querySelector(s).getBoundingClientRect().x))
  expect(logo).toBeLessThan(label)
  await expect(buoy.locator('#buoy-main')).toHaveAttribute('aria-label', 'Second. Open the command bar')
  await expect(name).toBeHidden({ timeout: 4000 })
  await expect(name).toHaveText('Second')

  await skiff.rpc('spaces.activate', { id: first })
  await expect(name).toBeVisible()
  await expect(name).toHaveText(firstName)
  await expect(name).toBeHidden({ timeout: 4000 })
})

test('with more tabs than fit the last quiet tabs fold into +N, which opens the tab list', async ({ skiff }) => {
  const space = (await skiff.state()).activeSpaceId
  const agentTab = await createTab(skiff, '/one?agent', { agent: 'omp' })
  const { deskSize } = await skiff.state()
  const total = Math.ceil(deskSize.width * 0.6 / 24) + 4
  const ids = []
  for (let i = 0; i < total; i++) ids.push(await createTab(skiff, `/many${i}`))
  const current = ids[5]
  await skiff.rpc('tabs.activate', { id: current })
  const buoy = await skiff.bar()
  const more = buoy.locator('#buoy-more')
  await expect(more).toBeVisible()
  const ordinary = (await skiff.state()).tabs.filter((t) => t.spaceId === space && !t.favorite && !t.folderId).map((t) => t.id)
  const shown = () => buoy.locator('.buoy-tab[data-tab-id]').evaluateAll((els) => els.map((el) => el.dataset.tabId))
  await expect.poll(async () => { const n = Number((await more.textContent()).slice(1)); return (await shown()).length + n }).toBe(ordinary.length)
  const n = Number((await more.textContent()).slice(1))
  expect(n).toBeGreaterThan(0)
  await expect(more).toHaveAttribute('aria-label', `${n} more tabs. Show the tab list`)
  // The agent tab, the current one and the one before it stay; of the others the first ones stay and the last ones fold.
  const kept = await shown()
  const previous = ids.at(-1)
  expect(kept).toContain(previous)
  expect(kept).toContain(agentTab)
  expect(kept).toContain(current)
  const rest = ordinary.filter((id) => ![agentTab, current, previous].includes(id))
  const restShown = kept.filter((id) => rest.includes(id))
  expect(restShown).toEqual(rest.slice(0, restShown.length))
  expect((await buoy.locator('#buoy').evaluate((el) => el.getBoundingClientRect().width))).toBeLessThanOrEqual(deskSize.width * 0.6)

  await expect(more).toHaveAttribute('aria-expanded', 'false')
  await more.click()
  await expect.poll(() => floatOpen(skiff, '/tablist.html')).toBe(true)
  await expect(more).toHaveAttribute('aria-expanded', 'true')
  const list = skiff.app.context().pages().find((page) => page.url().endsWith('/tablist.html') && !page.isClosed())
  await expect(list.locator('#tablist .row')).toHaveCount(ordinary.length)
  await skiff.rpc('ui.emit', { name: 'buoy', data: { action: 'tabs' }, focus: false })
  await expect.poll(() => floatOpen(skiff, '/tablist.html')).toBe(false)
  await expect(more).toHaveAttribute('aria-expanded', 'false')
})

test('a tab playing sound never folds into +N, and the pill\'s free end drags it longer or shorter, never thicker, kept across a restart', async ({ skiff }) => {
  const { deskSize } = await skiff.state()
  const total = Math.ceil(deskSize.width * 0.6 / 24) + 4
  const ids = []
  for (let i = 0; i < total; i++) ids.push(await createTab(skiff, `/many${i}`))
  // The last tab would be the first to fold; playing sound, it stays.
  const loud = await createTab(skiff, '/tone-fixture?loud')
  expect(await (await skiff.page('/tone-fixture?loud')).evaluate(() => window.tone.start())).toBe('running')
  await skiff.rpc('tabs.activate', { id: ids[0] })
  await expect.poll(async () => (await tabOf(skiff, loud)).protections?.audible).toBe(true)
  const buoy = await skiff.bar()
  const more = buoy.locator('#buoy-more')
  await expect(more).toBeVisible()
  await expect(icon(buoy, loud)).toBeVisible()
  await expect(icon(buoy, ids.at(-1))).toHaveCount(0)

  // Unplaced, the pill keeps to the left, so only its right end resizes.
  const box = () => buoy.locator('#buoy').evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, width: r.width, height: r.height } })
  const folded = async () => ((await more.isVisible()) ? Number((await more.textContent()).slice(1)) : 0)
  await expect(buoy.locator('#buoy .buoy-grip[data-end="start"]')).toBeHidden()
  const drag = async (dx) => {
    const grip = await buoy.locator('#buoy .buoy-grip[data-end="end"]').boundingBox()
    await buoy.mouse.move(grip.x + 3, grip.y + 15)
    await buoy.mouse.down()
    await buoy.mouse.move(grip.x + 3 + dx / 2, grip.y + 15)
    await buoy.mouse.move(grip.x + 3 + dx, grip.y + 15)
    await buoy.mouse.up()
  }
  const before = await box()
  const hidden = await folded()
  await drag(200)
  await expect.poll(async () => (await box()).width).toBeGreaterThan(before.width + 150)
  const longer = await box()
  expect(longer.height).toBe(before.height)
  expect(longer.x).toBe(before.x)
  expect(await folded()).toBeLessThan(hidden)

  await drag(-500)
  await expect.poll(async () => (await box()).width).toBeLessThan(longer.width - 450)
  const shorter = await box()
  expect(shorter.height).toBe(before.height)
  expect(await folded()).toBeGreaterThan(hidden)
  await expect(icon(buoy, loud)).toBeVisible()

  await skiff.restart()
  const again = await skiff.bar()
  await expect(again.locator('#buoy-more')).toBeVisible()
  await expect.poll(() => again.locator('#buoy').evaluate((el) => el.getBoundingClientRect().width)).toBeLessThan(shorter.width + 30)
})

test('other spaces\' quiet tabs fold first, and a segment goes with its last icon', async ({ skiff }) => {
  const away = []
  for (let i = 0; i < 3; i++) away.push(await createTab(skiff, `/away${i}`))
  const second = (await skiff.rpc('spaces.create', { name: 'Second' })).id
  await skiff.rpc('spaces.activate', { id: second })
  const buoy = await skiff.bar()
  const ids = () => buoy.locator('.buoy-tab[data-tab-id]').evaluateAll((els) => els.map((el) => el.dataset.tabId))
  await expect.poll(ids).toEqual(expect.arrayContaining(away))
  await expect(buoy.locator('#buoy-dock .buoy-seg')).toHaveCount(1)
  const { deskSize } = await skiff.state()
  const total = Math.ceil(deskSize.width * 0.6 / 24) + 8
  for (let i = 0; i < total; i++) await createTab(skiff, `/mine${i}`)
  const more = buoy.locator('#buoy-more')
  await expect(more).toBeVisible()
  await expect.poll(async () => Number((await more.textContent()).slice(1))).toBeGreaterThan(away.length)
  expect((await ids()).filter((id) => away.includes(id))).toEqual([])
  expect((await segments(buoy)).map((s) => s.space)).toEqual([second])
  expect(await buoy.locator('#buoy-dock .buoy-sep').count()).toBe(0)
})

// A favorite whose page is not open: after a restart a favorite hidden from the desk has no page until it is used.
const closedFavorite = async (skiff, path) => {
  const id = await createTab(skiff, path)
  await skiff.rpc('tabs.setFavorite', { id, favorite: true })
  await skiff.rpc('desk.hide', { id })
  await skiff.restart()
  expect((await tabOf(skiff, id)).lifecycle).toBeUndefined()
  return id
}
const dockIds = (buoy) => buoy.locator('.buoy-tab[data-tab-id]').evaluateAll((els) => els.map((el) => el.dataset.tabId))
const active = async (skiff) => (await skiff.state()).activeTabBySpace[(await skiff.state()).activeSpaceId]

test('an agent tab on the host of one favorite rides on its icon: colour, the agent dot and words, a click that brings the agent tab forward until it is seen', async ({ skiff }) => {
  const fav = await closedFavorite(skiff, '/one?fav')
  const other = await createTab(skiff, '/two')
  const buoy = await skiff.bar()
  await expect(icon(buoy, fav)).toHaveClass(/closed/)

  const agentTab = await createTab(skiff, '/one?agent', { agent: 'bb' })
  const site = icon(buoy, fav)
  const dot = site.locator('.agent-dot')
  await expect(dot).toHaveAttribute('data-state', 'working')
  await expect(site).not.toHaveClass(/closed/)
  await expect(site.locator('.favicon')).toHaveCSS('filter', 'none')
  await expect(site).toHaveAttribute('data-agent-tab-id', agentTab)
  await expect(site).toHaveAttribute('aria-label', 'Fixture reading, bb working')
  await expect(site).toHaveAttribute('title', 'Fixture reading, bb working')
  await expect(site.locator('.agent-dot, .speaker, .buoy-unread')).toHaveCount(1)
  await expect(dot).toHaveCSS('background-color', 'rgb(122, 90, 248)')
  await expect(icon(buoy, agentTab)).toHaveCount(0)
  expect(await dockIds(buoy)).toEqual([fav, other])
  expect((await tabOf(skiff, fav)).lifecycle).toBeUndefined()

  await skiff.rpc('tabs.activate', { id: other })
  await expect.poll(() => active(skiff)).toBe(other)
  await expect(site).not.toHaveClass(/current/)
  await site.click()
  await expect.poll(() => active(skiff)).toBe(agentTab)
  await expect(site).toHaveClass(/current/)
  await expect(site).toHaveAttribute('aria-current', 'true')
  expect((await tabOf(skiff, fav)).lifecycle).toBeUndefined()

  // Finished, the agent tab is archived and the favorite goes back to its own look.
  await skiff.rpc('tabs.activate', { id: other })
  await skiff.rpc('agent.finish', { tabId: agentTab, agent: 'bb', summary: 'done' })
  await expect(site).toHaveClass(/closed/)
  await expect(site.locator('.agent-dot')).toHaveCount(0)
  await expect(site).not.toHaveAttribute('data-agent-tab-id', /.+/)
  await expect(site).toHaveAttribute('aria-label', 'Fixture reading')
})

test('when the agent tab is finished and stays as a done tab, the favorite is just a favorite and its click goes there', async ({ skiff }) => {
  await skiff.rpc('settings.set', { agentAutoArchive: false })
  const fav = await closedFavorite(skiff, '/one?fav')
  const other = await createTab(skiff, '/two')
  const agentTab = await createTab(skiff, '/one?agent', { agent: 'bb' })
  const buoy = await skiff.bar()
  const site = icon(buoy, fav)
  await expect(site).toHaveAttribute('data-agent-tab-id', agentTab)
  await skiff.rpc('agent.finish', { tabId: agentTab, agent: 'bb', summary: 'done' })
  await skiff.rpc('tabs.activate', { id: agentTab })
  await skiff.rpc('tabs.activate', { id: other })
  await expect(site).not.toHaveAttribute('data-agent-tab-id', /.+/)
  await expect(site.locator('.agent-dot')).toHaveCount(0)
  await site.click()
  await expect.poll(() => active(skiff)).toBe(fav)
  await expect.poll(async () => (await tabOf(skiff, fav)).lifecycle).toBe('live')
  await expect(site).toHaveClass(/current/)
})

test('with several agent tabs on one favorite the most urgent one is the mark, the words and the click', async ({ skiff }) => {
  const fav = await closedFavorite(skiff, '/one?fav')
  const other = await createTab(skiff, '/two')
  const taken = await createTab(skiff, '/one?a', { agent: 'omp' })
  const working = await createTab(skiff, '/one?b', { agent: 'bb' })
  await skiff.rpc('agent.giveBack', { id: taken })
  await skiff.rpc('agent.takeOver', { id: taken })
  await skiff.rpc('tabs.activate', { id: other })
  const buoy = await skiff.bar()
  const site = icon(buoy, fav)
  await expect(site).toHaveAttribute('data-agent-tab-id', working)
  await expect(site).toHaveAttribute('aria-label', 'Fixture reading, bb working')
  await expect(site.locator('.agent-dot')).toHaveAttribute('data-state', 'working')
  expect(await dockIds(buoy)).toEqual([fav, other])
  await site.click()
  await expect.poll(() => active(skiff)).toBe(working)

  await skiff.rpc('tabs.close', { id: working })
  await expect(site).toHaveAttribute('data-agent-tab-id', taken)
  await expect(site).toHaveAttribute('aria-label', 'Fixture reading, omp idle')
})

test('an agent tab keeps its own icon when two favorites share its host or when its host is another', async ({ skiff }) => {
  const first = await createTab(skiff, '/one?first')
  await skiff.rpc('tabs.setFavorite', { id: first, favorite: true })
  const second = await createTab(skiff, '/two?second')
  await skiff.rpc('tabs.setFavorite', { id: second, favorite: true })
  const agentTab = await createTab(skiff, '/one?agent', { agent: 'bb' })
  const buoy = await skiff.bar()
  await expect(icon(buoy, agentTab).locator('.agent-dot')).toHaveAttribute('data-state', 'working')
  expect(await dockIds(buoy)).toEqual([first, second, agentTab])
  for (const fav of [first, second]) {
    await expect(icon(buoy, fav).locator('.agent-dot')).toHaveCount(0)
    await expect(icon(buoy, fav)).not.toHaveAttribute('data-agent-tab-id', /.+/)
  }

  // Down to one favorite on the host, the agent tab rides on it.
  await skiff.rpc('tabs.setFavorite', { id: second, favorite: false })
  await expect(icon(buoy, first)).toHaveAttribute('data-agent-tab-id', agentTab)
  await expect(icon(buoy, agentTab)).toHaveCount(0)

  // An agent tab on another host is its own icon.
  const far = (await skiff.rpc('tabs.create', { url: `${skiff.origin.replace('127.0.0.1', 'localhost')}/one?far`, agent: 'bb' })).id
  await expect(icon(buoy, far).locator('.agent-dot')).toHaveAttribute('data-state', 'working')
  await expect(icon(buoy, first)).toHaveAttribute('data-agent-tab-id', agentTab)
})

const shellPage = async (skiff, suffix) => {
  await expect.poll(() => skiff.app.context().pages().some((page) => page.url().endsWith(suffix) && !page.isClosed())).toBe(true)
  return skiff.app.context().pages().find((page) => page.url().endsWith(suffix) && !page.isClosed())
}
const tabsAction = (skiff) => skiff.rpc('ui.emit', { name: 'buoy', data: { action: 'tabs' }, focus: false })
const pillBox = async (buoy) => {
  const box = await buoy.locator('#buoy').boundingBox()
  return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }
}
const closeCard = async (buoy) => {
  await buoy.keyboard.press('Escape')
  await expect(buoy.locator('#buoy.open')).toHaveCount(0)
  await expect(buoy.locator('#buoy.morphing')).toHaveCount(0)
}
const chooseDirection = async (skiff, value) => {
  const card = await skiff.card()
  if (!(await card.locator('#settings-page-skiff').count())) await card.locator('#settings-toggle').click()
  await card.locator('#settings-page-skiff').click()
  await card.locator('#setting-buoyOrientation').selectOption(value)
  await expect.poll(async () => (await skiff.state()).settings.buoyOrientation).toBe(value)
  await closeCard(card)
  return card
}

test('the Buoy direction setting turns the pill into a column that drags, opens its card and lists beside it, and turns back', async ({ skiff }) => {
  const favorite = await createTab(skiff, '/one?fav')
  await skiff.rpc('tabs.setFavorite', { id: favorite, favorite: true })
  const other = await createTab(skiff, '/two')
  const buoy = await skiff.bar()
  await expect(icon(buoy, other)).toBeVisible()
  const desk = await buoy.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  expect((await skiff.state()).settings.buoyOrientation).toBe('horizontal')
  const row = await pillBox(buoy)
  expect(row.width).toBeGreaterThan(row.height)
  expect(row.height).toBe(30)

  // Picked in Settings, the pill turns at once and stays in its corner of the desk.
  await chooseDirection(skiff, 'vertical')
  await expect(buoy.locator('#buoy.vertical')).toHaveCount(1)
  await expect.poll(async () => (await pillBox(buoy)).height).toBeGreaterThan(row.height)
  const column = await pillBox(buoy)
  expect(column.height).toBeGreaterThan(column.width)
  expect(column.width).toBe(30)
  expect(column.x).toBe(row.x)
  expect(column.y + column.height).toBe(row.y + row.height)
  // Text stays upright: the dock stacks its icons top to bottom.
  const tops = await buoy.locator('#buoy-dock .buoy-tab').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().y))
  expect(tops).toEqual([...tops].sort((a, b) => a - b))
  expect(new Set(await buoy.locator('#buoy-dock .buoy-tab').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().x)))).size).toBe(1)
  expect(await buoy.evaluate(() => JSON.stringify(buoyRects(state)[0]))).toBe(JSON.stringify({ key: 'shared', ...column }))

  // Dragged to the right edge and the centre line it snaps to both.
  const main = await buoy.locator('#buoy-main').boundingBox()
  const from = { x: main.x + main.width / 2, y: main.y + main.height / 2 }
  await buoy.mouse.move(from.x, from.y)
  await buoy.mouse.down()
  await buoy.mouse.move(from.x + 200, from.y - 100, { steps: 4 })
  await buoy.mouse.move(desk.width - 30, desk.height / 2 - column.height / 2 + 6, { steps: 8 })
  await buoy.mouse.up()
  await expect.poll(() => buoy.evaluate(() => [places.shared.ax, places.shared.ay])).toEqual(['r', 'c'])
  const dragged = await pillBox(buoy)
  expect(dragged.x + dragged.width).toBe(desk.width - 8)
  expect(Math.abs(dragged.y + dragged.height / 2 - desk.height / 2)).toBeLessThanOrEqual(1)
  expect(dragged.height).toBe(column.height)
  await expect(buoy.locator('#buoy.vertical.right-half')).toHaveCount(1)

  // The card grows out of the column in the middle of the desk and the column comes back where it was.
  await buoy.locator('#buoy-main').click()
  await expect(buoy.locator('#buoy.open:not(.morphing)')).toHaveCount(1)
  const card = await pillBox(buoy)
  expect(card.width).toBeGreaterThan(400)
  expect(Math.abs(card.x + card.width / 2 - desk.width / 2)).toBeLessThanOrEqual(2)
  await closeCard(buoy)
  expect(await pillBox(buoy)).toEqual(dragged)

  // The tab list opens to the left of a column in the right half, level with it, and closes again.
  await tabsAction(skiff)
  const list = await shellPage(skiff, '/tablist.html')
  await expect(list.locator('html.beside-left')).toHaveCount(1)
  await expect(list.locator('#tablist .row')).not.toHaveCount(0)
  const where = await skiff.app.evaluate(({ BrowserWindow }, names) => names.map((name) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(name))?.getBounds()), ['/tablist.html', '/buoy.html'])
  const listBox = await list.locator('#tablist').boundingBox()
  const listRect = { x: where[0].x + listBox.x, y: where[0].y + listBox.y, width: listBox.width, height: listBox.height }
  const pill = { x: where[1].x + dragged.x, y: where[1].y + dragged.y }
  expect(listRect.x + listRect.width).toBeLessThanOrEqual(pill.x)
  expect(pill.x - (listRect.x + listRect.width)).toBeLessThanOrEqual(12)
  expect(listRect.y).toBeLessThanOrEqual(pill.y + dragged.height)
  expect(listRect.y + listRect.height).toBeGreaterThanOrEqual(pill.y)
  await tabsAction(skiff)
  await expect.poll(() => floatOpen(skiff, '/tablist.html')).toBe(false)

  // Turned back it is a row again, at the right edge and the bottom, the side it was nearest.
  await chooseDirection(skiff, 'horizontal')
  await expect(buoy.locator('#buoy.vertical')).toHaveCount(0)
  await expect.poll(async () => (await pillBox(buoy)).width).toBeGreaterThan(30)
  const again = await pillBox(buoy)
  expect(again.height).toBe(30)
  expect(again.x + again.width).toBe(desk.width - 8)
  expect(again.y + again.height).toBe(desk.height - 8)
})

// A Buoy for each space: one pill per space on the desk, each with its own place.
const pillsOf = (buoy) => buoy.locator('.buoy-pill').evaluateAll((els) => Object.fromEntries(els.map((el) => {
  const r = el.getBoundingClientRect()
  return [el.dataset.key, { ids: [...el.querySelectorAll('.buoy-tab[data-tab-id]')].map((t) => t.dataset.tabId), rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }, main: el.matches('#buoy'), tinted: el.classList.contains('tinted'), background: getComputedStyle(el).backgroundColor }]
})))
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
const dragBy = async (buoy, selector, dx, dy) => {
  const box = await buoy.locator(selector).boundingBox()
  const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await buoy.mouse.move(from.x, from.y)
  await buoy.mouse.down()
  await buoy.mouse.move(from.x + dx / 2, from.y + dy / 2, { steps: 4 })
  await buoy.mouse.move(from.x + dx, from.y + dy, { steps: 4 })
  await buoy.mouse.up()
}
const buoyHit = async (skiff) => (await skiff.audit()).calls.filter((c) => c.method === 'ui.showOverlay' && c.params.name === 'buoy').at(-1).params.hit

test('a Buoy for each space puts a pill for every space on the desk, each with only its own tabs, its own tint and its own click area; off again, the one shared pill is back', async ({ skiff }) => {
  const first = (await skiff.state()).activeSpaceId
  const a = await createTab(skiff, '/one?a')
  const second = (await skiff.rpc('spaces.create', { name: 'Second' })).id
  await skiff.rpc('spaces.activate', { id: second })
  const b = await createTab(skiff, '/two?b')
  const third = (await skiff.rpc('spaces.create', { name: 'Third' })).id
  const buoy = await skiff.bar()
  await expect(buoy.locator('.buoy-pill')).toHaveCount(1)
  expect((await skiff.state()).settings.buoyPerSpace).toBe(false)
  const shared = await pillBox(buoy)

  await skiff.rpc('settings.set', { buoyPerSpace: true })
  await expect(buoy.locator('.buoy-pill')).toHaveCount(3)
  const pills = await pillsOf(buoy)
  expect(Object.keys(pills).sort()).toEqual([first, second, third].sort())
  expect([pills[first].ids, pills[second].ids, pills[third].ids]).toEqual([[a], [b], []])
  // The active space's pill is the one the card grows out of.
  expect([pills[first].main, pills[second].main, pills[third].main]).toEqual([false, true, false])
  expect(Object.values(pills).every((p) => p.tinted)).toBe(true)
  expect(new Set(Object.values(pills).map((p) => p.background)).size).toBe(3)
  await expect(buoy.locator('#buoy.tinted')).toHaveCSS('box-shadow', /rgb/)
  // The first starts where the shared pill stood; the rest are stacked clear of it. A space without tabs still has its dot.
  expect([pills[first].rect.x, pills[first].rect.y]).toEqual([shared.x, shared.y])
  const rects = Object.values(pills).map((p) => p.rect)
  for (const [i, r] of rects.entries()) for (const o of rects.slice(i + 1)) expect(overlap(r, o)).toBe(false)
  await expect(buoy.locator(`.bx[data-key="${third}"] .bx-main .buoy-mark`)).toBeVisible()
  await expect(buoy.locator(`.bx[data-key="${third}"] .bx-dock`)).toBeHidden()
  await expect(buoy.locator('.bx-main').first()).toHaveAttribute('aria-label', /Switch to it and open the command bar/)
  // Each pill is its own click area.
  const hit = await buoyHit(skiff)
  expect(hit).toHaveLength(3)
  for (const r of rects) expect(hit).toContainEqual(r)
  await expect(buoy.locator('#buoy-dock .buoy-seg')).toHaveCount(0)

  // A new space gets a pill, a removed one loses it and its place.
  const fourth = (await skiff.rpc('spaces.create', { name: 'Fourth' })).id
  await expect(buoy.locator('.buoy-pill')).toHaveCount(4)
  expect(Object.keys(await pillsOf(buoy))).toContain(fourth)
  await skiff.rpc('spaces.remove', { id: fourth })
  await expect(buoy.locator('.buoy-pill')).toHaveCount(3)
  await expect.poll(() => buoy.evaluate(() => Object.keys(readStore('buoys') || {}).sort())).toEqual([first, second, third].sort())

  await skiff.rpc('settings.set', { buoyPerSpace: false })
  await expect(buoy.locator('.buoy-pill')).toHaveCount(1)
  await expect(buoy.locator('.bx')).toHaveCount(0)
  expect(await pillBox(buoy)).toEqual(shared)
  expect((await segments(buoy)).map((s) => s.ids)).toEqual([[a], [b]])
})

test('each pill is dragged on its own and keeps its place across a restart; turned off, the shared pill is where it was left', async ({ skiff }) => {
  const first = (await skiff.state()).activeSpaceId
  await createTab(skiff, '/one?a')
  const second = (await skiff.rpc('spaces.create', { name: 'Second' })).id
  await skiff.rpc('spaces.activate', { id: second })
  await createTab(skiff, '/two?b')
  let buoy = await skiff.bar()
  await dragBy(buoy, '#buoy-main', 300, -200)
  const shared = await pillBox(buoy)
  expect(shared.x).toBeGreaterThan(200)
  expect(shared.y).toBeLessThan((await buoy.evaluate(() => innerHeight)) - 150)

  await skiff.rpc('settings.set', { buoyPerSpace: true })
  await expect(buoy.locator('.buoy-pill')).toHaveCount(2)
  let pills = await pillsOf(buoy)
  expect([pills[first].rect.x, pills[first].rect.y]).toEqual([shared.x, shared.y])
  const before = pills[second].rect

  // Only the dragged pill moves.
  await dragBy(buoy, `.bx[data-key="${first}"] .bx-main`, 250, -120)
  await expect.poll(async () => (await pillsOf(buoy))[first].rect.x).toBeGreaterThan(shared.x + 100)
  pills = await pillsOf(buoy)
  expect(pills[first].rect.y).toBeLessThan(shared.y - 60)
  expect(pills[second].rect).toEqual(before)
  const moved = pills[first].rect
  // The active space's own pill moves alone too.
  await dragBy(buoy, '#buoy-main', -100, -100)
  await expect.poll(async () => (await pillsOf(buoy))[second].rect.y).toBeLessThan(before.y - 50)
  const lifted = (await pillsOf(buoy))[second].rect
  expect((await pillsOf(buoy))[first].rect).toEqual(moved)

  await skiff.restart()
  buoy = await skiff.bar()
  await expect(buoy.locator('.buoy-pill')).toHaveCount(2)
  await expect.poll(async () => (await pillsOf(buoy))[first]?.rect).toEqual(moved)
  await expect.poll(async () => { const r = (await pillsOf(buoy))[second].rect; return [r.x, r.y] }).toEqual([lifted.x, lifted.y])

  await skiff.rpc('settings.set', { buoyPerSpace: false })
  await expect(buoy.locator('.buoy-pill')).toHaveCount(1)
  const back = await pillBox(buoy)
  expect([back.x, back.y]).toEqual([shared.x, shared.y])
})

test('a click on another space\'s pill switches to it and the card grows out of that pill; the tab list opens beside the pill whose +N was pressed', async ({ skiff }) => {
  const first = (await skiff.state()).activeSpaceId
  const { deskSize } = await skiff.state()
  const total = Math.ceil(deskSize.width * 0.6 / 24) + 4
  for (let i = 0; i < total; i++) await createTab(skiff, `/many${i}`)
  const second = (await skiff.rpc('spaces.create', { name: 'Second' })).id
  await skiff.rpc('spaces.activate', { id: second })
  await createTab(skiff, '/two?b')
  const buoy = await skiff.bar()
  await skiff.rpc('settings.set', { buoyPerSpace: true })
  await expect(buoy.locator('.buoy-pill')).toHaveCount(2)
  const pills = await pillsOf(buoy)
  const more = buoy.locator(`.bx[data-key="${first}"] .bx-more`)
  await expect(more).toBeVisible()
  expect(pills[second].main).toBe(true)

  // The list opens level with its own pill, not the other one.
  await more.click()
  const list = await shellPage(skiff, '/tablist.html')
  await expect(more).toHaveAttribute('aria-expanded', 'true')
  await expect(list.locator('#tablist .row')).not.toHaveCount(0)
  const where = await skiff.app.evaluate(({ BrowserWindow }, names) => names.map((name) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith(name))?.getBounds()), ['/tablist.html', '/buoy.html'])
  const listBox = await list.locator('#tablist').boundingBox()
  const edge = { top: where[0].y + listBox.y, bottom: where[0].y + listBox.y + listBox.height }
  const pill = pills[first].rect
  const near = (value, to) => Math.abs(value - to) <= 12
  expect(near(edge.bottom, where[1].y + pill.y) || near(edge.top, where[1].y + pill.y + pill.height)).toBe(true)
  await more.click()
  await expect.poll(() => floatOpen(skiff, '/tablist.html')).toBe(false)

  // The card opens out of the pill that was clicked, which becomes the active space's; the pill left behind keeps its place.
  await buoy.emulateMedia({ reducedMotion: 'no-preference' })
  // The pill's rect at the moment the card starts to open, before any frame of the growth is drawn.
  await buoy.evaluate(() => {
    window.__start = null
    const pill = document.querySelector('#buoy')
    new MutationObserver(() => { if (!window.__start && pill.classList.contains('open')) window.__start = pill.getBoundingClientRect().toJSON() }).observe(pill, { attributes: true, attributeFilter: ['class'] })
  })
  await buoy.locator(`.bx[data-key="${first}"] .bx-main`).click()
  await expect.poll(async () => (await skiff.state()).activeSpaceId).toBe(first)
  await expect(buoy.locator('#buoy.open:not(.morphing)')).toHaveCount(1)
  await expect(buoy.locator('#buoy')).toHaveAttribute('data-key', first)
  await expect(buoy.locator('#buoy-name')).toHaveText((await skiff.state()).spaces.find((s) => s.id === first).name)
  const start = await buoy.evaluate(() => window.__start)
  expect([start.x, start.y, start.height]).toEqual([pill.x, pill.y, pill.height])
  await closeCard(buoy)
  const after = await pillsOf(buoy)
  expect([after[first].rect.x, after[first].rect.y]).toEqual([pill.x, pill.y])
  expect(after[first].main).toBe(true)
  expect([after[second].rect.x, after[second].rect.y]).toEqual([pills[second].rect.x, pills[second].rect.y])
})

test('an incognito space is on the Buoy only while it is the active space', async ({ skiff }) => {
  const ordinary = await createTab(skiff, '/ordinary')
  const home = (await skiff.state()).activeSpaceId
  const secret = await skiff.rpc('incognito.open')
  const hidden = await createTab(skiff, '/secret', { spaceId: secret.id })
  const buoy = await skiff.bar()
  await closeCard(buoy)
  await expect(icon(buoy, ordinary)).toHaveCount(1)
  await expect(icon(buoy, hidden)).toHaveCount(1)
  expect((await skiff.state()).activeSpaceId).toBe(secret.id)

  await icon(buoy, ordinary).click()
  await expect.poll(async () => (await skiff.state()).activeSpaceId).toBe(home)
  await expect(icon(buoy, hidden)).toHaveCount(0)
  await expect(icon(buoy, ordinary)).toHaveCount(1)
  const kept = await skiff.state()
  expect(kept.spaces.some((s) => s.id === secret.id && s.incognito)).toBe(true)
  expect(kept.tabs.some((t) => t.id === hidden)).toBe(true)

  const card = await skiff.card()
  await expect(card.locator('#list')).toBeVisible()
  await expect(card.locator(`[data-tab-id="${hidden}"]`)).toHaveCount(0)
  await closeCard(card)

  const again = await skiff.rpc('incognito.toggle')
  expect(again.id).toBe(secret.id)
  await expect.poll(async () => (await skiff.state()).activeSpaceId).toBe(secret.id)
  await closeCard(buoy)
  await expect(icon(buoy, hidden)).toHaveCount(1)
  await skiff.rpc('spaces.activate', { id: home })
  await expect(icon(buoy, hidden)).toHaveCount(0)

  await skiff.rpc('settings.set', { buoyPerSpace: true })
  const spaces = (await skiff.state()).spaces
  const plain = spaces.filter((s) => !s.incognito).length
  expect(plain).toBeLessThan(spaces.length)
  await expect(buoy.locator('.buoy-pill')).toHaveCount(plain)
  await expect(buoy.locator(`.bx[data-key="${secret.id}"]`)).toHaveCount(0)
})

test('an agent asking to take over a tab bounces its Buoy icon, shows the ? badge and request-first label, settles on hover, stays out of +N, adapts direction, and stops when answered', async ({ skiff }) => {
  const space = (await skiff.state()).activeSpaceId
  const user = await createTab(skiff, '/one?ask')
  await createTab(skiff, '/two?other')
  const buoy = await skiff.bar()
  await buoy.emulateMedia({ reducedMotion: 'no-preference' })
  const tab = icon(buoy, user)
  await expect(tab).toBeVisible()
  const restY = (await tab.boundingBox()).y

  const asking = skiff.http('agent.requestTab', { id: user, agent: 'Claude' })
  await expect(tab).toHaveAttribute('data-agent-state', 'asking')
  await expect(tab).toHaveClass(/agent-tab/)
  await expect(tab.locator('.buoy-ask')).toHaveText('?')
  await expect(tab).toHaveAttribute('data-tip', /^Claude wants this tab: /)
  await expect(tab).toHaveAttribute('title', /^Claude wants this tab: /)
  await expect(tab).toHaveCSS('animation-name', 'buoy-bounce')
  // Verify the bounce physically lifts the icon above its resting slot and keeps its leap in the float hit region.
  const liftedY = await tab.evaluate((el) => {
    const a = el.getAnimations().find((x) => x.animationName === 'buoy-bounce')
    a.pause()
    a.currentTime = 270
    const y = el.getBoundingClientRect().y
    a.play()
    return y
  })
  expect(liftedY).toBeLessThan(restY - 8)
  const pill = await pillBox(buoy)
  const hitWithAsk = await buoyHit(skiff)
  expect(hitWithAsk.length).toBe(2)
  expect(hitWithAsk[1].y).toBeLessThan(pill.y)

  // Hover settles the icon back to rest and shows the request-first tooltip with hideEars on; moving away resumes the bounce.
  await skiff.rpc('settings.set', { hideEars: true })
  await tab.hover()
  await expect(tab).toHaveClass(/settled/)
  await expect(tab).toHaveCSS('animation-name', 'none')
  await expect(buoy.locator('#buoy-tip.on')).toContainText('Claude wants this tab:')
  await buoy.mouse.move(2, 2)
  await expect(tab).not.toHaveClass(/settled/)
  await expect(tab).toHaveCSS('animation-name', 'buoy-bounce')
  await skiff.rpc('settings.set', { hideEars: false })

  // Reduced motion disables the bounce while keeping the non-color ? badge and dropping the extra hit box.
  await buoy.emulateMedia({ reducedMotion: 'reduce' })
  await expect(tab).toHaveCSS('animation-name', 'none')
  await expect(tab.locator('.buoy-ask')).toBeVisible()
  await expect.poll(async () => (await buoyHit(skiff)).length).toBe(1)
  await buoy.emulateMedia({ reducedMotion: 'no-preference' })
  await expect(tab).toHaveCSS('animation-name', 'buoy-bounce')

  // Bounce direction follows the pill's placement and orientation away from the desk edge.
  const vec = () => buoy.locator('#buoy').evaluate((el) => [getComputedStyle(el).getPropertyValue('--bounce-x').trim(), getComputedStyle(el).getPropertyValue('--bounce-y').trim()])
  expect(await vec()).toEqual(['0px', '-11px'])
  const desk = await buoy.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  await dragBy(buoy, '#buoy-main', 0, -(desk.height - 60))
  await expect(buoy.locator('#buoy.top-half')).toHaveCount(1)
  expect(await vec()).toEqual(['0px', '11px'])
  await skiff.rpc('settings.set', { buoyOrientation: 'vertical' })
  await expect(buoy.locator('#buoy.vertical')).toHaveCount(1)
  expect(await vec()).toEqual(['11px', '0px'])
  await dragBy(buoy, '#buoy-main', desk.width - 60, 0)
  await expect(buoy.locator('#buoy.vertical.right-half')).toHaveCount(1)
  expect(await vec()).toEqual(['-11px', '0px'])
  await skiff.rpc('settings.set', { buoyOrientation: 'horizontal' })
  await expect(buoy.locator('#buoy.vertical')).toHaveCount(0)

  // Clicking the asking icon activates the tab; even as the active tab it stays asking and bouncing.
  await tab.click()
  await expect.poll(async () => (await skiff.state()).activeTabBySpace[space]).toBe(user)
  await buoy.mouse.move(2, 2)
  await expect(tab).toHaveClass(/current/)
  await expect(tab).toHaveAttribute('data-agent-state', 'asking')
  await expect(tab.locator('.buoy-ask')).toBeVisible()
  await expect(tab).toHaveCSS('animation-name', 'buoy-bounce')

  // Even when many tabs overflow into +N, an asking tab never folds away.
  const { deskSize } = await skiff.state()
  const total = Math.ceil(deskSize.width * 0.6 / 24) + 4
  const extra = []
  for (let i = 0; i < total; i++) extra.push(await createTab(skiff, `/many-ask-${i}`))
  await skiff.rpc('tabs.activate', { id: extra[0] })
  await expect(buoy.locator('#buoy-more')).toBeVisible()
  await expect(tab).toBeVisible()

  // Answering the request stops the bounce and clears the badge and extra hit box immediately.
  await skiff.rpc('agent.answerTab', { id: user, allow: false })
  await expect(asking).resolves.toMatchObject({ ok: true, result: { allowed: false } })
  await expect(tab).not.toHaveAttribute('data-agent-state', 'asking')
  await expect(tab.locator('.buoy-ask')).toHaveCount(0)
  await expect(tab).toHaveCSS('animation-name', 'none')
  await expect.poll(async () => (await buoyHit(skiff)).length).toBe(1)
})
