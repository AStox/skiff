'use strict'
const fs = require('node:fs')
const { test, expect } = require('./fixtures')
const { execFileSync } = require('node:child_process')

test.use({ fixtureOptions: { componentConsent: 1, hideEars: true, tabLayout: 'dolls' } })

// Every attached view of the desk window, back to front: pages by path, frames by tab id.
const children = (skiff) => skiff.onDesk((win) => win.contentView.children.map((view) => {
  const url = view.webContents?.getURL() ?? ''
  const kind = url.startsWith('http') ? 'page' : url.includes('frame.html') ? 'frame' : 'other'
  return { kind, name: kind === 'page' ? new URL(url).pathname : kind === 'frame' ? new URL(url).searchParams.get('tab') : '', ...view.getBounds() }
}))
const rect = ({ x, y, width, height }) => ({ x, y, width, height })
const pageAt = async (skiff, path) => {
  const view = (await children(skiff)).find((c) => c.kind === 'page' && c.name === path)
  return view && rect(view)
}
const frameAt = async (skiff, id) => {
  const view = (await children(skiff)).find((c) => c.kind === 'frame' && c.name === id)
  return view && rect(view)
}
const order = async (skiff) => (await children(skiff)).filter((c) => c.kind !== 'other').map((c) => `${c.kind}:${c.name}`)
const areaOf = async (skiff) => {
  const { deskSize } = await skiff.state()
  return { x: 2, y: 2, width: Math.round(deskSize.width - 4), height: Math.round(deskSize.height - 4) }
}
const tabOf = async (skiff, path) => (await skiff.state()).tabs.find((t) => new URL(t.url).pathname === path)
const inside = (a, b) => a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height
const meets = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
const grown = (r, by) => ({ x: r.x - by, y: r.y - by, width: r.width + 2 * by, height: r.height + 2 * by })
const frameOf = (skiff, id) => skiff.app.context().pages().find((p) => p.url().endsWith(`/frame.html?tab=${id}`))

// SKIFF_LAYOUT_SHOTS=<dir> also saves a composited X11 frame of each step there.
async function grab(skiff, name) {
  const dir = process.env.SKIFF_LAYOUT_SHOTS
  if (!dir || !process.env.DISPLAY) return
  const floats = (hide) => skiff.app.evaluate(({ BrowserWindow }, hide) => {
    for (const w of BrowserWindow.getAllWindows().filter((x) => !x.webContents.getURL().endsWith('/index.html'))) hide ? w.hide() : w.showInactive()
  }, hide)
  const bounds = await skiff.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/index.html')).getContentBounds())
  execFileSync('python3', [`${__dirname}/native-pointer.py`, JSON.stringify({ x: bounds.x + 4, y: bounds.y + 4 })], { timeout: 10000 })
  await floats(true)
  await new Promise((resolve) => setTimeout(resolve, 800))
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'x11grab', '-video_size', `${bounds.width}x${bounds.height}`, '-i', `${process.env.DISPLAY}+${bounds.x},${bounds.y}`, '-frames:v', '1', '-threads', '1', '-y', `${dir}/${name}.png`], { timeout: 10000 })
  await floats(false)
}

// /one, a link from it, and a link from that: /next/one and /next/next/one; /other is a page of its own behind them.
async function trail(skiff) {
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/other` })
  const one = await skiff.rpc('tabs.create', { url: `${skiff.origin}/one` })
  await (await skiff.page('/one')).locator('a[target=_blank]').click()
  await expect.poll(async () => (await tabOf(skiff, '/next/one'))?.parentId).toBe(one.id)
  await (await skiff.page('/next/one')).locator('a[target=_blank]').click()
  await expect.poll(async () => Boolean(await pageAt(skiff, '/next/next/one'))).toBe(true)
  return { one, link: await tabOf(skiff, '/next/one'), deep: await tabOf(skiff, '/next/next/one'), other: await tabOf(skiff, '/other') }
}

test('Dolls is the default layout: a link opens inside the page it came from, slightly smaller, and a click on the parent brings it back with its child in its corner', async ({ skiff }) => {
  test.setTimeout(90_000)
  const catalog = await skiff.rpc('settings.catalog', { quickPanel: true, owner: 'core' })
  expect(catalog.find((entry) => entry.id === 'tabLayout')).toMatchObject({ enum: ['free', 'full', 'nest', 'dolls'], default: 'dolls' })
  const area = await areaOf(skiff)
  const { one, link, deep, other } = await trail(skiff)

  // Each window sits inside its parent, set in from the top and left; its frame is its rim, 6px round its page.
  await expect.poll(() => pageAt(skiff, '/one')).toEqual(area)
  await expect.poll(async () => {
    const [a, b, c] = await Promise.all(['/one', '/next/one', '/next/next/one'].map((p) => pageAt(skiff, p)))
    return inside(b, a) && b.x > a.x + 14 && b.y > a.y && inside(c, b) && c.x > b.x && c.y > b.y
  }).toBe(true)
  expect(await frameAt(skiff, link.id)).toEqual(grown(await pageAt(skiff, '/next/one'), 6))
  expect(await frameAt(skiff, deep.id)).toEqual(grown(await pageAt(skiff, '/next/next/one'), 6))
  // Back to front: the occluded page behind is detached, then the page and each child's rim and page over its parent.
  const stack = await order(skiff)
  const at = (item) => stack.indexOf(item)
  expect(at('page:/other')).toBe(-1)
  expect(at(`frame:${other.id}`)).toBe(-1)
  expect(at('page:/one')).toBeLessThan(at(`frame:${link.id}`))
  expect(at(`frame:${link.id}`)).toBeLessThan(at('page:/next/one'))
  expect(at('page:/next/one')).toBeLessThan(at(`frame:${deep.id}`))
  expect(at(`frame:${deep.id}`)).toBeLessThan(at('page:/next/next/one'))
  for (const id of [link.id, deep.id]) await expect.poll(() => frameOf(skiff, id)?.evaluate(() => [...document.documentElement.classList].filter((c) => ['nested', 'rimmed', 'covered'].includes(c)).join(' '))).toBe('nested rimmed')
  // No resize grips inside a group: the layout places its windows.
  await expect.poll(() => frameOf(skiff, link.id).evaluate(() => getComputedStyle(document.getElementById('grips')).display)).toBe('none')
  await grab(skiff, '10-dolls-trail')

  // The page brought back: whole, with the child last used tucked into its bottom right corner, and the grandchild hidden under the page.
  await skiff.rpc('tabs.activate', { id: one.id })
  await expect.poll(async () => {
    const b = await frameAt(skiff, link.id)
    return b && b.x + b.width === area.x + area.width - 16 && b.y + b.height === area.y + area.height - 16 && b.width < area.width / 2
  }).toBe(true)
  expect(await pageAt(skiff, '/one')).toEqual(area)
  await expect.poll(() => pageAt(skiff, '/next/next/one')).toBeUndefined()
  expect(await frameAt(skiff, deep.id)).toBeUndefined()
  await grab(skiff, '11-dolls-parent')

  // A press on a rim goes to its window, and every window of the trail opens again.
  await frameOf(skiff, link.id).locator('#nest').click({ position: { x: 60, y: 3 } })
  await expect.poll(async () => (await skiff.state()).activeTabBySpace[link.spaceId]).toBe(link.id)
  await expect.poll(async () => {
    const [b, c] = await Promise.all([pageAt(skiff, '/next/one'), frameAt(skiff, deep.id)])
    return c.x + c.width === b.x + b.width - 16 && c.y + c.height === b.y + b.height - 16 && c.width < b.width / 2
  }).toBe(true)
  await expect.poll(() => frameOf(skiff, deep.id).evaluate(() => document.documentElement.classList.contains('covered'))).toBe(false)

  // A page with nothing opened from it fills the desk, like a browser tab.
  await skiff.rpc('tabs.activate', { id: other.id })
  await expect.poll(() => pageAt(skiff, '/other')).toEqual(area)
  await expect.poll(async () => (await order(skiff)).at(-1)).toBe('page:/other')
})

test('Nest: a link splits the window it came from, each window inside a rim of its own, and switching moves nothing', async ({ skiff }) => {
  test.setTimeout(90_000)
  await skiff.rpc('settings.set', { tabLayout: 'nest' })
  const area = await areaOf(skiff)
  const { one, link, deep } = await trail(skiff)
  const paths = ['/one', '/next/one', '/next/next/one']
  const pages = () => Promise.all(paths.map((p) => pageAt(skiff, p)))
  await expect.poll(async () => {
    const [a, b, c] = await pages()
    return [a, b, c].every((r) => inside(r, area)) && !meets(a, b) && !meets(a, c) && !meets(b, c)
  }).toBe(true)
  const [a, b, c] = await pages()
  expect({ x: a.x, y: a.y, height: a.height }).toEqual({ x: area.x, y: area.y, height: area.height })
  // The link's rim holds its own page and the window opened from it.
  const linkRim = await frameAt(skiff, link.id)
  expect(inside(b, linkRim) && inside(c, linkRim)).toBe(true)
  expect(inside(await frameAt(skiff, deep.id), linkRim)).toBe(true)
  // Nothing lies between the page and its child's rim.
  expect(a.x + a.width === linkRim.x || a.y + a.height === linkRim.y).toBe(true)
  expect(await frameAt(skiff, deep.id)).toEqual(grown(c, 6))
  // Tiled: every frame of the group under every page of it.
  const stack = await order(skiff)
  const lastFrame = Math.max(...[one.id, link.id, deep.id].map((id) => stack.indexOf(`frame:${id}`)))
  expect(lastFrame).toBeLessThan(Math.min(...paths.map((p) => stack.indexOf(`page:${p}`))))
  // A window opened from a page wears a bar of the space colour in its rim, on the side where its parent's page lies; the root page has none.
  const space = (await skiff.state()).spaces.find((s) => s.id === one.spaceId)
  const spine = (id) => frameOf(skiff, id).evaluate((color) => {
    const probe = document.body.appendChild(document.createElement('i'))
    probe.style.background = color
    const space = getComputedStyle(probe).backgroundColor
    probe.remove()
    const side = ['side-left', 'side-top'].filter((c) => document.documentElement.classList.contains(c))
    const bar = getComputedStyle(document.getElementById('nest'), '::before')
    return { side, bar: ['none', 'normal'].includes(bar.content) ? null : bar.backgroundColor, space }
  }, space.color)
  const touches = (page, rim) => (page.x + page.width === rim.x ? 'side-left' : page.y + page.height === rim.y ? 'side-top' : null)
  const linkSide = touches(a, linkRim)
  const deepSide = touches(b, await frameAt(skiff, deep.id))
  expect([linkSide, deepSide].every(Boolean)).toBe(true)
  for (const [id, side] of [[link.id, linkSide], [deep.id, deepSide]]) {
    await expect.poll(() => spine(id).then((s) => s.side)).toEqual([side])
    const got = await spine(id)
    expect(got.bar).toBe(got.space)
  }
  expect(await spine(one.id)).toMatchObject({ side: [], bar: null })
  await grab(skiff, '12-nest')

  // Switching moves nothing.
  const before = await pages()
  await skiff.rpc('tabs.activate', { id: one.id })
  await expect.poll(async () => (await skiff.state()).activeTabBySpace[one.spaceId]).toBe(one.id)
  await expect.poll(pages).toEqual(before)
  // A press on a rim goes to its window.
  await frameOf(skiff, link.id).locator('#nest').click({ position: { x: 60, y: 2 } })
  await expect.poll(async () => (await skiff.state()).activeTabBySpace[link.spaceId]).toBe(link.id)
  await expect.poll(pages).toEqual(before)

  // Back to Free: every window at its own place again.
  await skiff.rpc('settings.set', { tabLayout: 'free' })
  await expect.poll(async () => JSON.stringify(await pageAt(skiff, '/one'))).toBe(JSON.stringify(rect((await tabOf(skiff, '/one')).desk)))
})
