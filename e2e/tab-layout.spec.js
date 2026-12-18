'use strict'
const fs = require('node:fs')
const { test, expect } = require('./fixtures')
const { execFileSync } = require('node:child_process')

test.use({ fixtureOptions: { componentConsent: 1 } })

// Every attached view of the desk window, back to front: pages, frames (their tab id) and the rest.
const children = (skiff) => skiff.onDesk((win) => win.contentView.children.map((view) => {
  const url = view.webContents?.getURL() ?? ''
  const kind = url.startsWith('http') ? 'page' : url.includes('frame.html') ? 'frame' : 'other'
  return { kind, name: kind === 'page' ? new URL(url).pathname : kind === 'frame' ? new URL(url).searchParams.get('tab') : '', ...view.getBounds() }
}))
const views = async (skiff) => (await children(skiff)).filter((c) => c.kind === 'page').map(({ name, ...bounds }) => ({ path: name, ...bounds }))
const byPath = async (skiff) => Object.fromEntries((await views(skiff)).map(({ path, x, y, width, height }) => [path, { x, y, width, height }]))
// The desk inside its 2px edge, below the frame top.
const areaOf = async (skiff) => {
  const { deskSize, deskTop } = await skiff.state()
  return { x: 2, y: 2 + deskTop, width: Math.round(deskSize.width - 4), height: Math.round(deskSize.height - 4) - deskTop, top: deskTop }
}
const frameOf = (skiff, id) => skiff.app.context().pages().find((p) => p.url().endsWith(`/frame.html?tab=${id}`))
const rectOf = (t) => ({ x: t.desk.x, y: t.desk.y, width: t.desk.width, height: t.desk.height })
const tabs = async (skiff) => (await skiff.state()).tabs.filter((t) => t.desk && !t.desk.hidden)

// SKIFF_LAYOUT_SHOTS=<dir> also saves a composited X11 frame of each step there.
async function grab(skiff, mode, scheme = 'light') {
  const dir = process.env.SKIFF_LAYOUT_SHOTS
  if (!dir || !process.env.DISPLAY) return
  // Without a compositor the full-desk transparent floats grab as opaque black, so they are hidden for the grab.
  const floats = (hide) => skiff.app.evaluate(({ BrowserWindow }, hide) => {
    for (const w of BrowserWindow.getAllWindows().filter((x) => !x.webContents.getURL().endsWith('/index.html'))) hide ? w.hide() : w.showInactive()
  }, hide)
  const bounds = await skiff.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/index.html')).getContentBounds())
  for (const page of skiff.app.context().pages().filter((p) => /\/(index|frame)\.html/.test(p.url()))) await page.emulateMedia({ colorScheme: scheme })
  // The X pointer rests mid-screen and would light a resize edge; park it over a page.
  execFileSync('python3', [`${__dirname}/native-pointer.py`, JSON.stringify({ x: bounds.x + 200, y: bounds.y + 600 })], { timeout: 10000 })
  await floats(true)
  await new Promise((resolve) => setTimeout(resolve, 800))
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'x11grab', '-video_size', `${bounds.width}x${bounds.height}`, '-i', `${process.env.DISPLAY}+${bounds.x},${bounds.y}`, '-frames:v', '1', '-threads', '1', '-y', `${dir}/${mode}.png`], { timeout: 10000 })
  await floats(false)
  for (const page of skiff.app.context().pages().filter((p) => /\/(index|frame)\.html/.test(p.url()))) await page.emulateMedia({ colorScheme: 'light' })
}

test('the Tab layout setting is free or full, full arranges without touching own rects, and free brings them back', async ({ skiff }) => {
  const created = []
  for (const name of ['one', 'two', 'three']) created.push(await skiff.rpc('tabs.create', { url: `${skiff.origin}/${name}` }))
  await expect.poll(async () => (await views(skiff)).length).toBe(3)
  const own = Object.fromEntries((await tabs(skiff)).map((t) => [t.id, rectOf(t)]))
  const catalog = await skiff.rpc('settings.catalog', { quickPanel: true, owner: 'core' })
  expect(catalog.find((entry) => entry.id === 'tabLayout')).toMatchObject({ value: 'free', title: 'Tab layout', enum: ['free', 'full', 'nest', 'dolls'], default: 'dolls' })
  for (const gone of ['sections', 'split', 'grid', 'main-stack', 'spiral', 'cascade']) await expect(skiff.rpc('settings.set', { tabLayout: gone })).rejects.toThrow()

  await expect.poll(async () => JSON.stringify((await views(skiff)).map((v) => v.path).sort())).toBe(JSON.stringify(['/one', '/three', '/two']))
  for (const t of await tabs(skiff)) expect((await byPath(skiff))[new URL(t.url).pathname]).toEqual(own[t.id])
  await grab(skiff, '00-free')

  await skiff.rpc('settings.set', { tabLayout: 'full' })
  const area = await areaOf(skiff)
  const whole = { x: area.x, y: area.y, width: area.width, height: area.height }
  await expect.poll(() => byPath(skiff)).toEqual({ '/three': whole })
  expect((await tabs(skiff)).map(rectOf)).toEqual([whole, whole, whole])
  // Unrelated windows are not split, so each keeps its frame (for its ear) and no tiled ring.
  for (const t of created) await expect.poll(() => frameOf(skiff, t.id)?.evaluate(() => document.documentElement.classList.contains('tiled'))).toBe(false)
  await grab(skiff, '01-full-two-tabs')

  // A drag in Full snaps back, and the saved rect is untouched.
  await skiff.rpc('desk.place', { id: created[0].id, x: 300, y: 300, width: 400, height: 300 })
  await expect.poll(() => byPath(skiff)).toEqual({ '/one': whole })
  await skiff.rpc('settings.set', { tabLayout: 'free' })
  await expect.poll(async () => JSON.stringify((await tabs(skiff)).map(rectOf))).toBe(JSON.stringify(created.map((t) => own[t.id])))
})

test('in the full layout a tab opened from a page splits that page, a tab made another way takes the whole area, and a split group rises together', async ({ skiff }) => {
  test.setTimeout(90_000)
  await skiff.rpc('settings.set', { tabLayout: 'full' })
  const other = await skiff.rpc('tabs.create', { url: `${skiff.origin}/other` })
  const one = await skiff.rpc('tabs.create', { url: `${skiff.origin}/one` })
  const area = await areaOf(skiff)
  const whole = { x: area.x, y: area.y, width: area.width, height: area.height }
  await expect.poll(() => byPath(skiff)).toEqual({ '/one': whole })
  // The base page under the pages paints the 2px edge in the active space's colour while a window is shown in Full.
  const base = skiff.app.context().pages().find((p) => p.url().endsWith('/index.html'))
  const st = await skiff.state()
  const [r, g, bl] = st.spaces.find((sp) => sp.id === st.activeSpaceId).color.match(/[0-9a-f]{2}/gi).map((h) => parseInt(h, 16))
  await expect(base.locator('html.layer.edged')).toHaveCount(1)
  expect(await base.evaluate(() => getComputedStyle(document.body, '::after').boxShadow)).toContain(`rgb(${r}, ${g}, ${bl})`)
  const tabOf = async (path) => (await skiff.state()).tabs.find((t) => t.url.endsWith(path))
  const rightOf = (a, b) => b.x === a.x + a.width + 1 && b.y === a.y && b.height === a.height
  const below = (a, b) => b.x === a.x && b.width === a.width && b.y === a.y + a.height + area.top + 1

  // A link in the page opens a tab beside it: side by side, 1px apart, filling the area.
  await (await skiff.page('/one')).locator('a[target=_blank]').click()
  await expect.poll(async () => { const b = await byPath(skiff); return b['/next/one'] && rightOf(b['/one'], b['/next/one']) }).toBe(true)
  let b = await byPath(skiff)
  expect(b['/one']).toMatchObject({ x: area.x, y: area.y, height: area.height })
  expect(b['/next/one'].x + b['/next/one'].width).toBe(area.x + area.width)
  expect(b['/one'].width + 1 + b['/next/one'].width).toBe(area.width)
  expect(b['/other']).toBeUndefined()
  expect((await tabOf('/next/one')).parentId).toBe(one.id)
  await grab(skiff, '02-one-link')

  // A link in the new tab splits that tab's cell, across its longer side.
  await (await skiff.page('/next/one')).locator('a[target=_blank]').click()
  await expect.poll(async () => { const c = await byPath(skiff); return c['/next/next/one'] && below(c['/next/one'], c['/next/next/one']) }).toBe(true)
  b = await byPath(skiff)
  expect(b['/one']).toMatchObject({ x: area.x, y: area.y, height: area.height })
  expect(b['/next/one']).toMatchObject({ x: b['/one'].x + b['/one'].width + 1, y: area.y })
  expect(b['/next/next/one'].y + b['/next/next/one'].height).toBe(area.y + area.height)
  await grab(skiff, '03-link-from-child')

  // A tab made another way covers the whole area, over everything, detaching covered pages behind it.
  const fresh = await skiff.rpc('tabs.create', { url: `${skiff.origin}/fresh` })
  await expect.poll(() => byPath(skiff)).toEqual({ '/fresh': whole })
  expect((await tabOf('/fresh')).parentId).toBeUndefined()

  // Activating a split window brings its whole group above the unrelated tab, the raised window on top.
  const child = await tabOf('/next/one')
  await skiff.rpc('tabs.activate', { id: child.id })
  await expect.poll(async () => (await views(skiff)).map((v) => v.path)).toEqual(['/one', '/next/next/one', '/next/one'])
  await grab(skiff, '04-group-in-front-of-tab')
  await grab(skiff, '05-group-in-front-of-tab-dark', 'dark')

  // The group's frames lie under its pages and above the unrelated tabs' ears; occluded tabs keep their frames for their ears with no stacked page view behind.
  const list = await children(skiff)
  const at = (kind, name) => list.findIndex((c) => c.kind === kind && c.name === name)
  const grouped = [one.id, child.id, (await tabOf('/next/next/one')).id]
  const groupPaths = ['/one', '/next/one', '/next/next/one']
  for (const id of grouped) for (const path of groupPaths) expect(at('frame', id)).toBeLessThan(at('page', path))
  for (const id of grouped) expect(at('frame', id)).toBeGreaterThan(at('frame', fresh.id))
  expect(at('frame', fresh.id)).toBeGreaterThanOrEqual(0)
  expect(at('frame', other.id)).toBeGreaterThanOrEqual(0)
  expect(at('page', '/fresh')).toBe(-1)
  expect(at('page', '/other')).toBe(-1)
  for (const id of grouped) await expect.poll(() => frameOf(skiff, id).evaluate(() => document.documentElement.classList.contains('tiled'))).toBe(true)
  await expect.poll(() => frameOf(skiff, fresh.id).evaluate(() => document.documentElement.classList.contains('tiled'))).toBe(false)

  // Every window of the group, and the one behind it, has an ear that no page covers.
  const reachable = async (id) => {
    const ear = await frameOf(skiff, id).locator('#ear').evaluate((el) => {
      const r = el.getBoundingClientRect()
      return el.closest('html').classList.contains('earless') ? null : { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    if (!ear) return false
    const all = await children(skiff)
    const frame = all.findIndex((c) => c.kind === 'frame' && c.name === id)
    const point = { x: all[frame].x + ear.x, y: all[frame].y + ear.y }
    return !all.slice(frame + 1).some((c) => c.kind === 'page' && point.x >= c.x && point.x < c.x + c.width && point.y >= c.y && point.y < c.y + c.height)
  }
  for (const id of [...grouped, fresh.id]) await expect.poll(() => reachable(id), `ear of ${id}`).toBe(true)

  // Closing a child gives its half back.
  const grandchild = await tabOf('/next/next/one')
  await skiff.rpc('tabs.close', { id: grandchild.id })
  await expect.poll(async () => { const c = await byPath(skiff); return c['/next/next/one'] === undefined && rightOf(c['/one'], c['/next/one']) }).toBe(true)
  expect((await byPath(skiff))['/next/one'].height).toBe(area.height)
  await skiff.rpc('tabs.close', { id: child.id })
  await expect.poll(async () => (await byPath(skiff))['/one']).toEqual(whole)
  await expect.poll(() => frameOf(skiff, one.id).evaluate(() => document.documentElement.classList.contains('tiled'))).toBe(false)
  await skiff.rpc('settings.set', { tabLayout: 'free' })
  await expect(base.locator('html.layer.edged')).toHaveCount(0)
})

test('in the full layout a page keeps its half as it opens more tabs, they share the other half, and one moved to another space stays where it was', async ({ skiff }) => {
  await skiff.rpc('settings.set', { tabLayout: 'full' })
  const one = await skiff.rpc('tabs.create', { url: `${skiff.origin}/one` })
  const area = await areaOf(skiff)
  const links = async () => (await views(skiff)).filter((v) => v.path === '/next/one').map(({ path, ...r }) => r).sort((a, b) => a.y - b.y)
  const page = await skiff.page('/one')
  await page.locator('a[target=_blank]').click()
  await expect.poll(async () => (await links()).length).toBe(1)
  await expect.poll(async () => (await byPath(skiff))['/one']?.width).toBeLessThan(area.width)
  const left = (await byPath(skiff))['/one']
  expect(left).toMatchObject({ x: area.x, y: area.y, height: area.height })

  // A second link from the same page splits the other half, not the page.
  await page.locator('a[target=_blank]').click()
  await expect.poll(async () => (await links()).length).toBe(2)
  const stacked = (r) => r.length === 2 && r[0].x === left.x + left.width + 1 && r[0].y === area.y && r[1].x === r[0].x && r[1].width === r[0].width && r[1].y === r[0].y + r[0].height + area.top + 1 && r[1].y + r[1].height === area.y + area.height
  await expect.poll(async () => stacked(await links())).toBe(true)
  expect((await byPath(skiff))['/one']).toEqual(left)
  const before = await links()
  await grab(skiff, '06-two-links-from-one-page')

  // Moving the newer link to another space and following it there moves no window.
  const newer = (await skiff.state()).tabs.filter((t) => t.parentId === one.id).at(-1)
  const away = await skiff.rpc('spaces.create', { name: 'Away', color: '#2f9e5b' })
  await skiff.rpc('tabs.move', { id: newer.id, spaceId: away.id })
  await skiff.rpc('tabs.activate', { id: newer.id })
  await expect.poll(async () => (await skiff.state()).activeSpaceId).toBe(away.id)
  await expect.poll(() => links()).toEqual(before)
  expect((await byPath(skiff))['/one']).toEqual(left)
  await grab(skiff, '07-link-moved-to-another-space')
})

test('in the full layout, raising a window leaves every ear where it was; windows that are not aligned still bring the raised ear first', async ({ skiff }) => {
  const created = []
  for (const name of ['one', 'two', 'three', 'four']) created.push(await skiff.rpc('tabs.create', { url: `${skiff.origin}/agent/${name}` }))
  await expect.poll(async () => (await views(skiff)).length).toBe(4)
  const frames = {}
  for (const t of created) {
    await expect.poll(() => skiff.app.context().pages().some((p) => p.url().endsWith(`/frame.html?tab=${t.id}`))).toBe(true)
    frames[t.id] = skiff.app.context().pages().find((p) => p.url().endsWith(`/frame.html?tab=${t.id}`))
  }
  // Left to right by ear.
  const order = async () => {
    const lefts = await Promise.all(created.map(async (t) => [t.id, await frames[t.id].locator('#ear').evaluate((el) => (el.closest('html').classList.contains('earless') ? null : el.getBoundingClientRect().left))]))
    return lefts.filter(([, left]) => left !== null).sort((a, b) => a[1] - b[1]).map(([id]) => id)
  }
  const raise = async (id) => {
    await frames[id].locator('#ear').click({ position: { x: 12, y: 12 } })
    await expect.poll(async () => Object.values((await skiff.state()).activeTabBySpace)).toContain(id)
  }

  await skiff.rpc('settings.set', { tabLayout: 'full' })
  await expect.poll(async () => new Set((await views(skiff)).map((v) => JSON.stringify([v.x, v.y, v.width, v.height]))).size).toBe(1)
  await expect.poll(async () => (await order()).length).toBe(4)
  const before = await order()
  await raise(before[2])
  await expect(async () => expect(await order()).toEqual(before)).toPass()
  await raise(before[0])
  await raise(before[3])
  await expect(async () => expect(await order()).toEqual(before)).toPass()

  // Off the full layout the windows are at their own rects, and the ear of the raised one goes first again.
  await skiff.rpc('settings.set', { tabLayout: 'free' })
  await skiff.rpc('desk.place', { id: created[0].id, x: 100, y: 100, width: 500, height: 300 })
  await skiff.rpc('desk.place', { id: created[1].id, x: 110, y: 100, width: 500, height: 300 })
  await skiff.rpc('desk.place', { id: created[2].id, x: 120, y: 100, width: 500, height: 300 })
  await skiff.rpc('desk.place', { id: created[3].id, x: 130, y: 100, width: 500, height: 300 })
  await expect.poll(async () => (await order())[0]).toBe(created[3].id)
  await skiff.rpc('tabs.activate', { id: created[0].id })
  await expect.poll(async () => (await order())[0]).toBe(created[0].id)
})
