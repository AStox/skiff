'use strict'
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { test, expect } = require('./fixtures')
const { withStandaloneSkiff } = require('./standalone')

const FORM = '/agent-form'
const href = (skiff, route) => skiff.origin + route
// Runs in the page through the main process, so Playwright's own debugger plays no part in what the page sees.
const inPage = (skiff, route, code) => skiff.app.evaluate(({ webContents }, [url, code]) => webContents.getAllWebContents().find((w) => w.getURL() === url).executeJavaScript(code), [href(skiff, route), code])
const pageFocused = (skiff, route) => skiff.app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find((w) => w.getURL() === url).isFocused(), href(skiff, route))
const log = (skiff, route) => inPage(skiff, route, 'JSON.stringify(window.log)').then(JSON.parse)
const agent = (skiff, method, tabId, params = {}, name = 'bb') => skiff.rpc(method, { tabId, agent: name, ...params })
const refOf = async (skiff, tabId, pattern) => {
  const { text } = await agent(skiff, 'tabs.snapshot', tabId)
  const line = text.split('\n').find((l) => pattern.test(l))
  if (!line) throw new Error(`No ${pattern} in\n${text}`)
  return line.split(' ')[0]
}
// The error code of a call that must be refused; rpc rejects with "<method> [<code>]: <message>".
const refused = async (promise) => {
  const error = await promise.then(() => null, (e) => e)
  expect(error, 'the call was refused').not.toBeNull()
  return /\[(\w+)\]/.exec(error.message)?.[1]
}
// A person's click, from the X server, at a CSS point of a page: it goes to whatever view is on top there.
async function nativeClick(skiff, route, selector) {
  const rect = JSON.parse(await inPage(skiff, route, `JSON.stringify(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`))
  const geometry = await skiff.app.evaluate(({ BrowserWindow, webContents }, url) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)
    const win = BrowserWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === wc))
    return { content: win.getContentBounds(), bounds: win.contentView.children.find((v) => v.webContents === wc).getBounds() }
  }, href(skiff, route))
  const point = { x: Math.round(geometry.content.x + geometry.bounds.x + rect.x + rect.width / 2), y: Math.round(geometry.content.y + geometry.bounds.y + rect.y + rect.height / 2), click: true }
  execFileSync('python3', [path.join(__dirname, 'native-pointer.py'), JSON.stringify(point)], { timeout: 5000 })
}
// A person's keys, sent to that page alone: they reach before-input-event, as the keyboard's do.
const humanKeys = (skiff, route, text) => skiff.app.evaluate(({ webContents }, [url, text]) => {
  const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)
  for (const ch of text) { wc.sendInputEvent({ type: 'keyDown', keyCode: ch }); wc.sendInputEvent({ type: 'char', keyCode: ch }); wc.sendInputEvent({ type: 'keyUp', keyCode: ch }) }
}, [href(skiff, route), text])
const framePage = async (skiff, id) => {
  const at = (page) => !page.isClosed() && page.url().endsWith(`/frame.html?tab=${id}`)
  await expect.poll(() => skiff.app.context().pages().filter(at).length).toBeGreaterThan(0)
  return skiff.app.context().pages().find(at)
}
const control = async (skiff, id) => {
  const at = (page) => !page.isClosed() && page.url().endsWith(`/control/control.html?tab=${id}`)
  await expect.poll(() => skiff.app.context().pages().filter(at).length).toBeGreaterThan(0)
  const page = skiff.app.context().pages().find(at)
  await page.emulateMedia({ colorScheme: 'light' })
  return page
}

async function formTab(skiff, name = 'bb') {
  return skiff.rpc('tabs.create', { url: href(skiff, FORM), agent: name })
}

test('an agent clicks and types into a form in a background tab while the user keeps the keyboard in another tab', async ({ skiff }) => {
  const user = await skiff.rpc('tabs.create', { url: href(skiff, '/article') })
  await skiff.page('/article')
  await inPage(skiff, '/article', 'document.querySelector("input").focus()')
  await skiff.rpc('ui.focusPage')
  await expect.poll(() => pageFocused(skiff, '/article')).toBe(true)
  const before = await skiff.state()

  const tab = await formTab(skiff)
  await expect.poll(() => inPage(skiff, FORM, 'document.readyState').catch(() => '')).toBe('complete')
  const query = await refOf(skiff, tab.id, /textbox "Query"/)
  await agent(skiff, 'tabs.type', tab.id, { ref: query, text: 'select 1' })
  await agent(skiff, 'tabs.press', tab.id, { key: 'Meta+Enter' })
  await agent(skiff, 'tabs.click', tab.id, { ref: await refOf(skiff, tab.id, /button "Run Query"/) })
  await expect.poll(() => inPage(skiff, FORM, 'document.getElementById("out").textContent')).toBe('RAN: select 1')
  expect(await inPage(skiff, FORM, 'document.getElementById("q").value')).toBe('select 1')
  const seen = await log(skiff, FORM)
  expect(seen.keys).toContain('Meta+Enter')
  expect(seen.clicks).toEqual([{ target: 'run', trusted: true }])

  // The user's tab never lost the keyboard, and the agent's tab never took it or the active tab.
  expect(await pageFocused(skiff, '/article')).toBe(true)
  expect(await pageFocused(skiff, FORM)).toBe(false)
  await humanKeys(skiff, '/article', 'h')
  await expect.poll(() => inPage(skiff, '/article', 'document.querySelector("input").value')).toBe('h')
  const after = await skiff.state()
  expect([after.activeSpaceId, after.activeTabBySpace]).toEqual([before.activeSpaceId, before.activeTabBySpace])
  expect(after.tabs.find((t) => t.id === tab.id)).toMatchObject({ agent: 'bb', agentState: 'working' })
  expect(after.tabs.find((t) => t.id === user.id).agent).toBeUndefined()

  // A page is a picture and a scroll position too, from the same tab.
  const shot = await agent(skiff, 'tabs.screenshot', tab.id)
  expect(shot).toMatchObject({ mime: 'image/jpeg', width: 1280 })
  expect(Buffer.from(shot.data, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8')
  await agent(skiff, 'tabs.wait', tab.id, { text: 'RAN: select 1', timeout: 2000 })
  expect(await refused(agent(skiff, 'tabs.wait', tab.id, { text: 'never there', timeout: 300 }))).toBe('timeout')
  await agent(skiff, 'tabs.type', tab.id, { ref: query, text: 'x', clear: true })
  expect(await inPage(skiff, FORM, 'document.getElementById("q").value')).toBe('x')
})

test('an agent drives only a tab it opened or was handed, for the owner CLI and for a scoped MCP grant alike', async ({ skiff }) => {
  const user = await skiff.rpc('tabs.create', { url: href(skiff, FORM) })
  await skiff.page(FORM)
  const mine = await formTab(skiff, 'omp')
  await expect.poll(() => skiff.state().then((s) => s.tabs.find((t) => t.id === mine.id).title)).toBe('Agent form')

  // Not the user's tab, not another agent's, not a name left out.
  expect(await refused(agent(skiff, 'tabs.snapshot', user.id))).toBe('forbidden')
  expect(await refused(agent(skiff, 'tabs.snapshot', mine.id, {}, 'bb'))).toBe('forbidden')
  expect(await refused(skiff.rpc('tabs.snapshot', { tabId: mine.id }))).toBe('bad_params')
  expect(await refused(skiff.rpc('tabs.click', { tabId: mine.id, x: 5, y: 5 }))).toBe('bad_params')
  expect((await agent(skiff, 'tabs.snapshot', mine.id, {}, 'omp')).refs).toBeGreaterThan(0)

  // Handing a tab over is the user's command; the agent then drives it, and it is saved as the user's own.
  await skiff.rpc('tabs.handToAgent', { id: user.id, agent: 'bb' })
  expect(await skiff.state().then((s) => s.tabs.find((t) => t.id === user.id))).toMatchObject({ agent: 'bb', agentState: 'idle', agentControl: 'agent' })
  expect((await agent(skiff, 'tabs.snapshot', user.id)).refs).toBeGreaterThan(0)

  // A scoped grant is its own agent: it cannot name another, opens agent tabs, and drives only those.
  const space = (await skiff.state()).activeSpaceId
  const grant = await skiff.rpc('grants.issue', { owner: 'Scoped', spaceIds: [space], read: true, mutate: true })
  const mcp = async (method, params) => {
    const api = skiff.api()
    const response = await fetch(`http://127.0.0.1:${api.port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    return response.json()
  }
  const listed = (await mcp('tools/list', {})).result.tools
  const names = listed.map((t) => t.name)
  for (const tool of ['browser_snapshot', 'browser_click', 'browser_type', 'browser_upload', 'browser_press', 'browser_scroll', 'browser_screenshot', 'browser_wait', 'browser_request_tab', 'browser_finish']) expect(names).toContain(tool)
  expect(listed.find((t) => t.name === 'browser_click').inputSchema.properties.agent).toBeUndefined()
  const opened = JSON.parse((await mcp('tools/call', { name: 'browser_open_tab', arguments: { url: href(skiff, FORM) } })).result.content[0].text)
  expect(opened).toMatchObject({ agent: 'Scoped', agentState: 'working' })
  const call = async (name, args) => (await mcp('tools/call', { name, arguments: args })).result
  expect((await call('browser_snapshot', { tabId: opened.id })).isError).toBeUndefined()
  const other = await call('browser_snapshot', { tabId: user.id })
  expect(other.isError).toBe(true)
  expect(other.content[0].text).toContain("not Scoped's")
  const picture = await call('browser_screenshot', { tabId: opened.id })
  expect(picture.content.map((c) => c.type)).toEqual(['image', 'text'])
})

test('a call on a tab another debugger holds is refused with devtools_attached, and works once it lets go', async ({ skiff }) => {
  await skiff.rpc('settings.set', { agentAutoArchive: false })
  const tab = await formTab(skiff)
  const holder = (action) => skiff.app.evaluate(({ webContents }, [url, action]) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)
    if (action === 'attach') wc.debugger.attach('1.3')
    else wc.debugger.detach()
  }, [href(skiff, FORM), action])
  await expect.poll(() => skiff.app.evaluate(({ webContents }, url) => webContents.getAllWebContents().some((w) => w.getURL() === url && !w.isLoading()), href(skiff, FORM))).toBe(true)
  // Opening the tab already attached the agent's own channel (it answered with the outline); agent.finish releases it, so another debugger can come first.
  await agent(skiff, 'agent.finish', tab.id)
  await holder('attach')
  expect(await refused(agent(skiff, 'tabs.snapshot', tab.id))).toBe('devtools_attached')
  await holder('detach')
  expect((await agent(skiff, 'tabs.snapshot', tab.id)).refs).toBeGreaterThan(0)
})

test('an agent asks for a tab: Allow hands it over, Deny refuses, and the call resolves with the answer', async ({ skiff }) => {
  const user = await skiff.rpc('tabs.create', { url: href(skiff, FORM) })
  await skiff.page(FORM)
  const ask = () => skiff.http('agent.requestTab', { id: user.id, agent: 'bb' })

  const denied = ask()
  await expect.poll(() => skiff.state().then((s) => s.tabs.find((t) => t.id === user.id).agentRequest)).toEqual({ agent: 'bb' })
  // The strip is on the tab itself: only its top is a view over the page, with the two answers.
  const strip = await control(skiff, user.id)
  await expect(strip.locator('#text')).toHaveText('bb wants to use this tab')
  await expect(strip.locator('#actions button')).toHaveText(['Deny', 'Allow'])
  expect(await refused(agent(skiff, 'tabs.snapshot', user.id))).toBe('forbidden')
  await strip.getByRole('button', { name: 'Deny' }).click()
  expect(await denied).toMatchObject({ ok: true, result: { allowed: false, agent: 'bb' } })
  expect(await skiff.state().then((s) => s.tabs.find((t) => t.id === user.id))).not.toHaveProperty('agent')
  expect(await refused(agent(skiff, 'tabs.snapshot', user.id))).toBe('forbidden')

  const allowed = ask()
  await expect.poll(() => skiff.state().then((s) => s.tabs.find((t) => t.id === user.id).agentRequest)).toEqual({ agent: 'bb' })
  await (await control(skiff, user.id)).getByRole('button', { name: 'Allow' }).click()
  expect(await allowed).toMatchObject({ ok: true, result: { allowed: true, agent: 'bb' } })
  expect(await skiff.state().then((s) => s.tabs.find((t) => t.id === user.id))).toMatchObject({ agent: 'bb', agentState: 'idle' })
  expect((await agent(skiff, 'tabs.snapshot', user.id)).refs).toBeGreaterThan(0)
  // Asking again for a tab it has answers at once; a command answers for the user too.
  expect((await ask()).result).toMatchObject({ allowed: true })
  await skiff.rpc('tabs.handToAgent', { id: user.id, agent: 'omp' })
  const pending = skiff.http('agent.requestTab', { id: user.id, agent: 'bb' })
  await expect.poll(() => skiff.state().then((s) => s.tabs.find((t) => t.id === user.id).agentRequest)).toEqual({ agent: 'bb' })
  await skiff.rpc('agent.answerTab', { id: user.id, allow: false })
  expect((await pending).result).toMatchObject({ allowed: false })
})

test('while an agent works its page is locked: a person\'s clicks and keys are swallowed, Take over refuses the agent, Give back returns it', async ({ skiff }) => {
  const user = await skiff.rpc('tabs.create', { url: href(skiff, '/article') })
  await skiff.page('/article')
  const tab = await formTab(skiff)
  await expect.poll(() => inPage(skiff, FORM, 'document.readyState').catch(() => '')).toBe('complete')
  const query = await refOf(skiff, tab.id, /textbox "Query"/)
  const run = await refOf(skiff, tab.id, /button "Run Query"/)
  // Look at it: the tab shows like any tab, with the control layer over its page.
  await skiff.rpc('tabs.activate', { id: tab.id })
  const layer = await control(skiff, tab.id)
  await expect(layer.locator('body')).toHaveAttribute('data-mode', 'lock')
  // In the desk the frame's rail names the agent and offers Take over; the layer over the page draws no bar or rim of its own.
  await expect(layer.locator('#bar')).toBeHidden()
  await expect(layer.locator('#rim')).toBeHidden()
  const frame = await framePage(skiff, tab.id)
  await expect(frame.locator('#rail-label')).toContainText('bb')
  await agent(skiff, 'tabs.click', tab.id, { ref: query })

  // A real click from the X server lands on the layer, and keys sent to the page are dropped before it sees them.
  await nativeClick(skiff, FORM, '#run')
  await humanKeys(skiff, FORM, 'zz')
  await agent(skiff, 'tabs.type', tab.id, { ref: query, text: 'ok' })
  await skiff.shell.waitForTimeout(300)
  const swallowed = await log(skiff, FORM)
  expect(swallowed.clicks.filter((c) => c.target === 'run')).toEqual([])
  expect(swallowed.keys).not.toContain('z')
  expect(await inPage(skiff, FORM, 'document.getElementById("q").value')).toBe('ok')
  // The agent's own key press passes the same guard.
  await agent(skiff, 'tabs.press', tab.id, { key: 'Enter' })
  await expect.poll(async () => (await log(skiff, FORM)).keys).toContain('Enter')

  // Take over: the layer goes, the agent is refused with a code it can act on, and the user's click lands.
  await frame.locator('#rail-take').click()
  await expect.poll(() => skiff.state().then((s) => s.tabs.find((t) => t.id === tab.id).agentControl)).toBe('user')
  await expect.poll(() => layer.isClosed()).toBe(true)
  await expect(frame.locator('#rail-label')).toContainText('paused')
  expect(await refused(agent(skiff, 'tabs.click', tab.id, { ref: run }))).toBe('user_has_control')
  expect(await refused(agent(skiff, 'tabs.type', tab.id, { ref: query, text: 'no' }))).toBe('user_has_control')
  await nativeClick(skiff, FORM, '#run')
  await expect.poll(async () => (await log(skiff, FORM)).clicks.filter((c) => c.target === 'run').length).toBe(1)
  await expect.poll(() => inPage(skiff, FORM, 'document.getElementById("out").textContent')).toBe('RAN: ok')
  await humanKeys(skiff, FORM, 'q')
  await expect.poll(async () => (await log(skiff, FORM)).keys).toContain('q')
  expect((await skiff.state()).tabs.find((t) => t.id === user.id).agent).toBeUndefined()

  // Give back: the agent works again, and the layer comes back with its next call.
  await frame.locator('#rail-take').click()
  await expect.poll(() => skiff.state().then((s) => s.tabs.find((t) => t.id === tab.id).agentControl)).toBe('agent')
  await agent(skiff, 'tabs.type', tab.id, { ref: query, text: 'again', clear: true })
  await expect((await control(skiff, tab.id)).locator('body')).toHaveAttribute('data-mode', 'lock')
  expect(await inPage(skiff, FORM, 'document.getElementById("q").value')).toBe('again')
  // The same commands are the buttons.
  await skiff.rpc('agent.takeOver', { id: tab.id })
  expect(await refused(agent(skiff, 'tabs.press', tab.id, { key: 'Enter' }))).toBe('user_has_control')
  await skiff.rpc('agent.giveBack', { id: tab.id })
  await agent(skiff, 'tabs.press', tab.id, { key: 'Tab' })
})

test('a tab an agent holds stays locked while it is idle: a click and a key are swallowed, the pill offers Take over, and it takes the tab', async ({ skiff }) => {
  const tab = await skiff.rpc('tabs.create', { url: href(skiff, FORM) })
  await expect.poll(() => inPage(skiff, FORM, 'document.readyState').catch(() => '')).toBe('complete')
  await skiff.rpc('tabs.handToAgent', { id: tab.id, agent: 'bb' })
  expect((await skiff.state()).tabs.find((t) => t.id === tab.id)).toMatchObject({ agentState: 'idle', agentControl: 'agent' })
  await skiff.rpc('tabs.activate', { id: tab.id })
  const layer = await control(skiff, tab.id)
  await expect(layer.locator('body')).toHaveAttribute('data-mode', 'lock')
  await expect(layer.locator('#veil')).toHaveCSS('background-color', 'rgba(128, 128, 128, 0.16)')
  await expect(layer.locator('body')).toHaveCSS('cursor', 'not-allowed')
  const pill = layer.locator('#pill')
  await expect(pill).not.toHaveClass(/show/)

  // A real click lands on the layer, not the page, and the pill appears.
  await nativeClick(skiff, FORM, '#run')
  await expect(pill).toHaveClass(/show/)
  await expect(layer.locator('#pill-text')).toHaveText('bb has this tab')
  expect((await log(skiff, FORM)).clicks.filter((c) => c.target === 'run')).toEqual([])
  // It fades about four seconds after the last attempt, and a key the page drops brings it back.
  await expect(pill).not.toHaveClass(/show/, { timeout: 8000 })
  await humanKeys(skiff, FORM, 'zz')
  await expect(pill).toHaveClass(/show/)
  expect((await log(skiff, FORM)).keys).not.toContain('z')
  // The layer now has the keyboard: the user's shortcuts work again, and Tab reaches the pill's button.
  await expect.poll(() => skiff.app.evaluate(({ webContents }) => webContents.getAllWebContents().some((w) => w.isFocused() && w.getURL().includes('/control/control.html')))).toBe(true)
  await layer.keyboard.press('Tab')
  await expect(layer.locator('#pill-take')).toBeFocused()

  // Its button takes the tab over: the agent is refused and the user's click lands.
  await layer.locator('#pill-take').click()
  await expect.poll(() => skiff.state().then((s) => s.tabs.find((t) => t.id === tab.id).agentControl)).toBe('user')
  expect(await refused(agent(skiff, 'tabs.snapshot', tab.id))).toBe('user_has_control')
  await nativeClick(skiff, FORM, '#run')
  await expect.poll(async () => (await log(skiff, FORM)).clicks.filter((c) => c.target === 'run').length).toBe(1)
})

test('an agent tab shows working, then done with an unseen mark that viewing clears, and works again on its next call', async ({ skiff }) => {
  await skiff.rpc('settings.set', { agentAutoArchive: false })
  const tab = await formTab(skiff)
  const stateOf = () => skiff.state().then((s) => s.tabs.find((t) => t.id === tab.id))
  expect(await stateOf()).toMatchObject({ agentState: 'working', agentControl: 'agent' })
  await agent(skiff, 'agent.finish', tab.id, { summary: 'filled the form' })
  expect(await stateOf()).toMatchObject({ agentState: 'done', agentUnseen: true, agentSummary: 'filled the form' })
  expect(await refused(skiff.rpc('agent.finish', { tabId: tab.id, agent: 'omp' }))).toBe('forbidden')
  await skiff.rpc('tabs.activate', { id: tab.id })
  const seen = await stateOf()
  expect(seen.agentUnseen).toBeUndefined()
  expect(seen).toMatchObject({ agentState: 'done' })
  // The next call starts work again.
  await agent(skiff, 'tabs.snapshot', tab.id)
  expect(await stateOf()).toMatchObject({ agentState: 'working' })
})

test('finishing archives a tab the agent opened, releases one it was handed, and leaves a taken-over tab done; with the setting off it is done', async ({ skiff }) => {
  const find = async (id) => (await skiff.state()).tabs.find((t) => t.id === id)
  const opened = await formTab(skiff, 'bb')
  expect(await agent(skiff, 'agent.finish', opened.id, { summary: 'filled the form' })).toMatchObject({ tabId: opened.id, state: 'archived' })
  expect(await find(opened.id)).toBeUndefined()
  const entry = (await skiff.state()).archive.find((a) => a.id === opened.id)
  expect(entry).toBeDefined()
  expect(entry.agent).toBeUndefined()

  const user = await skiff.rpc('tabs.create', { url: href(skiff, '/article') })
  await skiff.rpc('tabs.handToAgent', { id: user.id, agent: 'bb' })
  expect(await agent(skiff, 'agent.finish', user.id)).toMatchObject({ state: 'released' })
  const back = await find(user.id)
  expect(back).toBeDefined()
  expect([back.agent, back.agentState, back.agentUnseen]).toEqual([undefined, undefined, undefined])

  const taken = await formTab(skiff, 'bb')
  await skiff.rpc('agent.takeOver', { id: taken.id })
  expect(await agent(skiff, 'agent.finish', taken.id)).toMatchObject({ state: 'done' })
  expect(await find(taken.id)).toMatchObject({ agent: 'bb', agentState: 'done' })

  await skiff.rpc('settings.set', { agentAutoArchive: false })
  const kept = await formTab(skiff, 'bb')
  expect(await agent(skiff, 'agent.finish', kept.id)).toMatchObject({ state: 'done' })
  expect(await find(kept.id)).toMatchObject({ agent: 'bb', agentState: 'done', agentUnseen: true })
})

test('take over and give back reach an agent outside Skiff: the error is take over, and the next call after give back carries a notice', async ({ skiff }) => {
  const tab = await formTab(skiff, 'bb')
  await skiff.rpc('agent.takeOver', { id: tab.id })
  expect(await refused(agent(skiff, 'tabs.snapshot', tab.id))).toBe('user_has_control')
  await skiff.rpc('agent.giveBack', { id: tab.id })
  const first = await agent(skiff, 'tabs.snapshot', tab.id)
  expect(first.notice).toMatch(/gave tab .* back to you/)
  expect((await agent(skiff, 'tabs.snapshot', tab.id)).notice).toBeUndefined()
})

test('the pill marks an agent tab only while the agent works in it; once it is finished the tab is an ordinary unread one', async ({ skiff }) => {
  await skiff.rpc('settings.set', { agentAutoArchive: false })
  const tab = await formTab(skiff, 'bb')
  const buoy = await skiff.bar()
  const icon = buoy.locator(`.buoy-tab[data-tab-id="${tab.id}"]`)
  await expect(icon.locator('.agent-dot')).toHaveAttribute('data-state', 'working')
  await expect(icon).toHaveAttribute('aria-label', /, bb working$/)

  await agent(skiff, 'agent.finish', tab.id, { summary: 'done' })
  await expect(icon.locator('.agent-dot')).toHaveCount(0)
  await expect(icon.locator('.buoy-unread')).toHaveCount(1)
  await expect(icon).not.toHaveAttribute('aria-label', /bb/)
  await icon.click()
  await expect.poll(async () => (await skiff.state()).activeTabBySpace[(await skiff.state()).activeSpaceId]).toBe(tab.id)
  await expect(icon.locator('.buoy-unread')).toHaveCount(0)
  expect((await skiff.state()).tabs.find((t) => t.id === tab.id).agentUnseen).toBeUndefined()
})

test('an agent key press never runs an app menu item', async ({ skiff }) => {
  const tab = await formTab(skiff)
  await expect.poll(() => inPage(skiff, FORM, 'document.readyState').catch(() => '')).toBe('complete')
  await skiff.rpc('tabs.activate', { id: tab.id })
  await skiff.app.evaluate(({ Menu }) => {
    global.__menuClicks = []
    for (const item of Menu.getApplicationMenu().items.flatMap((menu) => menu.submenu?.items || [])) item.click = () => global.__menuClicks.push(item.accelerator || item.label)
  })
  for (const key of ['CmdOrCtrl+F', 'CmdOrCtrl+,', 'Meta+Enter', 'Escape', 'Control+Shift+a']) await agent(skiff, 'tabs.press', tab.id, { key })
  expect(await skiff.app.evaluate(() => global.__menuClicks)).toEqual([])
  // A person's shortcut in the same tab, once they have taken it over, still runs its item.
  await skiff.rpc('agent.takeOver', { id: tab.id })
  await skiff.app.evaluate(({ webContents }, url) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)
    wc.focus()
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'F', modifiers: ['control'] })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'F', modifiers: ['control'] })
  }, href(skiff, FORM))
  await expect.poll(() => skiff.app.evaluate(() => global.__menuClicks)).toEqual(['CmdOrCtrl+F'])
})

// What a chain's own failure looks like to the agent: the call succeeds and says where it stopped.
const steps = (skiff, tabId, list, name = 'bb') => agent(skiff, 'tabs.steps', tabId, { steps: list }, name)
const typed = (skiff) => inPage(skiff, FORM, 'document.getElementById("q").value')

test('tabs.steps does a form in one call and returns each step\'s result', async ({ skiff }) => {
  const tab = await formTab(skiff)
  await expect.poll(() => inPage(skiff, FORM, 'document.readyState').catch(() => '')).toBe('complete')
  const query = await refOf(skiff, tab.id, /textbox "Query"/)
  const run = await refOf(skiff, tab.id, /button "Run Query"/)
  const reply = await steps(skiff, tab.id, [
    { do: 'type', ref: query, text: 'select 1', clear: true },
    { do: 'press', key: 'Meta+Enter' },
    { do: 'click', ref: run },
    { do: 'snapshot' },
    { do: 'read' }
  ])
  expect(Object.keys(reply)).toEqual(['results'])
  expect(reply.results.map((r) => r.do)).toEqual(['type', 'press', 'click', 'snapshot', 'read'])
  expect(reply.results[0]).toMatchObject({ typed: 8 })
  expect(reply.results[3].text).toContain('button "Run Query"')
  expect(reply.results[4].text).toContain('RAN: select 1')
  const seen = await log(skiff, FORM)
  expect(seen.keys).toContain('Meta+Enter')
  expect(seen.clicks).toEqual([{ target: 'run', trusted: true }])
  // A snapshot step gives the same refs again: a ref names its element for as long as it is on the page.
  const fresh = await steps(skiff, tab.id, [{ do: 'snapshot' }])
  const again = fresh.results[0].text.split('\n').find((l) => /button "Run Query"/.test(l)).split(' ')[0]
  expect(again).toBe(run)
  expect((await steps(skiff, tab.id, [{ do: 'click', ref: again }])).results[0]).toMatchObject({ do: 'click', clicked: again })

  // Looking right after an action that loads a page sees the page it led to.
  const moved = await steps(skiff, tab.id, [{ do: 'navigate', url: href(skiff, '/article') }, { do: 'snapshot' }])
  expect(moved.results.map((r) => r.do)).toEqual(['navigate', 'snapshot'])
  expect(moved.results[1].url).toBe(href(skiff, '/article'))
})

test('a failing step stops the chain: earlier results come back with failed and notRun, and later steps do nothing', async ({ skiff }) => {
  const tab = await formTab(skiff)
  await expect.poll(() => inPage(skiff, FORM, 'document.readyState').catch(() => '')).toBe('complete')
  const query = await refOf(skiff, tab.id, /textbox "Query"/)
  const reply = await steps(skiff, tab.id, [
    { do: 'type', ref: query, text: 'first', clear: true },
    { do: 'click', ref: 'e999' },
    { do: 'type', ref: query, text: 'second', clear: true },
    { do: 'snapshot' }
  ])
  expect(Object.keys(reply)).toEqual(['failed', 'notRun', 'results'])
  expect(reply.failed).toMatchObject({ step: 2, do: 'click', code: 'bad_params' })
  expect(reply.failed.message).toContain('e999')
  expect(reply.notRun).toEqual(['type', 'snapshot'])
  expect(reply.results.map((r) => r.do)).toEqual(['type'])
  expect(await typed(skiff)).toBe('first')
  // A last step that fails has nothing left to report as not run.
  const last = await steps(skiff, tab.id, [{ do: 'press', key: 'Tab' }, { do: 'wait', text: 'never there', timeout: 200 }])
  expect(last.failed).toMatchObject({ step: 2, do: 'wait', code: 'timeout' })
  expect(last.notRun).toBeUndefined()
})

test('a chain on a tab the agent does not hold is refused like the single command, and a Take over stops it before the next step', async ({ skiff }) => {
  const user = await skiff.rpc('tabs.create', { url: href(skiff, '/article') })
  await skiff.page('/article')
  const mine = await formTab(skiff, 'omp')
  await expect.poll(() => inPage(skiff, FORM, 'document.readyState').catch(() => '')).toBe('complete')
  // The user's tab and another agent's: the first step fails with the code the single command gives, and nothing ran.
  for (const [tabId, name] of [[user.id, 'bb'], [mine.id, 'bb']]) {
    for (const first of [{ do: 'type', text: 'no' }, { do: 'read' }, { do: 'navigate', url: href(skiff, '/article') }]) {
      const reply = await steps(skiff, tabId, [first, { do: 'snapshot' }], name)
      expect(reply.failed, JSON.stringify(first)).toMatchObject({ step: 1, do: first.do, code: 'forbidden' })
      expect(reply.notRun).toEqual(['snapshot'])
      expect(reply.results).toEqual([])
    }
  }
  expect(await refused(agent(skiff, 'tabs.type', user.id, { text: 'no' }))).toBe('forbidden')
  expect(await typed(skiff)).toBe('')

  // After a Take over the next chain is refused, for every kind of first step.
  await skiff.rpc('agent.takeOver', { id: mine.id })
  for (const first of [{ do: 'snapshot' }, { do: 'read' }]) expect((await steps(skiff, mine.id, [first], 'omp')).failed).toMatchObject({ step: 1, code: 'user_has_control' })
  await skiff.rpc('agent.giveBack', { id: mine.id })

  // A Take over in the middle of a chain stops it at the next step.
  await inPage(skiff, FORM, 'setTimeout(() => { document.getElementById("out").textContent = "LATE" }, 800)')
  const chain = steps(skiff, mine.id, [{ do: 'wait', text: 'LATE', timeout: 5000 }, { do: 'type', text: 'after', clear: true }, { do: 'snapshot' }], 'omp')
  await skiff.shell.waitForTimeout(250)
  await skiff.rpc('agent.takeOver', { id: mine.id })
  const stopped = await chain
  expect(stopped.results.map((r) => r.do)).toEqual(['wait'])
  expect(stopped.failed).toMatchObject({ step: 2, do: 'type', code: 'user_has_control' })
  expect(stopped.notRun).toEqual(['snapshot'])
  expect(await typed(skiff)).toBe('')
})

test('a malformed chain fails with bad_params before any step runs', async ({ skiff }) => {
  const tab = await formTab(skiff)
  await expect.poll(() => inPage(skiff, FORM, 'document.readyState').catch(() => '')).toBe('complete')
  const query = await refOf(skiff, tab.id, /textbox "Query"/)
  const type = { do: 'type', ref: query, text: 'oops' }
  const malformed = [
    [],
    Array.from({ length: 21 }, () => ({ do: 'press', key: 'Tab' })),
    'press',
    [type, { do: 'bogus' }],
    [type, { key: 'Tab' }],
    [type, { do: 'press', key: 'Tab', agent: 'bb' }],
    [type, { do: 'press', key: 'Tab', tabId: tab.id }],
    [type, { do: 'press', key: 'Tab', id: tab.id }],
    [type, { do: 'press' }],
    [type, { do: 'click', ref: 5 }],
    [type, { do: 'scroll', dy: 'far' }],
    [type, { do: 'read', extra: true }],
    [type, { do: 'navigate' }]
  ]
  for (const list of malformed) expect(await refused(steps(skiff, tab.id, list)), JSON.stringify(list).slice(0, 80)).toBe('bad_params')
  expect(await refused(skiff.rpc('tabs.steps', { tabId: tab.id, steps: [type] }))).toBe('bad_params')
  expect(await typed(skiff)).toBe('')
  expect((await log(skiff, FORM)).keys).toEqual([])
})

test('a scoped grant sees browser_steps, keeps its own rules in a chain, and gets a screenshot step as an image', async ({ skiff }) => {
  const user = await skiff.rpc('tabs.create', { url: href(skiff, '/article') })
  await skiff.page('/article')
  const space = (await skiff.state()).activeSpaceId
  const asGrant = (token) => async (name, args) => {
    const response = await fetch(`http://127.0.0.1:${skiff.api().port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
    return (await response.json()).result
  }
  const full = await skiff.rpc('grants.issue', { owner: 'Scoped', spaceIds: [space], read: true, mutate: true })
  const listed = await fetch(`http://127.0.0.1:${skiff.api().port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${full.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).then((r) => r.json())
  const tool = listed.result.tools.find((t) => t.name === 'browser_steps')
  expect(tool).toBeTruthy()
  expect(tool.inputSchema.properties.agent).toBeUndefined()
  expect(tool.inputSchema.properties.steps).toBeTruthy()
  const call = asGrant(full.token)
  const opened = JSON.parse((await call('browser_open_tab', { url: href(skiff, FORM) })).content[0].text)
  await expect.poll(() => inPage(skiff, FORM, 'document.readyState').catch(() => '')).toBe('complete')

  // Its own tab: text first, the screenshot's picture as image content after it.
  const own = await call('browser_steps', { tabId: opened.id, steps: [{ do: 'snapshot' }, { do: 'screenshot' }] })
  expect(own.isError).toBeUndefined()
  expect(own.content.map((c) => c.type)).toEqual(['text', 'image'])
  expect(own.content[1]).toMatchObject({ mimeType: 'image/jpeg' })
  expect(Buffer.from(own.content[1].data, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8')
  const body = JSON.parse(own.content[0].text)
  expect(body.results.map((r) => r.do)).toEqual(['snapshot', 'screenshot'])
  expect(body.results[1]).toMatchObject({ mime: 'image/jpeg', width: 1280 })
  expect(body.results[1].data).toBeUndefined()

  // A tab in its space that it neither opened nor was handed: the chain stops at its first step.
  const notMine = JSON.parse((await call('browser_steps', { tabId: user.id, steps: [{ do: 'snapshot' }] })).content[0].text)
  expect(notMine.failed).toMatchObject({ step: 1, do: 'snapshot', code: 'forbidden' })
  expect(notMine.failed.message).toContain("not Scoped's")
  // A tab outside its grant: the whole call is refused.
  const elsewhere = await skiff.rpc('spaces.create', { name: 'Elsewhere' })
  const outside = await skiff.rpc('tabs.create', { url: href(skiff, '/article'), spaceId: elsewhere.id, activate: false })
  const refusedAll = await call('browser_steps', { tabId: outside.id, steps: [{ do: 'snapshot' }] })
  expect(refusedAll.isError).toBe(true)

  // A grant that may drive but not read: the read step is held to that, and the step before it still ran.
  const narrow = await skiff.rpc('grants.issue', { owner: 'Narrow', spaceIds: [space], read: false, mutate: true })
  const small = asGrant(narrow.token)
  const theirs = JSON.parse((await small('browser_open_tab', { url: href(skiff, FORM) })).content[0].text)
  const cut = JSON.parse((await small('browser_steps', { tabId: theirs.id, steps: [{ do: 'snapshot' }, { do: 'read' }] })).content[0].text)
  expect(cut.failed).toMatchObject({ step: 2, do: 'read', code: 'forbidden' })
  expect(cut.results.map((r) => r.do)).toEqual(['snapshot'])
})

// Every agent call tells the agent what it needs next: the page after an action, the page it opened, refs that last.
const refs = (text) => Object.fromEntries(text.split('\n').filter((l) => /^e\d+ /.test(l)).map((l) => [/"([^"]*)"/.exec(l)[1], l.split(' ')[0]]))
const failure = (promise) => promise.then(() => null, (e) => e.message)
const closedPort = () => new Promise((resolve) => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)) }) })

test('a ref keeps naming its element while others come and go, and a removed element\'s ref fails as stale', async ({ skiff }) => {
  await skiff.rpc('settings.set', { agentAutoArchive: false })
  const tab = await formTab(skiff)
  const before = refs((await agent(skiff, 'tabs.snapshot', tab.id)).text)
  for (const name of ['Query', 'Notes', 'Run Query', 'Save', 'Add item', 'Temporary', 'Remove temporary', 'Read the article']) expect(before[name], name).toBeTruthy()

  // Two elements come, one goes: the rest keep their refs and the new ones take numbers never used before.
  await agent(skiff, 'tabs.click', tab.id, { ref: before['Add item'], look: false })
  await agent(skiff, 'tabs.click', tab.id, { ref: before['Add item'], look: false })
  await agent(skiff, 'tabs.click', tab.id, { ref: before['Remove temporary'], look: false })
  const after = refs((await agent(skiff, 'tabs.snapshot', tab.id)).text)
  for (const name of ['Query', 'Notes', 'Run Query', 'Save', 'Add item', 'Remove temporary', 'Read the article']) expect(after[name], name).toBe(before[name])
  expect(after.Temporary).toBeUndefined()
  const used = Math.max(...Object.values(before).map((r) => Number(r.slice(1))))
  expect(new Set([after['Item 1'], after['Item 2']]).size).toBe(2)
  for (const name of ['Item 1', 'Item 2']) expect(Number(after[name].slice(1)), name).toBeGreaterThan(used)

  // The removed element's ref is refused as stale, and its number is not given to another element.
  expect(await failure(agent(skiff, 'tabs.click', tab.id, { ref: before.Temporary }))).toContain(`Ref ${before.Temporary} is gone`)
  await agent(skiff, 'tabs.click', tab.id, { ref: after['Add item'], look: false })
  expect(Object.values(refs((await agent(skiff, 'tabs.snapshot', tab.id)).text)).filter((r) => r === before.Temporary)).toEqual([])

  // An element that is on the page but not in the outline keeps its ref too.
  await inPage(skiff, FORM, 'document.getElementById("run").setAttribute("aria-hidden", "true")')
  expect(refs((await agent(skiff, 'tabs.snapshot', tab.id)).text)['Run Query']).toBeUndefined()
  await agent(skiff, 'tabs.click', tab.id, { ref: before['Run Query'], look: false })
  await expect.poll(() => inPage(skiff, FORM, 'document.getElementById("out").textContent')).toBe('RAN: ')
  await inPage(skiff, FORM, 'document.getElementById("run").removeAttribute("aria-hidden")')
  expect(refs((await agent(skiff, 'tabs.snapshot', tab.id)).text)['Run Query']).toBe(before['Run Query'])

  // Neither an in-page navigation nor the agent finishing (which releases its DevTools channel) ends the document.
  await inPage(skiff, FORM, 'history.pushState({}, "", "#later")')
  await agent(skiff, 'agent.finish', tab.id, { summary: 'done' })
  expect(refs((await agent(skiff, 'tabs.snapshot', tab.id)).text)).toMatchObject({ Query: before.Query, Save: before.Save })
})

test('an action answers with what changed on the page, a delayed update included, with no snapshot call between', async ({ skiff }) => {
  const tab = await formTab(skiff)
  const first = refs(tab.text)

  // The page answers 120 ms after the click, with a status line and a new button. The tab's first outline is the base.
  const saved = await agent(skiff, 'tabs.click', tab.id, { ref: first.Save })
  expect(saved).toMatchObject({ clicked: first.Save, url: href(skiff, FORM), title: 'Agent form' })
  expect(saved.text).toBeUndefined()
  expect(saved.changed).toContain('+ status "Saved"')
  expect(saved.changed).toMatch(/^\+ e\d+ button "Undo save"$/m)
  expect(saved.refs).toBe((await agent(skiff, 'tabs.snapshot', tab.id)).refs)

  // Typing changes one line of the field (and the focus moves off the button); the answer shows lines as they are now.
  const typed = await agent(skiff, 'tabs.type', tab.id, { ref: first.Query, text: 'abc' })
  expect(typed).toMatchObject({ typed: 3 })
  expect(typed.changed).toMatch(new RegExp(`^~ ${first.Query} textbox "Query" value="abc" \\[focused\\]$`, 'm'))
  expect(typed.changed).not.toContain('+ ')

  // Nothing moved, and a line that went says so.
  expect((await agent(skiff, 'tabs.scroll', tab.id, {})).changed).toBe('Nothing on the page changed.')
  const gone = await agent(skiff, 'tabs.click', tab.id, { ref: first['Remove temporary'] })
  expect(gone.changed).toContain(`- ${first.Temporary} button "Temporary"`)

  // A snapshot is the whole outline and the base of the next answer.
  const whole = await agent(skiff, 'tabs.snapshot', tab.id)
  expect(whole.text).toContain('status "Saved"')
  expect((await agent(skiff, 'tabs.press', tab.id, { key: 'Escape' })).changed).toBe('Nothing on the page changed.')
})

test('a click that loads another page answers with that page, and its refs start again', async ({ skiff }) => {
  const tab = await formTab(skiff)
  const first = refs(tab.text)
  const moved = await agent(skiff, 'tabs.click', tab.id, { ref: first['Read the article'] })
  expect(moved.url).toBe(href(skiff, '/article'))
  expect(moved.title).toBe('Local Reading Article')
  expect(moved.changed).toBeUndefined()
  expect(moved.text).toContain('textbox "Draft"')
  expect(moved.text).toMatch(/^e1 /m)
  expect(moved.refs).toBe(Object.keys(refs(moved.text)).length)
  // A ref of the document that left is unknown in the new one.
  expect(await failure(agent(skiff, 'tabs.click', tab.id, { ref: first['Read the article'] }))).toContain(`Unknown ref ${first['Read the article']}`)
  // The new document's outline is the base now.
  expect((await agent(skiff, 'tabs.scroll', tab.id, {})).changed).toBe('Nothing on the page changed.')
})

test('look: false answers with the short result, no page state and no waiting for the page', async ({ skiff }) => {
  const tab = await formTab(skiff)
  const first = refs(tab.text)
  const keys = async (method, params) => Object.keys(await agent(skiff, method, tab.id, { ...params, look: false }))
  expect(await keys('tabs.click', { ref: first.Save })).toEqual(['clicked'])
  expect(await keys('tabs.type', { ref: first.Query, text: 'x' })).toEqual(['typed'])
  expect(await keys('tabs.press', { key: 'Tab' })).toEqual(['pressed'])
  expect(await keys('tabs.scroll', { dy: 10 })).toEqual(['scrolled', 'scroll'])
  // The page's delayed update lands anyway; the next outline shows it, so the base was not touched by the short calls.
  await expect.poll(() => inPage(skiff, FORM, 'document.getElementById("status").textContent')).toBe('Saved')
  expect((await agent(skiff, 'tabs.press', tab.id, { key: 'Escape' })).changed).toContain('+ status "Saved"')
})

test('in tabs.steps an action step followed by another step answers briefly, the last one with the page, and an explicit look wins', async ({ skiff }) => {
  const tab = await formTab(skiff)
  const first = refs(tab.text)
  const reply = await steps(skiff, tab.id, [
    { do: 'type', ref: first.Query, text: 'abc' },
    { do: 'press', key: 'Tab' },
    { do: 'click', ref: first.Save, look: true },
    { do: 'click', ref: first['Add item'] }
  ])
  expect(reply.failed).toBeUndefined()
  expect(Object.keys(reply.results[0])).toEqual(['do', 'typed'])
  expect(Object.keys(reply.results[1])).toEqual(['do', 'pressed'])
  expect(reply.results[2].changed ?? reply.results[2].text).toBeTruthy()
  expect(reply.results[3]).toMatchObject({ do: 'click', url: href(skiff, FORM) })
  expect(reply.results[3].changed).toMatch(/^\+ e\d+ button "Item 1"$/m)
  // The last step may refuse the page too, and a snapshot step is always the whole outline.
  const short = await steps(skiff, tab.id, [{ do: 'click', ref: first['Add item'], look: false }])
  expect(Object.keys(short.results[0])).toEqual(['do', 'clicked'])
  const whole = await steps(skiff, tab.id, [{ do: 'click', ref: first['Add item'], look: false }, { do: 'snapshot' }])
  expect(whole.results[1].text).toContain('button "Item 3"')
  expect(whole.results[1].changed).toBeUndefined()
})

test('tabs.create with an agent waits for the page and answers with its outline; without one it returns at once', async ({ skiff }) => {
  // The server sends the page 1.2 s after the request, so a tab answered before its load would be a blank one.
  const slow = (suffix) => href(skiff, `/agent-slow?${suffix}`)
  const startedPlain = Date.now()
  const plain = await skiff.rpc('tabs.create', { url: slow('plain') })
  expect(Date.now() - startedPlain).toBeLessThan(1000)
  expect(plain.text).toBeUndefined()
  expect(plain.refs).toBeUndefined()

  const started = Date.now()
  const opened = await skiff.rpc('tabs.create', { url: slow('agent'), agent: 'bb' })
  expect(Date.now() - started).toBeGreaterThanOrEqual(1100)
  expect(opened).toMatchObject({ agent: 'bb', url: slow('agent'), title: 'Agent form' })
  expect(opened.text).toContain('button "Run Query"')
  expect(opened.refs).toBe(Object.keys(refs(opened.text)).length)
  expect(opened.refs).toBeGreaterThan(0)
})

test('tabs.navigate with an agent answers with the page it went to, for a tab the agent holds; without one it returns at once', async ({ skiff }) => {
  const tab = await formTab(skiff)
  const user = await skiff.rpc('tabs.create', { url: href(skiff, '/article') })
  const moved = await skiff.rpc('tabs.navigate', { id: tab.id, url: href(skiff, '/article?agent'), agent: 'bb' })
  expect(moved).toMatchObject({ id: tab.id, url: href(skiff, '/article?agent'), title: 'Local Reading Article', agent: 'bb' })
  expect(moved.text).toContain('textbox "Draft"')
  expect(moved.refs).toBe(Object.keys(refs(moved.text)).length)

  // The guard of the other agent commands: not the user's tab, not another agent's.
  expect(await refused(skiff.rpc('tabs.navigate', { id: user.id, url: href(skiff, '/second'), agent: 'bb' }))).toBe('forbidden')
  expect(await refused(skiff.rpc('tabs.navigate', { id: tab.id, url: href(skiff, '/second'), agent: 'omp' }))).toBe('forbidden')
  expect(await refused(skiff.rpc('tabs.navigate', { url: href(skiff, '/second'), agent: 'bb' }))).toBe('bad_params')

  // look: false and no agent answer at once with the tab, as before.
  for (const params of [{ agent: 'bb', look: false }, {}]) {
    const quick = await skiff.rpc('tabs.navigate', { id: tab.id, url: href(skiff, FORM), ...params })
    expect(quick.id).toBe(tab.id)
    expect(quick.text).toBeUndefined()
  }
})

test('a load that fails is reported as loadFailed, quickly, by tabs.create and tabs.navigate with an agent', async ({ skiff }) => {
  const dead = `http://127.0.0.1:${await closedPort()}/`
  const started = Date.now()
  const opened = await skiff.rpc('tabs.create', { url: dead, agent: 'bb' })
  expect(opened.loadFailed).toMatch(/^ERR_/)
  expect(opened.text).toBeUndefined()
  const tab = await formTab(skiff)
  const moved = await skiff.rpc('tabs.navigate', { id: tab.id, url: dead, agent: 'bb' })
  expect(moved.loadFailed).toMatch(/^ERR_/)
  expect(moved.text).toBeUndefined()
  expect(Date.now() - started).toBeLessThan(8000)
})

test('a scoped grant\'s browser_open_tab and browser_navigate answer with the page, on its own tabs', async ({ skiff }) => {
  const user = await skiff.rpc('tabs.create', { url: href(skiff, '/article') })
  const space = (await skiff.state()).activeSpaceId
  const grant = await skiff.rpc('grants.issue', { owner: 'Scoped', spaceIds: [space], read: true, mutate: true })
  const mcp = async (method, params) => {
    const response = await fetch(`http://127.0.0.1:${skiff.api().port}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${grant.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    return (await response.json()).result
  }
  const call = async (name, args) => JSON.parse((await mcp('tools/call', { name, arguments: args })).content[0].text)
  const listed = (await mcp('tools/list', {})).tools
  expect(listed.find((t) => t.name === 'browser_navigate').inputSchema.properties.agent).toBeUndefined()
  expect(listed.find((t) => t.name === 'browser_open_tab').inputSchema.properties.agent).toBeUndefined()

  const opened = await call('browser_open_tab', { url: href(skiff, FORM) })
  expect(opened).toMatchObject({ agent: 'Scoped', title: 'Agent form' })
  expect(opened.text).toContain('button "Run Query"')
  const moved = await call('browser_navigate', { tabId: opened.id, url: href(skiff, '/article?scoped') })
  expect(moved.text).toContain('textbox "Draft"')
  expect(moved.url).toBe(href(skiff, '/article?scoped'))

  // A tab of the user's in its space navigates as it always did: at once, whatever agent it names.
  const plain = await call('browser_navigate', { tabId: user.id, url: href(skiff, '/second'), agent: 'bb' })
  expect(plain.id).toBe(user.id)
  expect(plain.text).toBeUndefined()
  expect(plain.agent).toBeUndefined()
})

const UPLOAD = '/agent-upload'
// The titled top-level windows on the X display: a native file dialog is one.
const xTitles = () => new Set([...execFileSync('xwininfo', ['-root', '-children']).toString().matchAll(/^\s+0x[0-9a-f]+ "([^"]+)"/gm)].map((m) => m[1]))
const shown = (skiff) => inPage(skiff, UPLOAD, 'document.getElementById("got").innerText')
const uploadTab = (skiff) => skiff.rpc('tabs.create', { url: href(skiff, UPLOAD), agent: 'bb' })
// Files to upload, in a folder that goes away with the test.
const withFiles = async (contents, run) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-upload-'))
  try {
    const paths = Object.entries(contents).map(([name, text]) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name) })
    await run(paths, dir)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test('tabs.upload puts a file into a visible file input by its ref', async ({ skiff }) => {
  await withFiles({ 'photo.txt': 'bytes of the photo' }, async ([file]) => {
    const tab = await uploadTab(skiff)
    const reply = await agent(skiff, 'tabs.upload', tab.id, { ref: refs(tab.text).Photo, files: [file] })
    expect(reply.uploaded).toEqual(['photo.txt'])
    expect(reply.url).toBe(href(skiff, UPLOAD))
    await expect.poll(() => shown(skiff)).toBe('one: photo.txt = bytes of the photo')
    expect(reply.changed ?? reply.text).toBeTruthy()
  })
})

test('tabs.upload clicks the control that opens the chooser of a hidden input, opens no native dialog, and leaves the tab\'s own chooser working', async ({ skiff }) => {
  await withFiles({ 'a.txt': 'first file' }, async ([a]) => {
    const tab = await uploadTab(skiff)
    expect(Object.keys(refs(tab.text))).not.toContain('hidden')
    const base = xTitles()
    const fresh = () => [...xTitles()].filter((t) => !base.has(t))
    const reply = await agent(skiff, 'tabs.upload', tab.id, { ref: refs(tab.text).Attach, files: [a] })
    expect(reply.uploaded).toEqual(['a.txt'])
    await expect.poll(() => shown(skiff)).toBe('hidden: a.txt = first file')
    expect(fresh()).toEqual([])

    // A person's click on the same button opens the native dialog: the call turned interception off again.
    await skiff.app.evaluate(async ({ webContents }, url) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)
      const r = JSON.parse(await wc.executeJavaScript('JSON.stringify(document.getElementById("attach").getBoundingClientRect())'))
      const at = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), button: 'left', clickCount: 1 }
      wc.sendInputEvent({ type: 'mouseDown', ...at })
      wc.sendInputEvent({ type: 'mouseUp', ...at })
    }, href(skiff, UPLOAD))
    await expect.poll(fresh, { timeout: 8000 }).toContain('Open File')
  })
})

test('tabs.upload sets two files on a multiple input and refuses two on a single one', async ({ skiff }) => {
  await withFiles({ 'a.txt': 'first file', 'b.txt': 'second file' }, async (files) => {
    const tab = await uploadTab(skiff)
    const first = refs(tab.text)
    const one = await failure(agent(skiff, 'tabs.upload', tab.id, { ref: first.Photo, files }))
    expect(one).toMatch(/\[bad_params\].*one file/)
    expect(await shown(skiff)).toBe('')
    await agent(skiff, 'tabs.upload', tab.id, { ref: first.Photos, files })
    await expect.poll(() => shown(skiff)).toBe('many: a.txt = first file\nmany: b.txt = second file')
  })
})

test('tabs.upload refuses a bad path before it touches the page', async ({ skiff }) => {
  await withFiles({ 'a.txt': 'first file' }, async ([a], dir) => {
    const tab = await uploadTab(skiff)
    const ref = refs(tab.text).Attach
    const missing = path.join(dir, 'missing.txt')
    for (const [files, text] of [[[a, missing], missing], [['relative.txt'], 'relative.txt'], [[dir], dir]]) {
      const message = await failure(agent(skiff, 'tabs.upload', tab.id, { ref, files }))
      expect(message).toContain('[bad_params]')
      expect(message).toContain(text)
    }
    for (const files of [[], Array(21).fill(a)]) expect(await failure(agent(skiff, 'tabs.upload', tab.id, { ref, files }))).toContain('[bad_params]')
    expect(await shown(skiff)).toBe('')
    expect((await agent(skiff, 'tabs.snapshot', tab.id)).text).toContain('button "Attach"')
  })
})

test('tabs.upload on a control that opens no chooser fails with bad_params, and the next upload still works', async ({ skiff }) => {
  await withFiles({ 'a.txt': 'first file' }, async ([a]) => {
    const tab = await uploadTab(skiff)
    const first = refs(tab.text)
    expect(await failure(agent(skiff, 'tabs.upload', tab.id, { ref: first['Nothing here'], files: [a] }))).toMatch(/\[bad_params\].*no file chooser/)
    await agent(skiff, 'tabs.upload', tab.id, { ref: first.Attach, files: [a] })
    await expect.poll(() => shown(skiff)).toBe('hidden: a.txt = first file')
  })
})

test('upload is a step of tabs.steps, and a bad path stops the chain', async ({ skiff }) => {
  await withFiles({ 'a.txt': 'first file' }, async ([a], dir) => {
    const tab = await uploadTab(skiff)
    const first = refs(tab.text)
    const reply = await steps(skiff, tab.id, [
      { do: 'upload', ref: first.Photo, files: [a] },
      { do: 'upload', ref: first.Attach, files: [a] },
      { do: 'wait', text: 'hidden: a.txt = first file' }
    ])
    expect(reply.failed).toBeUndefined()
    expect(reply.results.map((r) => r.do)).toEqual(['upload', 'upload', 'wait'])
    expect(reply.results[0]).toEqual({ do: 'upload', uploaded: ['a.txt'] })
    expect(await shown(skiff)).toContain('one: a.txt = first file')

    const missing = path.join(dir, 'missing.txt')
    const stopped = await steps(skiff, tab.id, [{ do: 'upload', ref: first.Photo, files: [missing] }, { do: 'snapshot' }])
    expect(stopped.failed).toMatchObject({ step: 1, do: 'upload', code: 'bad_params' })
    expect(stopped.failed.message).toContain(missing)
    expect(stopped.notRun).toEqual(['snapshot'])
  })
})

// A page of frames: a same-origin one, a cross-site one (its own process) and, inside that, another site's (see e2e/agent-frames.html).
const FRAMES = '/agent-frames'
const FAR = '/agent-frames?far'
const framesTab = async (skiff, route = FRAMES) => {
  const tab = await skiff.rpc('tabs.create', { url: href(skiff, route), agent: 'bb' })
  await expect.poll(async () => (await agent(skiff, 'tabs.snapshot', tab.id)).text).toContain('Leaf go')
  return tab
}
const inFrame = (skiff, route, name, code) => skiff.app.evaluate(({ webContents }, [url, name, code]) => {
  const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)
  return wc.mainFrame.framesInSubtree.find((f) => f.name === name).executeJavaScript(code)
}, [href(skiff, route), name, code])
const FIELD = 'document.getElementById("name").value'
const CLICKS = 'JSON.stringify(window.log)'
const told = (answer) => answer.changed ?? answer.text

test('the outline lists the fields of every frame, same-origin, cross-site and nested, each after a line naming it', async ({ skiff }) => {
  const tab = await framesTab(skiff)
  // The cross-site frame is really another process, and so is the one inside it (a site of its own beside its parent's).
  const processes = await skiff.app.evaluate(({ webContents }, url) => {
    const frames = webContents.getAllWebContents().find((w) => w.getURL() === url).mainFrame.framesInSubtree
    return Object.fromEntries(frames.map((f) => [f.name || 'top', f.processId]))
  }, href(skiff, FRAMES))
  expect(processes.same).toBe(processes.top)
  expect(processes.cross).not.toBe(processes.top)
  expect(processes.leaf).not.toBe(processes.cross)

  const origin = (host) => `http://${host}:${new URL(skiff.origin).port}`
  const snapshot = await agent(skiff, 'tabs.snapshot', tab.id)
  // The tree puts a button before the field beside it.
  expect(snapshot.text).toBe([
    'heading h1 "Checkout"',
    'e1 button "Top go"',
    `frame "Same document" ${origin('127.0.0.1')}`,
    'e2 button "Same go"',
    'e3 textbox "Same name"',
    `frame "Cross document" ${origin('listed.test')}`,
    'e4 button "Cross go"',
    'e5 button "Cross file" value="No file chosen"',
    'e6 button "Cross attach"',
    'e7 button "Choose File" value="No file chosen"',
    'e8 textbox "Cross name"',
    'e9 button "Pane go"',
    `frame "Leaf document" ${origin('127.0.0.1')}`,
    'e10 button "Leaf go"',
    'e11 textbox "Leaf name"'
  ].join('\n'))
  expect(snapshot.refs).toBe(11)
})

test('typing by ref into a field of any frame puts the text there, shows as its value in the next outline, and clear replaces it', async ({ skiff }) => {
  const tab = await framesTab(skiff)
  for (const [frame, label, first, second] of [['same', 'Same name', 'hello same', 'again'], ['cross', 'Cross name', 'hello cross', 'once more'], ['leaf', 'Leaf name', 'hello leaf', 'last']]) {
    const ref = await refOf(skiff, tab.id, new RegExp(`textbox "${label}"`))
    const typed = await agent(skiff, 'tabs.type', tab.id, { ref, text: first })
    expect(told(typed)).toContain(`${ref} textbox "${label}" value="${first}"`)
    expect(await inFrame(skiff, FRAMES, frame, FIELD)).toBe(first)
    const replaced = await agent(skiff, 'tabs.type', tab.id, { ref, text: second, clear: true })
    expect(told(replaced)).toContain(`${ref} textbox "${label}" value="${second}"`)
    expect(await inFrame(skiff, FRAMES, frame, FIELD)).toBe(second)
  }
  // The fields are independent, and the snapshot shows all three values.
  expect((await agent(skiff, 'tabs.snapshot', tab.id)).text).toMatch(/value="again"[^]*value="once more"[^]*value="last"/)
})

for (const [where, route] of [['on the first screen', FRAMES], ['far below it', FAR]]) {
  test(`clicking a button by ref in any frame fires its handler, with the frames ${where}`, async ({ skiff }) => {
    const tab = await framesTab(skiff, route)
    for (const [frame, label] of [['same', 'Same go'], ['cross', 'Cross go'], ['leaf', 'Leaf go']]) {
      const ref = await refOf(skiff, tab.id, new RegExp(`button "${label}"`))
      await agent(skiff, 'tabs.click', tab.id, { ref })
      expect(await inFrame(skiff, route, frame, CLICKS), `${frame} frame`).toBe('["go"]')
    }
    // A click lands once, and the top page's own button still works beside them.
    await agent(skiff, 'tabs.click', tab.id, { ref: await refOf(skiff, tab.id, /button "Top go"/) })
    expect(await inPage(skiff, route, CLICKS)).toBe('["top"]')
    for (const frame of ['same', 'cross', 'leaf']) expect(await inFrame(skiff, route, frame, CLICKS)).toBe('["go"]')
  })
}

// A native dropdown, as a bank's "Select an account". A trusted press on it is what opens the system's own menu.
const DROPDOWN = `(() => {
  const label = document.createElement('label')
  label.innerHTML = 'Account <select id="account" aria-label="Account"><option value="">Select an account</option><option value="c1">Chequing 0123 = $1,111.38</option><option value="c2" disabled>Closed 9999</option><option value="s1">Savings 4567 = $20.00</option></select>'
  document.body.prepend(label)
  window.seen = []
  const select = label.querySelector('select')
  for (const type of ['mousedown', 'keydown', 'input', 'change']) select.addEventListener(type, (e) => window.seen.push(type + (e.isTrusted ? ' trusted' : '') + ' ' + select.value))
})()`
const ACCOUNT = 'document.getElementById("account").value'
const SEEN = 'JSON.stringify(window.seen.splice(0))'

test('a dropdown is set by option ref, by text and by arrow keys, and never gets the press or key that opens its list', async ({ skiff }) => {
  const tab = await formTab(skiff)
  await inPage(skiff, FORM, DROPDOWN)
  const { text } = await agent(skiff, 'tabs.snapshot', tab.id)
  const ref = (pattern) => text.split('\n').find((l) => pattern.test(l))?.split(' ')[0]
  const account = ref(/combobox "Account"/)
  const savings = ref(/option "Savings/)
  expect([account, savings], text).toEqual([expect.stringMatching(/^e\d+$/), expect.stringMatching(/^e\d+$/)])
  const value = () => inPage(skiff, FORM, ACCOUNT)
  const seen = async () => JSON.parse(await inPage(skiff, FORM, SEEN))

  // A press focuses it and the page hears it, but not as a real one.
  await agent(skiff, 'tabs.click', tab.id, { ref: account })
  expect(await inPage(skiff, FORM, 'document.activeElement.id')).toBe('account')
  expect(await seen()).toEqual(['mousedown '])

  // Its focus stays, so arrows move the choice past a disabled option and stop at the end; Enter and Space open nothing.
  expect(await agent(skiff, 'tabs.press', tab.id, { key: 'ArrowDown' })).toMatchObject({ pressed: 'ArrowDown', selected: 'Chequing 0123 = $1,111.38' })
  expect(await agent(skiff, 'tabs.press', tab.id, { key: 'ArrowDown' })).toMatchObject({ selected: 'Savings 4567 = $20.00' })
  expect(await agent(skiff, 'tabs.press', tab.id, { key: 'ArrowDown' })).toMatchObject({ selected: 'Savings 4567 = $20.00' })
  await agent(skiff, 'tabs.press', tab.id, { key: 'Enter' })
  await agent(skiff, 'tabs.press', tab.id, { key: 'Space' })
  expect(await seen()).toEqual(['input c1', 'change c1', 'input s1', 'change s1'])

  // By text: the whole label, or a part only one option has. The answer shows the page's new state.
  const typed = await agent(skiff, 'tabs.type', tab.id, { ref: account, text: 'Chequing 0123 = $1,111.38' })
  expect(typed).toMatchObject({ selected: 'Chequing 0123 = $1,111.38' })
  expect(typed.changed).toContain(`~ ${account} combobox "Account" value="Chequing 0123`)
  expect(await agent(skiff, 'tabs.type', tab.id, { ref: account, text: 'savings' })).toMatchObject({ selected: 'Savings 4567 = $20.00' })
  expect(await value()).toBe('s1')
  await agent(skiff, 'tabs.type', tab.id, { ref: account, text: 'c1' })
  expect(await agent(skiff, 'tabs.click', tab.id, { ref: savings })).toMatchObject({ clicked: savings, selected: 'Savings 4567 = $20.00' })
  expect(await value()).toBe('s1')
  await seen()

  // What cannot be picked is refused and named, and nothing changes.
  await expect(agent(skiff, 'tabs.type', tab.id, { ref: account, text: 'Mortgage' })).rejects.toThrow(/bad_params.*Chequing 0123/)
  await expect(agent(skiff, 'tabs.type', tab.id, { ref: account, text: 'Closed 9999' })).rejects.toThrow(/bad_params.*disabled/)
  expect([await value(), await seen()]).toEqual(['s1', []])

  // A click by coordinates meets the same dropdown; a list that is always open still gets real presses.
  const at = JSON.parse(await inPage(skiff, FORM, '(() => { const r = document.getElementById("account").getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }) })()'))
  await agent(skiff, 'tabs.click', tab.id, at)
  expect(await seen()).toEqual(['mousedown s1'])
  await inPage(skiff, FORM, 'document.getElementById("account").size = 4')
  const list = await refOf(skiff, tab.id, /option "Chequing/)
  await agent(skiff, 'tabs.click', tab.id, { ref: list })
  expect(await value()).toBe('c1')
  expect(await seen()).toContain('mousedown trusted s1')
})

test('a dropdown in any frame is set and its keys are caught there', async ({ skiff }) => {
  const tab = await framesTab(skiff)
  for (const frame of ['same', 'cross', 'leaf']) {
    await inFrame(skiff, FRAMES, frame, DROPDOWN.replaceAll('Account"', `Account ${frame}"`))
    const account = await refOf(skiff, tab.id, new RegExp(`combobox "Account ${frame}"`))
    await agent(skiff, 'tabs.click', tab.id, { ref: account })
    expect(await agent(skiff, 'tabs.press', tab.id, { key: 'ArrowDown' })).toMatchObject({ selected: 'Chequing 0123 = $1,111.38' })
    expect(await agent(skiff, 'tabs.type', tab.id, { ref: account, text: 'Savings' })).toMatchObject({ selected: 'Savings 4567 = $20.00' })
    expect(await inFrame(skiff, FRAMES, frame, ACCOUNT)).toBe('s1')
    expect(JSON.parse(await inFrame(skiff, FRAMES, frame, SEEN))).toEqual(['mousedown ', 'input c1', 'change c1', 'input s1', 'change s1'])
  }
})

test('a ref of a frame that navigated is stale, in the same process and in another, and a new snapshot has working refs', async ({ skiff }) => {
  const tab = await framesTab(skiff)
  const old = await refOf(skiff, tab.id, /textbox "Cross name"/)
  const gone = (ref) => expect(agent(skiff, 'tabs.type', tab.id, { ref, text: 'x' })).rejects.toThrow(new RegExp(`Ref ${ref} is gone`))
  const navigate = (to) => inPage(skiff, FRAMES, `document.getElementById("cross").src = ${JSON.stringify(to)}`)
  // The frame's own field is the last "Same name" of the outline, after the same-origin frame's.
  const fields = async (count) => {
    let refs = []
    await expect.poll(async () => {
      refs = (await agent(skiff, 'tabs.snapshot', tab.id)).text.split('\n').filter((line) => line.includes('textbox "Same name"')).map((line) => line.split(' ')[0])
      return refs.length
    }).toBe(count)
    return refs.at(-1)
  }
  const port = new URL(skiff.origin).port

  // Another document of the same site: the same process answers for it, with new nodes.
  await navigate(`http://listed.test:${port}/agent-frame-same`)
  const sameSite = await fields(2)
  await gone(old)
  await agent(skiff, 'tabs.type', tab.id, { ref: sameSite, text: 'new document' })
  expect(await inFrame(skiff, FRAMES, 'cross', FIELD)).toBe('new document')

  // A document of another site: the frame moves to another process, and its old session is gone.
  await navigate(`http://127.0.0.1:${port}/agent-frame-same`)
  const moved = await fields(2)
  expect(moved).not.toBe(sameSite)
  await gone(sameSite)
  await agent(skiff, 'tabs.type', tab.id, { ref: moved, text: 'third document' })
  expect(await inFrame(skiff, FRAMES, 'cross', FIELD)).toBe('third document')
})

test('files go into a file input of a cross-site frame, directly or through the control that opens its chooser, and a scroll by ref scrolls the frame under it', async ({ skiff }) => {
  const tab = await framesTab(skiff)
  const files = (code) => inFrame(skiff, FRAMES, 'cross', `Array.from(document.getElementById(${JSON.stringify(code)}).files, (f) => f.name).join()`)
  await withFiles({ 'one.txt': '1', 'two.txt': '2' }, async ([one, two]) => {
    const input = await agent(skiff, 'tabs.upload', tab.id, { ref: await refOf(skiff, tab.id, /button "Cross file"/), files: [one] })
    expect(input.uploaded).toEqual(['one.txt'])
    expect(await files('file')).toBe('one.txt')
    // The file lands in the frame's hidden input, through the chooser the button opens in the frame's own process.
    const chosen = await agent(skiff, 'tabs.upload', tab.id, { ref: await refOf(skiff, tab.id, /button "Cross attach"/), files: [two] })
    expect(chosen.uploaded).toEqual(['two.txt'])
    expect(await files('hidden')).toBe('two.txt')
  })

  const pane = (code) => inFrame(skiff, FRAMES, 'cross', `document.getElementById('pane').${code}`)
  expect(await pane('scrollTop')).toBe(0)
  await agent(skiff, 'tabs.scroll', tab.id, { ref: await refOf(skiff, tab.id, /button "Pane go"/), dy: 60 })
  // The frame's own scroll position follows the wheel a frame later when the page is hidden.
  await expect.poll(() => pane('scrollTop')).toBeGreaterThan(0)
})

test('snapshots and clicks while a frame keeps moving to another process do not fail, hang or lose the page', async ({ skiff }) => {
  const route = '/agent-frames?churn'
  const tab = await skiff.rpc('tabs.create', { url: href(skiff, route), agent: 'bb' })
  for (let i = 0; i < 25; i++) {
    const { text } = await agent(skiff, 'tabs.snapshot', tab.id)
    expect(text).toContain('e1 button "Top go"')
  }
  await agent(skiff, 'tabs.click', tab.id, { ref: 'e1' })
  expect(await inPage(skiff, route, CLICKS)).toBe('["top"]')
})

const near = (colour, want) => colour.every((v, i) => Math.abs(v - want[i]) < 24)
// The JPEG's colour at points of the picture.
const coloursAt = (skiff, data, points) => skiff.app.evaluate(({ nativeImage }, [data, points]) => {
  const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'))
  const { width } = image.getSize()
  const bitmap = image.toBitmap()
  return points.map(([x, y]) => { const i = (y * width + x) * 4; return [bitmap[i + 2], bitmap[i + 1], bitmap[i]] })
}, [data, points])

// A second Skiff with no debugger of Playwright's attached: that keeps a hidden page rendering and hid this bug.
test('a screenshot of an agent tab that is not on screen shows the frames in it, cross-site ones too, every time', async ({ skiff }) => {
  await withStandaloneSkiff(skiff, async (rpc) => {
    const tab = await rpc('tabs.create', { url: skiff.origin + FRAMES, agent: 'bb' })
    await expect.poll(async () => (await rpc('tabs.snapshot', { tabId: tab.id, agent: 'bb' })).text).toContain('Leaf go')
    // The frames are half the page wide each, the cross-site one from x 640 to 1280 and y 120 to 420, magenta but for its fields and the frame in it.
    const MAGENTA = [0xe9, 0x1e, 0x8c]
    const seen = []
    const shoot = async () => {
      const shot = await rpc('tabs.screenshot', { tabId: tab.id, agent: 'bb' })
      seen.push(...await coloursAt(skiff, shot.data, [[1200, 400], [660, 410]]))
      return seen.slice(-2)
    }
    await expect.poll(async () => (await shoot()).every((c) => near(c, MAGENTA))).toBe(true)
    seen.length = 0
    for (let i = 0; i < 12; i++) await shoot()
    expect(seen.filter((c) => !near(c, MAGENTA)), 'pictures where the cross-site frame is not drawn').toEqual([])
  })
})
