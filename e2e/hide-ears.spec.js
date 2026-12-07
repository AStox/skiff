'use strict'
const { test, expect } = require('./fixtures')

// Every other spec starts with the ear; these start with the setting's default, which hides it.
test.use({ fixtureOptions: { hideEars: true } })

const icon = (buoy, id) => buoy.locator(`#buoy-dock .buoy-tab[data-tab-id="${id}"]`)
const createTab = async (skiff, path, params = {}) => (await skiff.rpc('tabs.create', { url: `${skiff.origin}${path}`, ...params })).id
const tabOf = async (skiff, id) => (await skiff.state()).tabs.find((t) => t.id === id)
const rectOf = async (skiff, id) => { const { x, y, width, height } = (await tabOf(skiff, id)).desk; return { x, y, width, height } }
const boxOf = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
const buoyHit = async (skiff) => (await skiff.audit()).calls.filter((c) => c.method === 'ui.showOverlay' && c.params.name === 'buoy').at(-1).params.hit

// Every child view of the desk window: pages by path, frames by tab id.
const children = (skiff) => skiff.onDesk((win) => win.contentView.children.map((view) => {
  const url = URL.canParse(view.webContents?.getURL()) ? new URL(view.webContents.getURL()) : null
  const kind = !url ? 'other' : url.protocol.startsWith('http') ? 'page' : url.pathname.endsWith('/frame.html') ? 'frame' : 'file'
  return { kind, name: kind === 'page' ? url.pathname : kind === 'frame' ? url.searchParams.get('tab') : '', ...view.getBounds() }
}))
const viewOf = async (skiff, kind, name) => { const { x, y, width, height } = (await children(skiff)).find((c) => c.kind === kind && c.name === name) || {}; return x === undefined ? null : { x, y, width, height } }
const frameOf = async (skiff, id) => {
  const at = () => skiff.app.context().pages().find((p) => p.url().endsWith(`/frame.html?tab=${id}`) && !p.isClosed())
  await expect.poll(() => Boolean(at())).toBe(true)
  return at()
}

// Mouse input to the frame view at desk points, wherever the view has moved to by each step.
const atDesk = (skiff, url, steps) => skiff.app.evaluate(async ({ webContents, BrowserWindow }, { url, steps }) => {
  const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)
  const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/index.html'))
  const view = win.contentView.children.find((v) => v.webContents === wc)
  for (const [type, x, y] of steps) {
    const content = win.getContentBounds()
    const at = view.getBounds()
    wc.sendInputEvent({ type, x: x - at.x, y: y - at.y, globalX: content.x + x, globalY: content.y + y, button: 'left', clickCount: 1, modifiers: type === 'mouseMove' ? ['leftButtonDown'] : [] })
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
}, { url, steps })
// Press at a desk point, drag in a few steps to another, and let go; the pointer stays down until drop().
const hold = async (skiff, frame, from) => {
  let at = from
  await atDesk(skiff, frame.url(), [['mouseDown', at.x, at.y]])
  return {
    to: async (p, n = 6) => {
      const start = at
      at = p
      await atDesk(skiff, frame.url(), Array.from({ length: n }, (_, i) => ['mouseMove', start.x + (p.x - start.x) * (i + 1) / n, start.y + (p.y - start.y) * (i + 1) / n]))
    },
    drop: () => atDesk(skiff, frame.url(), [['mouseUp', at.x, at.y]])
  }
}

test('with the ear hidden a frame draws no ear, and in Full a page fills its cell to the desk margin like the other sides', async ({ skiff }) => {
  const one = await createTab(skiff, '/one')
  await skiff.page('/one')
  const frame = await frameOf(skiff, one)
  const catalog = await skiff.rpc('settings.catalog', { quickPanel: true, owner: 'core' })
  expect(catalog.find((entry) => entry.id === 'hideEars')).toMatchObject({ value: true, default: true, type: 'boolean', title: 'Hide the tab above pages', section: 'tabs' })
  const st = await skiff.state()
  expect(st.settings.hideEars).toBe(true)
  expect([st.deskTop, st.deskFramed]).toEqual([0, true])
  await expect(frame.locator('html.hide-ears')).toHaveCount(1)
  await expect(frame.locator('#ear')).toBeHidden()
  await expect(frame.locator('#offer')).toBeHidden()
  // Nothing of the frame is an ear's hit rect: only its resize pieces take the pointer.
  expect(await frame.evaluate(() => JSON.parse(sentHit).length)).toBe(await frame.locator('.rz').count())

  await skiff.rpc('settings.set', { tabLayout: 'full' })
  const whole = { x: 8, y: 8, width: Math.round(st.deskSize.width - 16), height: Math.round(st.deskSize.height - 16) }
  await expect.poll(() => viewOf(skiff, 'page', '/one')).toEqual(whole)
  // The frame reaches 12px past the page on every side, the top included.
  expect(await viewOf(skiff, 'frame', one)).toEqual({ x: whole.x - 12, y: whole.y - 12, width: whole.width + 24, height: whole.height + 24 })

  // A link opened from the page splits its cell, and both pages start at the margin.
  await (await skiff.page('/one')).locator('a[target=_blank]').click()
  await expect.poll(async () => (await viewOf(skiff, 'page', '/next/one'))?.y).toBe(8)
  const left = await viewOf(skiff, 'page', '/one')
  expect(left).toMatchObject({ x: 8, y: 8, height: whole.height })
  expect(left.width).toBeLessThan(whole.width)
})

test('the setting turns from the card, and turning it off brings the ear and its room back at once, on takes them away', async ({ skiff }) => {
  const one = await createTab(skiff, '/one')
  await skiff.page('/one')
  const frame = await frameOf(skiff, one)
  await skiff.rpc('settings.set', { tabLayout: 'full' })
  await expect.poll(() => viewOf(skiff, 'page', '/one')).toMatchObject({ x: 8, y: 8 })

  const card = await skiff.card()
  await card.locator('#settings-toggle').click()
  await card.locator('#settings-page-browsing').click()
  await expect(card.locator('#setting-hideEars')).toBeChecked()
  await card.locator('#setting-hideEars').click()
  await expect.poll(async () => (await skiff.state()).settings.hideEars).toBe(false)
  await expect(frame.locator('html.hide-ears')).toHaveCount(0)
  await expect(frame.locator('#ear')).toBeVisible()
  expect((await skiff.state()).deskTop).toBe(30)
  await expect.poll(() => viewOf(skiff, 'page', '/one')).toMatchObject({ x: 8, y: 38 })
  expect((await viewOf(skiff, 'frame', one)).y).toBe(8)
  expect(await frame.evaluate(() => IN.top)).toBe(30)

  await skiff.rpc('settings.set', { hideEars: true })
  await expect(frame.locator('#ear')).toBeHidden()
  await expect.poll(() => viewOf(skiff, 'page', '/one')).toMatchObject({ x: 8, y: 8 })
  expect(await frame.evaluate(() => IN.top)).toBe(12)
})

test('in Free the straight top band moves a window, drops it on the Buoy to hide it or at the top edge to fill, and a double click on it fills; the corners still resize', async ({ skiff }) => {
  const one = await createTab(skiff, '/one')
  await skiff.page('/one')
  const frame = await frameOf(skiff, one)
  const { deskSize } = await skiff.state()
  const layouts = await skiff.rpc('desk.layouts')
  const start = { x: 300, y: 200, width: 600, height: 400 }
  await skiff.rpc('desk.place', { id: one, ...start })
  await expect.poll(() => frame.evaluate(() => mine()?.rect)).toEqual(start)
  // The band is the 12px above the page: its middle, in desk points.
  const band = (rect) => ({ x: rect.x + rect.width / 2, y: rect.y - 6 })
  expect(await frame.evaluate(() => kindOf(document.querySelector('.rz[data-edge="n"]')))).toBe('move')
  expect(await frame.evaluate(() => getComputedStyle(document.querySelector('.rz[data-edge="n"]')).cursor)).toBe('grab')

  let held = await hold(skiff, frame, band(start))
  await held.to({ x: band(start).x + 120, y: band(start).y + 80 })
  expect(await frame.evaluate(() => document.documentElement.dataset.lit || '')).toBe('')
  await held.drop()
  await expect.poll(() => rectOf(skiff, one)).toEqual({ ...start, x: start.x + 120, y: start.y + 80 })

  // A corner resizes: the top right one grows it up and to the right with its left edge and bottom staying.
  const moved = await rectOf(skiff, one)
  const corner = { x: moved.x + moved.width + 4, y: moved.y - 4 }
  held = await hold(skiff, frame, corner)
  await held.to({ x: corner.x + 40, y: corner.y - 30 })
  await held.drop()
  await expect.poll(() => rectOf(skiff, one)).toEqual({ x: moved.x, y: moved.y - 30, width: moved.width + 40, height: moved.height + 30 })

  // Let go at the top edge, outside the middle third, the window fills.
  const placed = await rectOf(skiff, one)
  held = await hold(skiff, frame, band(placed))
  await held.to({ x: deskSize.width / 6, y: deskSize.height / 2 })
  await held.to({ x: deskSize.width / 6, y: 4 })
  await held.drop()
  await expect.poll(() => rectOf(skiff, one)).toEqual(layouts.fill)

  // A double click on the band gives the old place back.
  await skiff.rpc('desk.place', { id: one, ...start })
  await expect.poll(() => frame.evaluate(() => mine()?.rect)).toEqual(start)
  const at = await frame.evaluate(() => { const r = document.querySelector('.rz[data-edge="n"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })
  await frame.mouse.dblclick(at.x, at.y)
  await expect.poll(() => rectOf(skiff, one)).toEqual(layouts.fill)
  await frame.mouse.dblclick(at.x, at.y)
  await expect.poll(() => rectOf(skiff, one)).toEqual(start)

  // Dropped on the Buoy, the window hides.
  await skiff.rpc('desk.place', { id: one, ...start })
  await expect.poll(() => frame.evaluate(() => mine()?.rect)).toEqual(start)
  const buoy = await skiff.bar()
  const pill = await boxOf(buoy.locator('#buoy'))
  held = await hold(skiff, frame, band(start))
  await held.to({ x: start.x + start.width / 2, y: deskSize.height / 2 })
  await held.to({ x: pill.x + pill.width / 2, y: pill.y + pill.height / 2 })
  await held.drop()
  await expect.poll(async () => (await tabOf(skiff, one)).desk.hidden).toBe(true)
})

test('a page resized up from a corner stops where its whole top band still shows', async ({ skiff }) => {
  const one = await createTab(skiff, '/one')
  await skiff.page('/one')
  const frame = await frameOf(skiff, one)
  const start = { x: 300, y: 200, width: 600, height: 400 }
  await skiff.rpc('desk.place', { id: one, ...start })
  await expect.poll(() => frame.evaluate(() => mine()?.rect)).toEqual(start)
  const held = await hold(skiff, frame, { x: start.x + start.width + 4, y: start.y - 4 })
  await held.to({ x: start.x + start.width + 4, y: 2 })
  await held.drop()
  await expect.poll(() => rectOf(skiff, one)).toEqual({ ...start, y: 12, height: start.y + start.height - 12 })
})

test.describe('the Buoy names the tab under the pointer', () => {
  const tipOf = (buoy) => buoy.locator('#buoy-tip')
  const two = async (skiff) => {
    const a = await createTab(skiff, '/agent/one')
    const b = await createTab(skiff, '/agent/two')
    const buoy = await skiff.bar()
    await buoy.emulateMedia({ reducedMotion: 'no-preference' })
    await expect(icon(buoy, b)).toBeVisible()
    return { a, b, buoy }
  }

  test('a label with the tab name slides out above an icon of a pill in the lower half, follows the pointer along the icons, and goes after a short grace', async ({ skiff }) => {
    const { a, b, buoy } = await two(skiff)
    const desk = await buoy.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    const tip = tipOf(buoy)
    await expect(tip).not.toHaveClass(/on/)
    // No native tooltip on a tab icon any more; the accessible name stays.
    await expect(icon(buoy, a)).not.toHaveAttribute('title')
    await expect(icon(buoy, a)).toHaveAttribute('aria-label', 'Agent one')
    await expect(buoy.locator('#buoy-more')).toHaveCount(0)

    await icon(buoy, a).hover()
    await expect(tip).toHaveClass(/on/)
    await expect(tip).toHaveText('Agent one')
    await expect.poll(async () => (await boxOf(tip)).y + (await boxOf(tip)).height).toBeLessThanOrEqual((await boxOf(buoy.locator('#buoy'))).y)
    expect(await tip.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none')
    // The slide runs toward the middle of the desk: up from a pill in the lower half.
    expect(await tip.evaluate((el) => el.style.getPropertyValue('--tip-y'))).toBe('8px')

    // The label is display only: the float's hit stays the pill.
    const pill = await boxOf(buoy.locator('#buoy'))
    const hit = await buoyHit(skiff)
    expect(hit).toHaveLength(1)
    expect(overlap(hit[0], await boxOf(tip))).toBe(false)
    expect(hit[0]).toEqual({ x: Math.round(pill.x), y: Math.round(pill.y), width: Math.round(pill.width), height: Math.round(pill.height) })

    // Along to the next icon it moves and retitles with no new slide: it never goes off in between.
    await buoy.evaluate(() => {
      const el = document.getElementById('buoy-tip')
      window.tipLog = []
      new MutationObserver(() => window.tipLog.push(el.classList.contains('on'))).observe(el, { attributes: true, attributeFilter: ['class'] })
    })
    const from = await boxOf(icon(buoy, a))
    const to = await boxOf(icon(buoy, b))
    await buoy.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await buoy.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 })
    await expect(tip).toHaveText('Agent two')
    await expect.poll(async () => { const t = await boxOf(tip); const i = await boxOf(icon(buoy, b)); return Math.abs(t.x + t.width / 2 - (i.x + i.width / 2)) }).toBeLessThanOrEqual(1)
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(await buoy.evaluate(() => window.tipLog)).not.toContain(false)
    await expect(tip).toHaveClass(/on/)

    // Off the pill it goes.
    await buoy.mouse.move(desk.width / 2, 120)
    await expect(tip).not.toHaveClass(/on/)
    await expect(tip).toBeHidden()
  })

  test('it is hidden while the card is open and while the pill is dragged', async ({ skiff }) => {
    const { a, b, buoy } = await two(skiff)
    const tip = tipOf(buoy)
    await icon(buoy, a).hover()
    await expect(tip).toHaveClass(/on/)
    await buoy.locator('#buoy-main').click()
    await expect(buoy.locator('#buoy.open:not(.morphing)')).toHaveCount(1)
    await expect(tip).not.toHaveClass(/on/)
    await buoy.keyboard.press('Escape')
    await expect(buoy.locator('#buoy.open')).toHaveCount(0)
    await expect(buoy.locator('#buoy.morphing')).toHaveCount(0)

    await icon(buoy, b).hover()
    await expect(tip).toHaveClass(/on/)
    await expect(tip).toHaveText('Agent two')
    const box = await boxOf(icon(buoy, b))
    await buoy.mouse.down()
    await buoy.mouse.move(box.x + 60, box.y - 40, { steps: 5 })
    await expect(tip).not.toHaveClass(/on/)
    await buoy.mouse.move(box.x + 100, box.y - 80, { steps: 5 })
    await expect(tip).not.toHaveClass(/on/)
    await buoy.mouse.up()
  })

  test('a column pill puts it beside the icon, a favorite and a pill of its own space get it too, and with the setting off there is none and the tooltip is back', async ({ skiff }) => {
    const fav = await createTab(skiff, '/agent/fav')
    await skiff.rpc('tabs.setFavorite', { id: fav, favorite: true })
    const { a, buoy } = await two(skiff)
    const tip = tipOf(buoy)
    await icon(buoy, fav).hover()
    await expect(tip).toHaveText('Agent fav')

    await skiff.rpc('settings.set', { buoyOrientation: 'vertical' })
    await expect(buoy.locator('#buoy.vertical')).toHaveCount(1)
    await buoy.mouse.move(400, 300)
    await expect(tip).not.toHaveClass(/on/)
    await icon(buoy, a).hover()
    await expect(tip).toHaveText('Agent one')
    // The column keeps the left edge, so the label opens to its right, level with the icon.
    await expect.poll(async () => { const t = await boxOf(tip); const p = await boxOf(buoy.locator('#buoy')); return t.x >= p.x + p.width }).toBe(true)
    await expect.poll(async () => { const t = await boxOf(tip); const i = await boxOf(icon(buoy, a)); return Math.abs(t.y + t.height / 2 - (i.y + i.height / 2)) }).toBeLessThanOrEqual(1)
    expect(await tip.evaluate((el) => el.style.getPropertyValue('--tip-x'))).toBe('-8px')
    await skiff.rpc('settings.set', { buoyOrientation: 'horizontal' })
    await expect(buoy.locator('#buoy.vertical')).toHaveCount(0)

    // With a pill for each space the other space's pill names its tabs too, the space after the name.
    const home = (await skiff.state()).activeSpaceId
    const away = (await skiff.rpc('spaces.create', { name: 'Away' })).id
    const other = await createTab(skiff, '/agent/away', { spaceId: away })
    await skiff.rpc('spaces.activate', { id: home })
    await skiff.rpc('settings.set', { buoyPerSpace: true })
    const extra = buoy.locator('.bx .buoy-tab[data-tab-id="' + other + '"]')
    await expect(extra).toBeVisible()
    await extra.hover()
    await expect(tip).toHaveClass(/on/)
    await expect(tip).toHaveText('Agent away, in Away')
    await skiff.rpc('settings.set', { buoyPerSpace: false })

    await skiff.rpc('settings.set', { hideEars: false })
    await expect(icon(buoy, a)).toHaveAttribute('title', 'Agent one')
    await buoy.mouse.move(400, 300)
    await icon(buoy, a).hover()
    await new Promise((resolve) => setTimeout(resolve, 200))
    await expect(tip).not.toHaveClass(/on/)
  })
})
