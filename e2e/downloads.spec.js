'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { test, expect, shellPage } = require('./fixtures')

test('multiple simultaneous downloads complete cleanly and appear in the Layer download manager', async ({ skiff }) => {
  const dir = path.join(skiff.root, 'downloads')
  await skiff.rpc('settings.set', { downloadAskWhere: false, downloadDirectory: dir })
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/article` })
  const page = await skiff.page('/article')

  // Trigger two back-to-back blob CSV downloads and one HTTP download from the same page.
  await page.evaluate(() => {
    for (const [name, body] of [['credit-card.csv', 'date,amount\n2026-12-10,42\n'], ['chequing.csv', 'date,amount\n2026-12-10,99\n']]) {
      const url = URL.createObjectURL(new Blob([body], { type: 'text/csv' }))
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      a.click()
      a.remove()
    }
    document.getElementById('download-link').click()
  })

  await expect.poll(async () => (await skiff.rpc('downloads.list')).entries.filter((d) => d.state === 'completed').length).toBe(3)
  expect(fs.readFileSync(path.join(dir, 'credit-card.csv'), 'utf8')).toContain('2026-12-10,42')
  expect(fs.readFileSync(path.join(dir, 'chequing.csv'), 'utf8')).toContain('2026-12-10,99')
  expect(fs.readFileSync(path.join(dir, 'skiff-fixture.txt'), 'utf8')).toContain('real isolated fixture')

  // Resting Buoy shows the download indicator with the recent count and opens the Download Manager inside the card.
  const buoy = await skiff.bar()
  await expect(buoy.locator('#buoy-downloads')).toBeVisible()
  await expect(buoy.locator('#buoy-downloads')).toHaveClass(/done/)
  await expect(buoy.locator('#buoy-downloads-count')).toHaveText('3')
  await buoy.locator('#buoy-downloads').click()
  await expect(buoy.locator('#buoy')).toHaveClass(/open/)
  await expect(buoy.locator('#space-head h1')).toHaveText('Downloads')
  await expect(buoy.locator('#list .dl-row')).toHaveCount(3)
  await expect(buoy.locator('#list')).toContainText('credit-card.csv')
  await expect(buoy.locator('#list')).toContainText('chequing.csv')
  await expect(buoy.locator('#list')).toContainText('skiff-fixture.txt')

  // Filter chips narrow the list.
  await buoy.locator('#chips button[data-dl-filter="completed"]').click()
  await expect(buoy.locator('#list .dl-row')).toHaveCount(3)
  await buoy.locator('#chips button[data-dl-filter="active"]').click()
  await expect(buoy.locator('#list')).toContainText('No active downloads.')
  await buoy.locator('#chips button[data-dl-filter="all"]').click()

  // Remove one entry without deleting its file on disk, then Clear the rest.
  const firstRow = buoy.locator('#list .dl-row').filter({ hasText: 'chequing.csv' })
  await firstRow.hover()
  await firstRow.getByRole('button', { name: 'Remove chequing.csv' }).click()
  await expect(buoy.locator('#list .dl-row')).toHaveCount(2)
  expect(fs.existsSync(path.join(dir, 'chequing.csv'))).toBe(true)

  await buoy.locator('#downloads-clear').click()
  await expect(buoy.locator('#list')).toContainText('No downloads yet')
  expect(fs.existsSync(path.join(dir, 'credit-card.csv'))).toBe(true)
  await expect(buoy.locator('#buoy-downloads')).toBeHidden()
})

test('Downloads opens from the command bar and Settings Browsing exposes Ask where to save downloads', async ({ skiff }) => {
  const card = await skiff.card()
  await card.locator('#palette-input').fill('down')
  await expect(card.locator('#palette-results')).toContainText('Downloads')
  await card.locator('#palette-results li', { hasText: 'Downloads' }).click()
  await expect(card.locator('#space-head h1')).toHaveText('Downloads')

  await card.locator('#settings-toggle').click()
  await card.locator('#settings-page-browsing').click()
  const askWhere = card.locator('#setting-downloadAskWhere')
  await expect(askWhere).toBeVisible()
  await expect(askWhere).not.toBeChecked()
  await askWhere.click()
  await expect.poll(async () => (await skiff.state()).settings.downloadAskWhere).toBe(true)
})

const FILE = 'skiff-fixture.txt'
const BODY = 'A real isolated fixture download.\n'
const viewBounds = (skiff, suffix) => skiff.app.evaluate(({ BrowserWindow }, suffix) => {
  for (const window of BrowserWindow.getAllWindows()) {
    const view = window.contentView.children.find((v) => v.webContents?.getURL().endsWith(suffix))
    if (view) return view.getBounds()
  }
  return null
}, suffix)
const tabOf = async (skiff, id) => (await skiff.state()).tabs.find((tab) => tab.id === id)
const downloads = async (skiff) => (await skiff.rpc('downloads.list')).entries
const saved = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])

// Asking is on and the agent has its own tab in front; click(pattern) is the agent clicking what its snapshot lists.
async function askingAgent(skiff, route = '/article?agent') {
  const dir = path.join(skiff.root, 'downloads')
  await skiff.rpc('settings.set', { downloadAskWhere: true, downloadDirectory: dir })
  const { id } = await skiff.rpc('tabs.create', { url: `${skiff.origin}${route}`, agent: 'Claude' })
  await skiff.rpc('tabs.activate', { id })
  const click = async (pattern) => {
    const { text } = await skiff.rpc('tabs.snapshot', { tabId: id, agent: 'Claude' })
    const ref = text.split('\n').find((line) => pattern.test(line)).split(' ')[0]
    await skiff.rpc('tabs.click', { tabId: id, agent: 'Claude', ref })
  }
  return { id, dir, click }
}
const DOWNLOAD = /link "Download fixture"/

test("an agent's download asks in its tab, keeps the finished tab until answered, then archives it", async ({ skiff }) => {
  const { id, dir, click } = await askingAgent(skiff)
  await click(DOWNLOAD)

  const control = await shellPage(skiff, `/control.html?tab=${id}`)
  await expect(control.getByRole('dialog', { name: 'Claude wants to save a file' })).toBeVisible()
  await expect(control.locator('#save-title')).toHaveText('Claude wants to save a file')
  await expect(control.locator('#save-file')).toHaveText(FILE)
  await expect(control.locator('#save-file')).toHaveAttribute('title', FILE)
  await expect(control.locator('#save-here')).toHaveText('Save to downloads')
  await expect(control.locator('#save-hint')).toHaveText('Don\'t want to be asked? Turn off "Ask where to save downloads" in Settings.')

  const buoy = await skiff.bar()
  const icon = buoy.locator(`.buoy-tab[data-tab-id="${id}"]`)
  await expect(icon).toHaveAttribute('data-agent-state', 'asking')
  await expect(icon.locator('.buoy-ask')).toHaveText('?')
  await expect(icon).toHaveAttribute('data-tip', `Claude wants to save ${FILE}`)
  await expect(icon).toHaveAttribute('aria-label', /Claude asks where to save a file/)

  expect((await skiff.rpc('agent.finish', { tabId: id, agent: 'Claude' })).state).toBe('done')
  expect(await tabOf(skiff, id)).toMatchObject({ agent: 'Claude', agentState: 'done', agentSave: { filename: FILE, more: 0 } })
  await expect(icon).toHaveAttribute('data-agent-state', 'asking')
  await expect(control.locator('#bar')).toBeHidden()

  await control.locator('#save-here').click()
  await expect.poll(() => saved(dir)).toEqual([FILE])
  expect(fs.readFileSync(path.join(dir, FILE), 'utf8')).toBe(BODY)
  await expect.poll(async () => (await downloads(skiff))[0].state).toBe('completed')
  await expect.poll(() => tabOf(skiff, id)).toBeUndefined()
  expect((await skiff.state()).archive.some((tab) => tab.id === id)).toBe(true)
  await expect(icon).toHaveCount(0)
  await expect.poll(() => viewBounds(skiff, `/control.html?tab=${id}`)).toBe(null)
})

test("the save card's Settings link turns the question off; Cancel leaves no file, and the next agent download saves at once", async ({ skiff }) => {
  const { id, dir, click } = await askingAgent(skiff)
  await click(DOWNLOAD)
  const control = await shellPage(skiff, `/control.html?tab=${id}`)
  await control.locator('#save-settings').click()

  const askWhere = (await skiff.bar()).locator('#setting-downloadAskWhere')
  await expect(askWhere).toBeVisible()
  await askWhere.click()
  await expect.poll(async () => (await skiff.state()).settings.downloadAskWhere).toBe(false)

  await control.getByRole('button', { name: 'Cancel' }).click()
  await expect(control.locator('#save')).toBeHidden()
  await expect.poll(async () => (await downloads(skiff)).map((d) => d.state)).toEqual(['cancelled'])
  expect(saved(dir)).toEqual([])

  await click(DOWNLOAD)
  await expect.poll(async () => (await downloads(skiff)).map((d) => d.state)).toEqual(['completed', 'cancelled'])
  expect(fs.readFileSync(path.join(dir, FILE), 'utf8')).toBe(BODY)
  expect((await tabOf(skiff, id)).agentSave).toBeUndefined()
  await expect(control.locator('#save')).toBeHidden()
})

test('a tab the user takes over keeps the save card, over no more of the page than the card', async ({ skiff }) => {
  const { id, click } = await askingAgent(skiff)
  await click(DOWNLOAD)
  const control = await shellPage(skiff, `/control.html?tab=${id}`)
  await expect(control.locator('#save')).toBeVisible()

  await skiff.rpc('agent.takeOver', { id })
  await expect(control.locator('body')).toHaveAttribute('data-mode', 'save')
  await expect(control.locator('#save')).toBeVisible()
  await expect(control.locator('#bar')).toBeHidden()
  // The view ends where the card's box does: a press below or beside it reaches the page.
  await expect.poll(() => control.evaluate(() => innerHeight - document.getElementById('save-live').offsetHeight)).toBe(0)
  const view = await viewBounds(skiff, `/control.html?tab=${id}`)
  const page = await viewBounds(skiff, '/article?agent')
  expect(view.width).toBeLessThanOrEqual(444)
  expect(view.height).toBeLessThan(page.height)
})

test('a download a page opens a blank tab for asks on the agent tab that opened it', async ({ skiff }) => {
  const { id, dir, click } = await askingAgent(skiff, '/bank')
  const before = (await skiff.state()).tabs.length
  await click(/button "Export"/)

  await expect.poll(async () => (await tabOf(skiff, id)).agentSave?.filename).toBe(FILE)
  await expect.poll(async () => (await skiff.state()).tabs.length).toBe(before)
  await skiff.rpc('tabs.activate', { id })
  const control = await shellPage(skiff, `/control.html?tab=${id}`)
  await expect(control.locator('#save-file')).toHaveText(FILE)
  await control.locator('#save-here').click()
  await expect.poll(() => saved(dir)).toEqual([FILE])
  expect(fs.readFileSync(path.join(dir, FILE), 'utf8')).toBe(BODY)
})
