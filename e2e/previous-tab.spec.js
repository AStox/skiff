'use strict'
const { test, expect } = require('./fixtures')

test.use({ fixtureOptions: { hideEars: true } })

const icon = (buoy, id) => buoy.locator(`.buoy-tab[data-tab-id="${id}"]`)
const createTab = async (skiff, path, params = {}) => (await skiff.rpc('tabs.create', { url: `${skiff.origin}${path}`, ...params })).id
const active = async (skiff) => (await skiff.state()).activeTabId
const keyboardOn = (skiff, suffix) => skiff.app.evaluate(({ webContents }, suffix) => webContents.getAllWebContents().some((wc) => wc.getURL().endsWith(suffix) && wc.isFocused()), suffix)

test('the button beside the boat goes back to the tab you were on, names it and lights up its icon; the same button returns', async ({ skiff }) => {
  const form = await createTab(skiff, '/agent/form')
  const buoy = await skiff.bar()
  const back = buoy.locator('#buoy-back')
  await expect(icon(buoy, form)).toBeVisible()
  await expect(back).toBeHidden()

  for (const name of ['a', 'b', 'c']) await createTab(skiff, `/agent/${name}`, { activate: false })
  const mail = await createTab(skiff, '/agent/mail')
  await expect(back).toHaveAttribute('aria-label', 'Back to Agent form')
  await expect(icon(buoy, form)).toHaveClass(/previous/)
  await back.hover()
  await expect(buoy.locator('#buoy-tip')).toHaveClass(/on/)
  await expect(buoy.locator('#buoy-tip > span').first()).toHaveText('Back to Agent form')
  await expect(buoy.locator('#buoy-tip kbd')).toHaveText(['Ctrl', '`'])

  await back.click()
  await expect.poll(() => active(skiff)).toBe(form)
  await expect.poll(() => keyboardOn(skiff, '/agent/form')).toBe(true)
  await expect(icon(buoy, form)).toHaveClass(/current/)
  await expect(back).toHaveAttribute('aria-label', 'Back to Agent mail')
  await new Promise((resolve) => setTimeout(resolve, 800))
  await back.click()
  await expect.poll(() => active(skiff)).toBe(mail)

  // With nothing left to go back to it is gone.
  for (const tab of (await skiff.state()).tabs) if (tab.id !== mail) await skiff.rpc('tabs.close', { id: tab.id })
  await expect(back).toBeHidden()
})

test('Ctrl+` goes back with the keyboard on the page, and twice in a row reaches the tab before that', async ({ skiff }) => {
  const form = await createTab(skiff, '/agent/form')
  await createTab(skiff, '/agent/mail')
  const link = await createTab(skiff, '/agent/link')
  const buoy = await skiff.bar()
  await expect(icon(buoy, link)).toBeVisible()
  await skiff.shortcut('Ctrl+`')
  await skiff.shortcut('Ctrl+`')
  await expect.poll(() => active(skiff)).toBe(form)
  await expect.poll(() => keyboardOn(skiff, '/agent/form')).toBe(true)
  // Once the walk is over the button points at the tab it started from.
  await expect(buoy.locator('#buoy-back')).toHaveAttribute('aria-label', 'Back to Agent link')
})

test('a drag that starts on the button moves the pill and goes nowhere, and a column pill has the button too', async ({ skiff }) => {
  await createTab(skiff, '/agent/form')
  const mail = await createTab(skiff, '/agent/mail')
  const buoy = await skiff.bar()
  const back = buoy.locator('#buoy-back')
  await expect(back).toBeVisible()
  const from = await back.boundingBox()
  await buoy.mouse.move(from.x + 10, from.y + 10)
  await buoy.mouse.down()
  await buoy.mouse.move(from.x + 90, from.y - 120, { steps: 6 })
  await buoy.mouse.up()
  await expect.poll(async () => (await back.boundingBox()).y).toBeLessThan(from.y - 60)
  expect(await active(skiff)).toBe(mail)

  await skiff.rpc('settings.set', { buoyOrientation: 'vertical' })
  await expect(buoy.locator('#buoy.vertical')).toHaveCount(1)
  const [column, box] = [await buoy.locator('#buoy').boundingBox(), await back.boundingBox()]
  expect(box.x >= column.x && box.x + box.width <= column.x + column.width).toBe(true)
  await new Promise((resolve) => setTimeout(resolve, 200))
  await back.click()
  await expect.poll(() => active(skiff)).not.toBe(mail)
})
