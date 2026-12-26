'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { test, expect } = require('./fixtures')

const mainErrors = (skiff) => skiff.app.evaluate(() => {
  global.__pageWindowErrors ??= []
  if (!global.__pageWindowErrorsOn) {
    global.__pageWindowErrorsOn = true
    process.on('uncaughtException', (error) => global.__pageWindowErrors.push(String(error)))
  }
})

test('window.open with features is a real popup that keeps its opener, and target=_blank is still a tab', async ({ skiff }) => {
  const tab = await skiff.rpc('tabs.create', { url: `${skiff.origin}/opener` })
  const page = await skiff.page('/opener')
  const tabsBefore = (await skiff.state()).tabs.length

  const result = await page.evaluate((url) => {
    window.messages = []
    addEventListener('message', (e) => window.messages.push(e.data))
    const popup = window.open(url, 'auth', 'width=500,height=600')
    return { opened: popup !== null }
  }, `${skiff.origin}/popup`)
  expect(result.opened).toBe(true)

  const popup = await skiff.page('/popup')
  expect(await popup.evaluate(() => window.opener !== null && window.name)).toBe('auth')
  await popup.evaluate(() => window.opener.postMessage('signed-in', '*'))
  await expect.poll(() => page.evaluate(() => window.messages)).toEqual(['signed-in'])
  expect((await skiff.state()).tabs).toHaveLength(tabsBefore)

  expect(await page.evaluate((url) => window.open(url, '_blank') !== null, `${skiff.origin}/blank-tab`)).toBe(true)
  await expect.poll(async () => (await skiff.state()).tabs.some((t) => t.url.endsWith('/blank-tab'))).toBe(true)
  expect((await skiff.state()).tabs.find((t) => t.id === tab.id)).toBeTruthy()
})

// bank.html opens its documents as banks do: a blank window with the click, its address (or its document) after.
const statement = fs.readFileSync(path.join(__dirname, 'statement.pdf'))
const tabOf = async (skiff, id) => (await skiff.state()).tabs.find((t) => t.id === id)
// Runs `open` and returns the one tab it added.
const tabOpenedBy = async (skiff, open) => {
  const known = new Set((await skiff.state()).tabs.map((t) => t.id))
  await open()
  const added = async () => (await skiff.state()).tabs.filter((t) => !known.has(t.id))
  await expect.poll(async () => (await added()).length).toBe(1)
  return (await added())[0]
}
// The PDF viewer names the tab after the document once it has it.
const showsStatement = (skiff, id) => expect.poll(async () => (await tabOf(skiff, id))?.title, { timeout: 15_000 }).toBe('Statement of account')
const windows = (skiff) => skiff.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)

test('a window opened blank and given its address later is a tab in front, and the page and the new one keep hold of each other', async ({ skiff }) => {
  const bank = await skiff.rpc('tabs.create', { url: `${skiff.origin}/bank` })
  const page = await skiff.page('/bank')
  const before = await windows(skiff)
  const tab = await tabOpenedBy(skiff, () => page.evaluate(() => {
    window.said = []
    addEventListener('message', (e) => said.push(e.data))
    window.opened = window.open('')
  }))
  expect(tab).toMatchObject({ url: 'about:blank', spaceId: bank.spaceId, parentId: bank.id, sessionPartition: bank.sessionPartition })
  expect((await skiff.state()).activeTabId).toBe(tab.id)
  expect(await windows(skiff)).toBe(before)

  await page.evaluate((url) => { opened.location = url }, `${skiff.origin}/second`)
  const second = await skiff.page('/second')
  await second.evaluate(() => window.opener.postMessage('signed-in', '*'))
  await expect.poll(() => page.evaluate(() => said)).toEqual(['signed-in'])
  await expect.poll(async () => await tabOf(skiff, tab.id)).toMatchObject({ url: `${skiff.origin}/second`, title: 'Second fixture' })
  // Its opener may go: in a browser the tab stays.
  await skiff.rpc('tabs.close', { id: bank.id })
  expect(await second.evaluate(() => [window.opener, document.title])).toEqual([null, 'Second fixture'])
  // From here on it is a tab like any other, across a restart too.
  await skiff.restart()
  expect(await tabOf(skiff, tab.id)).toMatchObject({ url: `${skiff.origin}/second` })
})

test('PDFs a bank opens show in a tab, whatever their address, and one that only lived in its window leaves nothing dead behind', async ({ skiff }) => {
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/bank` })
  const page = await skiff.page('/bank')
  const bank = (await skiff.state()).activeTabId
  for (const [button, url] of [['#web', /\/pdf\/once$/], ['#posted', /\/pdf\/posted$/], ['#made', /^blob:http/]]) {
    await skiff.rpc('tabs.activate', { id: bank })
    const tab = await tabOpenedBy(skiff, () => page.click(button))
    await showsStatement(skiff, tab.id)
    expect((await tabOf(skiff, tab.id)).url).toMatch(url)
    expect((await skiff.state()).activeTabId).toBe(tab.id)
  }
  // The same blob: address handed to window.open at once.
  const atOnce = await tabOpenedBy(skiff, () => page.evaluate(async () => { window.open(URL.createObjectURL(await (await fetch('/pdf/made')).blob())) }))
  await showsStatement(skiff, atOnce.id)
  expect(await skiff.rpc('tabs.close', { id: atOnce.id })).toEqual({ closed: atOnce.id })
  expect((await skiff.state()).archive.map((entry) => entry.id)).not.toContain(atOnce.id)

  // A page may show a blob: of its own in its own tab; the tab keeps the address it can be opened from again.
  const own = await skiff.rpc('tabs.create', { url: `${skiff.origin}/bank?own` })
  await (await skiff.page('/bank?own')).evaluate(async () => { location.href = URL.createObjectURL(await (await fetch('/pdf/made')).blob()) })
  await showsStatement(skiff, own.id)
  expect((await tabOf(skiff, own.id)).url).toBe(`${skiff.origin}/bank?own`)

  await skiff.restart()
  const urls = (await skiff.state()).tabs.map((t) => t.url)
  expect(urls).toContain(`${skiff.origin}/bank?own`)
  expect(urls.filter((url) => !url.startsWith('http'))).toEqual([])
})

test('a window opened only for a download closes again, and one the page wrote in stays', async ({ skiff }) => {
  await skiff.rpc('settings.set', { downloadDirectory: path.join(skiff.root, 'downloads') })
  const bank = await skiff.rpc('tabs.create', { url: `${skiff.origin}/bank` })
  const page = await skiff.page('/bank')
  const finished = async () => (await skiff.rpc('downloads.list')).entries.filter((d) => d.state === 'completed').length
  for (const [i, open] of [() => page.click('#export'), () => page.evaluate(() => { window.open('/download') })].entries()) {
    await open()
    await expect.poll(finished).toBe(i + 1)
    await expect.poll(async () => (await skiff.state()).tabs.map((t) => t.id)).toEqual([bank.id])
    expect((await skiff.state()).activeTabId).toBe(bank.id)
  }
  expect((await skiff.state()).archive).toEqual([])

  const letter = await tabOpenedBy(skiff, () => page.click('#letter'))
  await expect.poll(async () => (await tabOf(skiff, letter.id)).title).toBe('Letter')
  await page.evaluate(() => { const a = opened.document.createElement('a'); a.href = '/download'; opened.document.body.append(a); a.click() })
  await expect.poll(finished).toBe(3)
  expect(await tabOf(skiff, letter.id)).toMatchObject({ url: 'about:blank', title: 'Letter' })
})

test("a window an agent's page opens is the agent's own tab in the background: it is told, can drive it and can save the PDF in it", async ({ skiff }) => {
  const downloads = path.join(skiff.root, 'downloads')
  // Asking where to save would leave an agent waiting on a dialog.
  await skiff.rpc('settings.set', { downloadDirectory: downloads, downloadAskWhere: true })
  const user = await skiff.rpc('tabs.create', { url: `${skiff.origin}/user` })
  const agent = 'omp'
  const bank = await skiff.rpc('tabs.create', { url: `${skiff.origin}/bank`, agent, thread: 'thr_fixture' })
  const press = async (name) => {
    const ref = new RegExp(`(e\\d+) button "${name}"`).exec((await skiff.rpc('tabs.snapshot', { tabId: bank.id, agent })).text)[1]
    let answer
    const tab = await tabOpenedBy(skiff, async () => { answer = await skiff.rpc('tabs.click', { tabId: bank.id, agent, ref }) })
    expect(answer.notice).toBe(`This page opened a new tab for you: ${tab.id}.`)
    expect(await tabOf(skiff, tab.id)).toMatchObject({ agent, agentThread: 'thr_fixture', agentControl: 'agent', spaceId: bank.spaceId, sessionPartition: bank.sessionPartition, desk: { hidden: true } })
    expect((await skiff.state()).activeTabId).toBe(user.id)
    return tab.id
  }
  const web = await press('Web statement')
  await showsStatement(skiff, web)
  expect(await skiff.rpc('tabs.savePage', { id: web, agent })).toEqual({ saved: true, path: path.join(downloads, 'December.pdf') })
  const posted = await press('Posted statement')
  await showsStatement(skiff, posted)
  expect(await skiff.rpc('tabs.savePage', { id: posted, agent })).toEqual({ saved: true, path: path.join(downloads, 'posted.pdf') })
  const made = await press('Made statement')
  await showsStatement(skiff, made)
  // The page has let go of the document by then.
  await expect.poll(async () => (await tabOf(skiff, bank.id)).title).toBe('Bank let go')
  for (const name of ['Statement of account.pdf', 'Statement of account (1).pdf']) expect(await skiff.rpc('tabs.savePage', { id: made, agent })).toEqual({ saved: true, path: path.join(downloads, name) })
  for (const name of fs.readdirSync(downloads)) expect(fs.readFileSync(path.join(downloads, name)).equals(statement), name).toBe(true)
  // Saving asked no server for the document again.
  expect(skiff.requests.filter((url) => url.startsWith('/pdf/'))).toEqual(['/pdf/once', '/pdf/posted', '/pdf/made'])

  const letter = await press('Letter')
  const outline = await skiff.rpc('tabs.snapshot', { tabId: letter, agent })
  expect(outline).toMatchObject({ url: 'about:blank', title: 'Letter' })
  await skiff.rpc('tabs.click', { tabId: letter, agent, ref: /(e\d+) button "Sign"/.exec(outline.text)[1] })
  expect(await skiff.rpc('tabs.read', { id: letter })).toMatchObject({ title: 'Signed', text: expect.stringContaining('Dear Ada') })
  const saved = await skiff.rpc('tabs.savePage', { id: letter, agent })
  expect(saved).toEqual({ saved: true, path: path.join(downloads, 'Signed.html') })
  expect(fs.readFileSync(saved.path, 'utf8')).toContain('Dear Ada')
  await expect(skiff.rpc('tabs.savePage', { id: user.id, agent })).rejects.toThrow('[forbidden]')
})

test("a sized popup an agent's page opens is a tracked agent tab that keeps its opener", async ({ skiff }) => {
  const user = await skiff.rpc('tabs.create', { url: `${skiff.origin}/user` })
  const agent = 'omp'
  const opener = await skiff.rpc('tabs.create', { url: `${skiff.origin}/opener`, agent, thread: 'thr_fixture' })
  const page = await skiff.page('/opener')
  await page.evaluate((url) => {
    window.messages = []
    addEventListener('message', (e) => window.messages.push(e.data))
    const btn = document.createElement('button')
    btn.textContent = 'Sign in with Google'
    btn.onclick = () => { window.open(url, 'auth', 'width=500,height=600') }
    document.body.append(btn)
  }, `${skiff.origin}/popup`)

  const windowsBefore = await windows(skiff)
  const snap = await skiff.rpc('tabs.snapshot', { tabId: opener.id, agent })
  const ref = /(e\d+) button "Sign in with Google"/.exec(snap.text)[1]
  let answer
  const popupTab = await tabOpenedBy(skiff, async () => {
    answer = await skiff.rpc('tabs.click', { tabId: opener.id, agent, ref })
  })
  expect(answer.notice).toBe(`This page opened a new tab for you: ${popupTab.id}.`)
  expect(await tabOf(skiff, popupTab.id)).toMatchObject({ agent, agentThread: 'thr_fixture', agentControl: 'agent', spaceId: opener.spaceId, sessionPartition: opener.sessionPartition, desk: { hidden: true } })
  expect((await skiff.state()).activeTabId).toBe(user.id)
  expect(await windows(skiff)).toBe(windowsBefore)

  const popup = await skiff.page('/popup')
  expect(await popup.evaluate(() => window.opener !== null && window.name)).toBe('auth')
  const popupSnap = await skiff.rpc('tabs.snapshot', { tabId: popupTab.id, agent })
  expect(popupSnap.url).toBe(`${skiff.origin}/popup`)
  await popup.evaluate(() => { window.opener.postMessage('signed-in', '*'); window.close() })
  await expect.poll(() => page.evaluate(() => window.messages)).toEqual(['signed-in'])
  await expect.poll(async () => (await skiff.state()).tabs.some((t) => t.id === popupTab.id)).toBe(false)
})

test('a PDF form is saved with what was typed into it', async ({ skiff }) => {
  const downloads = path.join(skiff.root, 'downloads')
  await skiff.rpc('settings.set', { downloadDirectory: downloads })
  const agent = 'omp'
  const { id } = await skiff.rpc('tabs.create', { url: `${skiff.origin}/pdf/form`, agent })
  await expect.poll(async () => (await tabOf(skiff, id)).title).toBe('Form')
  const save = async () => fs.readFileSync((await skiff.rpc('tabs.savePage', { id, agent })).path)
  expect((await save()).equals(fs.readFileSync(path.join(__dirname, 'form.pdf')))).toBe(true)
  // The field spans the page, which the viewer centres to the right of its sidebar. A click on a frame inside a page that is off screen can miss, so click until it is in.
  await expect(async () => {
    await skiff.rpc('tabs.click', { tabId: id, agent, x: 790, y: 180, look: false })
    await skiff.rpc('tabs.press', { tabId: id, agent, key: 'a', look: false })
    expect(/\/V ?\((\w*)\)/.exec((await save()).toString('latin1'))[1]).toMatch(/^a+$/)
  }).toPass({ timeout: 20_000 })
})

test("a window opened from an agent's tab the user took over is the user's, in front of them", async ({ skiff }) => {
  const bank = await skiff.rpc('tabs.create', { url: `${skiff.origin}/bank`, agent: 'omp' })
  await skiff.rpc('tabs.activate', { id: bank.id })
  await skiff.rpc('agent.takeOver', { id: bank.id })
  const page = await skiff.page('/bank')
  const tab = await tabOpenedBy(skiff, () => page.click('#web'))
  expect(tab.agent).toBeUndefined()
  expect((await skiff.state()).activeTabId).toBe(tab.id)
  await showsStatement(skiff, tab.id)
})

test('a page that closes itself closes its tab without errors', async ({ skiff }) => {
  await mainErrors(skiff)
  const closing = await skiff.rpc('tabs.create', { url: `${skiff.origin}/closing` })
  const other = await skiff.rpc('tabs.create', { url: `${skiff.origin}/other` })
  const page = await skiff.page('/closing')
  await page.evaluate(() => { setTimeout(() => window.close(), 0) }).catch(() => {})

  await expect.poll(async () => (await skiff.state()).tabs.some((t) => t.id === closing.id)).toBe(false)
  expect((await skiff.state()).tabs.some((t) => t.id === other.id)).toBe(true)
  // The next tab operation walks every live view; it would throw on a tab whose page is gone.
  const third = await skiff.rpc('tabs.create', { url: `${skiff.origin}/third` })
  await skiff.page('/third')
  await skiff.rpc('tabs.activate', { id: third.id })
  expect(await skiff.app.evaluate(() => global.__pageWindowErrors)).toEqual([])
})

const openTabs = async (skiff) => {
  const ids = []
  for (const name of ['one', 'two', 'three']) ids.push((await skiff.rpc('tabs.create', { url: `${skiff.origin}/${name}` })).id)
  for (const name of ['one', 'two', 'three']) await skiff.page(`/${name}`)
  return ids
}
const stillOpen = async (skiff, ids) => {
  await expect.poll(async () => (await skiff.state()).tabs.filter((t) => ids.includes(t.id)).length).toBe(ids.length)
  const state = await skiff.state()
  expect(state.archive.filter((entry) => ids.includes(entry.id))).toEqual([])
}

test('quitting keeps every open tab open, not archived', async ({ skiff }) => {
  const ids = await openTabs(skiff)
  await skiff.restart()
  await stillOpen(skiff, ids)
})

test('closing the main window keeps every open tab open, not archived', async ({ skiff }) => {
  const ids = await openTabs(skiff)
  const child = skiff.app.process()
  const exited = new Promise((resolve) => child.once('exit', resolve))
  await skiff.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/index.html'))?.close() }).catch(() => {})
  await exited
  await skiff.restart()
  await stillOpen(skiff, ids)
})
