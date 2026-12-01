'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { test, expect, barReady } = require('./fixtures')

// The fast driver's model is e2e/fake-driver.js, an ACP agent configured like any other; it logs every request to driver.jsonl in the fixture root.
const fake = (skiff, delay = 0) => `FAKE_DRIVER_LOG='${path.join(skiff.root, 'driver.jsonl')}' FAKE_DRIVER_DELAY=${delay} '${process.execPath}' '${path.join(__dirname, 'fake-driver.js')}'`
const driverLog = (skiff) => {
  const file = path.join(skiff.root, 'driver.jsonl')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
}

test('tabs.do carries out a short task on the user\'s own agent: Haiku and no thinking by default, through the agent commands, answering with the result and the page', async ({ skiff }) => {
  await skiff.rpc('settings.set', { ai: { agents: [{ name: 'Fake', command: fake(skiff) }], agent: 'Fake' } })
  const tab = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent-form', agent: 'Claude' })
  const out = await skiff.http('tabs.do', { tabId: tab.id, agent: 'Claude', task: 'Put "select 1" in the query and save it' })
  expect(out.ok).toBe(true)
  const r = out.result
  expect(r).toMatchObject({ ok: true, result: 'Saved the query; the page says Saved.', turns: 2, url: skiff.origin + '/agent-form', title: 'Agent form' })
  expect(r.steps.map((s) => s.do)).toEqual(['type', 'click'])
  expect(r.text).toContain('status "Saved"')
  const page = await skiff.page('/agent-form')
  expect(await page.evaluate(() => document.getElementById('q').value)).toBe('select 1')
  // Its session was set to the recommended model and no thinking; the agent was asked nothing else and given no tools.
  const log = driverLog(skiff)
  const prompted = log.find((e) => e.method === 'session/prompt').params.sessionId
  expect(log.filter((e) => e.method === 'session/set_config_option' && e.params.sessionId === prompted).map((e) => [e.params.configId, e.params.value])).toEqual([['model', 'fake/haiku-5-5'], ['thinking', 'off']])
  expect(log.find((e) => e.method === 'session/new').params.mcpServers).toEqual([])
  console.log('tabs.do steps', JSON.stringify(r.steps), 'total', r.ms, 'model', r.modelMs)
  expect(r.steps[0].ms).toBeLessThan(400)
  expect(await skiff.rpc('driver.status')).toMatchObject({ agent: 'Fake', status: 'ready', lean: false, model: 'fake/haiku-5-5', effort: 'off', account: 'work@example.com' })

  // The choices are settings: another account and model go into the next task's session.
  await skiff.rpc('settings.set', { driver: { account: 'home@example.com', model: 'fake/opus' } })
  await page.evaluate(() => { document.getElementById('status').textContent = '' })
  expect((await skiff.http('tabs.do', { tabId: tab.id, agent: 'Claude', task: 'Save it again' })).ok).toBe(true)
  const again = driverLog(skiff).filter((e) => e.method === 'session/prompt').at(-1).params.sessionId
  expect(driverLog(skiff).filter((e) => e.method === 'session/set_config_option' && e.params.sessionId === again).map((e) => [e.params.configId, e.params.value])).toEqual([['account', 'home@example.com'], ['thinking', 'off']])
  expect((await skiff.state()).settings.driver).toEqual({ account: 'home@example.com', model: 'fake/opus' })
})

test('tabs.do stops when the user takes the tab over, and only the agent that holds the tab may hand it a task', async ({ skiff }) => {
  await skiff.rpc('settings.set', { ai: { agents: [{ name: 'Fake', command: fake(skiff, 3000) }], agent: 'Fake' } })
  const tab = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent-form', agent: 'Claude' })
  expect((await skiff.http('tabs.do', { tabId: tab.id, agent: 'Someone', task: 'x' })).error.code).toBe('forbidden')
  const running = skiff.http('tabs.do', { tabId: tab.id, agent: 'Claude', task: 'Put "select 1" in the query and save it' })
  await expect.poll(() => driverLog(skiff).filter((e) => e.method === 'session/prompt').length).toBe(2)
  await skiff.rpc('agent.takeOver', { id: tab.id })
  // The model's next turn is still running; the driver finds the user in charge at its next action, or its turn is cut.
  const out = await running
  expect(out.ok).toBe(false)
  expect(out.error.code).toBe('user_has_control')
})

test('Settings, Agents shows the fast browser driver with the agent\'s accounts, models and efforts, and saves a choice', async ({ skiff }) => {
  await skiff.rpc('settings.set', { ai: { agents: [{ name: 'Fake', command: fake(skiff) }], agent: 'Fake' } })
  const tab = await skiff.rpc('tabs.create', { url: `${skiff.origin}/reading` })
  await expect.poll(async () => (await skiff.state()).tabs.find((t) => t.id === tab.id)?.title).toBe('Fixture reading')
  await skiff.shortcut('CmdOrCtrl+T')
  const card = await barReady(skiff)
  await expect(async () => {
    if (!(await card.locator('#settings-page-agents').count())) await card.locator('#settings-toggle').click()
    await card.locator('#settings-page-agents').click({ timeout: 1000 })
    await expect(card.locator('#driver-main')).toBeVisible({ timeout: 1000 })
  }).toPass()
  await card.locator('#driver-main').click()
  await expect(card.locator('#driver-model')).toHaveValue('fake/haiku-5-5')
  await expect(card.locator('#driver-effort')).toHaveValue('off')
  await expect(card.locator('#driver-account')).toHaveValue('work@example.com')
  await expect(card.locator('#driver-summary')).toHaveText('Fake Haiku 5.5 · Off')
  await card.locator('#driver-account').selectOption('home@example.com')
  await expect.poll(async () => (await skiff.state()).settings.driver).toEqual({ account: 'home@example.com' })
  await expect(card.locator('#driver-reset')).toBeVisible()
  await card.locator('#driver-reset').click()
  await expect.poll(async () => (await skiff.state()).settings.driver).toEqual({})
})
