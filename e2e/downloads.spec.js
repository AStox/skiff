'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { test, expect } = require('./fixtures')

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
