'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { test, expect } = require('./fixtures')
const { withStandaloneSkiff } = require('./standalone')

test.use({ fixtureOptions: { bb: true } })

const THREAD = 'thr_test1'
const ev = (seq, type, data) => ({ seq, type, createdAt: Date.now() - 60000 + seq, data })
const EVENTS = [
  ev(1, 'client/turn/requested', { initiator: 'user', source: 'composer', input: [{ type: 'text', text: 'Why does the compose-dash preview deploy fail?' }], execution: { model: 'claude-opus-5-5', reasoningLevel: 'high', serviceTier: 'default', permissionMode: 'auto' } }),
  ev(2, 'turn/started', {}),
  ev(3, 'item/completed', { item: { type: 'agentMessage', id: 'a1', text: 'I will start with the **CI run**, then the `Vercel` build.' } }),
  ev(4, 'item/completed', { item: { type: 'commandExecution', id: 'c1', command: 'gh run view 1188 --log-failed', status: 'completed' } }),
  ev(5, 'item/completed', { item: { type: 'agentMessage', id: 'a2', text: 'CI is green, so it is failing in the build.' } }),
  ev(6, 'turn/completed', {})
]

// A stub bb on the login shell's PATH (~/.profile), backed by e2e/fake-bb.js and <root>/bb/state.json.
// enrolled: the bb on the PATH has no server any more, and of the two servers in ~/.bb-machines only home.example has the thread.
function fakeBb(skiff, { enrolled = false } = {}) {
  const dir = path.join(skiff.root, 'bb')
  const bin = path.join(skiff.root, 'stub-bin')
  fs.mkdirSync(path.join(dir, 'repo'), { recursive: true })
  const stub = (folder, script) => {
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'bb'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  }
  const fake = `echo "$2" >> '${path.join(dir, 'runs')}'; exec '${process.execPath}' '${path.join(__dirname, 'fake-bb.js')}' '${dir}' "$@"`
  const fail = (message) => `{ echo 'Error: ${message}' >&2; exit 1; }`
  stub(bin, enrolled ? fail('Cannot connect to BB server.') : fake)
  if (enrolled) {
    const machines = path.join(skiff.home, '.bb-machines')
    stub(path.join(machines, 'work.example', 'npm', 'bin'), fail('HTTP 404: Thread not found'))
    stub(path.join(machines, 'home.example', 'npm', 'bin'), `[ "$BB_DATA_DIR" = '${path.join(machines, 'home.example')}' ] || ${fail('Cannot connect to BB server.')}\n${fake}`)
  }
  const file = path.join(dir, 'state.json')
  fs.writeFileSync(file, JSON.stringify({ title: 'Fix the preview deploy', status: 'idle', events: EVENTS, interactions: [], queue: [], calls: [] }))
  fs.writeFileSync(path.join(skiff.home, '.profile'), `export PATH='${bin}':"$PATH"\n`)
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  return {
    path: path.join(bin, 'bb'),
    // How many times bb was started, reads included.
    runs: () => { try { return fs.readFileSync(path.join(dir, 'runs'), 'utf8').split('\n').length - 1 } catch { return 0 } },
    calls: () => read().calls,
    tells: () => read().calls.filter((c) => c.args[1] === 'tell'),
    change: (fn) => { const s = read(); fn(s); fs.writeFileSync(file, JSON.stringify(s)) }
  }
}

const shellPage = async (skiff, suffix) => {
  await expect.poll(() => skiff.app.context().pages().some((page) => page.url().endsWith(suffix))).toBe(true)
  return skiff.app.context().pages().find((page) => page.url().endsWith(suffix))
}
const pageBounds = (skiff, url) => skiff.app.evaluate(({ BrowserWindow }, url) => {
  const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().endsWith('/index.html'))
  return w.contentView.children.find((v) => v.webContents?.getURL() === url)?.getBounds() || null
}, url)

test('an agent tab in bb shows its whole conversation in its frame, and what the user sends there reaches the thread', async ({ skiff }) => {
  const bb = fakeBb(skiff)
  const url = skiff.origin + '/agent-form'
  const tab = await skiff.rpc('tabs.create', { url, agent: 'Claude', thread: THREAD })
  expect(tab.agentThread).toBe(THREAD)
  await skiff.rpc('tabs.activate', { id: tab.id })
  const frame = await shellPage(skiff, `/frame.html?tab=${tab.id}`)
  await frame.emulateMedia({ colorScheme: 'light' })

  // Open from the start: the page is narrower and the conversation is there from its first message.
  const rect = (await skiff.state()).tabs.find((t) => t.id === tab.id).desk
  const panel = Math.round(Math.min(360, Math.max(240, rect.width * 0.38)))
  const open = { x: rect.x + panel, y: rect.y + 10, width: rect.width - 10 - panel, height: rect.height - 20 }
  const folded = { x: rect.x + 44, y: rect.y + 10, width: rect.width - 54, height: rect.height - 20 }
  await expect.poll(() => pageBounds(skiff, url)).toEqual(open)
  await expect(frame.locator('#convo')).toBeVisible()
  await expect(frame.locator('#agent')).toHaveClass(/left/)

  await expect(frame.locator('.msg-agent')).toHaveCount(2)
  // Folded by hand: a 10px edge and the 44px rail, which counts what the agent says meanwhile; opened again by hand.
  await frame.locator('#convo-close').click()
  await expect.poll(() => pageBounds(skiff, url)).toEqual(folded)
  expect((await skiff.state()).tabs.find((t) => t.id === tab.id).agentPanel).toBe(false)
  await expect(frame.locator('#rail-label')).toContainText('Claude')
  await expect(frame.locator('.chat-badge')).toHaveCount(0)
  bb.change((s) => { s.events.push({ seq: 99, type: 'item/completed', createdAt: Date.now(), data: { item: { type: 'agentMessage', id: 'a9', text: 'Still looking.' } } }) })
  await expect(frame.locator('.chat-badge')).toHaveText('1', { timeout: 12_000 })
  await frame.locator('#rail-open').click()
  await expect.poll(() => pageBounds(skiff, url)).toEqual(open)
  expect((await skiff.state()).tabs.find((t) => t.id === tab.id).agentPanel).toBeUndefined()
  await expect(frame.locator('.msg-user').first()).toContainText('Why does the compose-dash preview deploy fail?')
  await expect(frame.locator('.msg-agent').first().locator('strong')).toHaveText('CI run')
  await expect(frame.locator('.tool-row')).toContainText('gh run view 1188')
  await expect(frame.locator('.convo-title')).toHaveText('Fix the preview deploy')
  await expect(frame.locator('#tb-model')).toContainText('Opus 5.5 · High')
  await expect(frame.locator('#tb-access')).toContainText('Auto')

  // A message goes to bb thread tell, and comes back in the log as the user's, from Skiff, with the agent's answer.
  await frame.locator('#composer-text').fill("Don't touch production")
  await frame.locator('#composer-text').press('Enter')
  await expect.poll(() => bb.tells().length).toBe(1)
  expect(bb.tells()[0].input).toBe("Don't touch production")
  expect(bb.tells()[0].args).toEqual(['thread', 'tell', THREAD, '--message-file', '-', '--json', '--mode', 'auto'])
  await expect(frame.locator('.msg-user.skiff')).toContainText("Don't touch production")
  await expect(frame.locator('.msg-agent').last()).toHaveText("Got it: Don't touch production")
  await expect(frame.locator('#composer-text')).toHaveValue('')

  // Model, effort, Fast, access and plan go with the next message.
  await frame.locator('#tb-model').click()
  await frame.locator('.pop-item', { hasText: 'Sonnet 5.5' }).click()
  await frame.locator('.pop-seg button', { hasText: 'Max' }).click()
  await frame.locator('.pop-item', { hasText: 'Fast' }).click()
  await expect(frame.locator('#tb-model')).toContainText('Sonnet 5.5 · Max')
  await frame.locator('#tb-access').click()
  await frame.locator('.pop-item', { hasText: 'Accept edits' }).click()
  await frame.locator('.pop-item', { hasText: 'Plan first' }).click()
  await frame.locator('#composer-text').click()
  await expect(frame.locator('#tb-plan')).toBeVisible()
  await frame.locator('#composer-text').fill('Fix the env, show me first')
  await frame.locator('#composer-send').click()
  await expect.poll(() => bb.tells().length).toBe(2)
  expect(bb.tells()[1].args).toEqual(['thread', 'tell', THREAD, '--message-file', '-', '--json', '--model', 'claude-sonnet-5-5', '--reasoning-level', 'max', '--service-tier', 'fast', '--permission-mode', 'accept-edits', '--mode', 'auto', '--plan'])
  // Plan is for one message; the rest stay.
  await expect(frame.locator('#tb-plan')).toHaveCount(0)

  // A screenshot of the tab and a pasted file are attached, and go as --image and --file.
  await frame.locator('#tb-attach').click()
  await frame.locator('#att-shot').click()
  await expect(frame.locator('.tile-att')).toHaveCount(1)
  await expect(frame.locator('.tile-att img')).toHaveAttribute('src', /^data:image\/png/)
  await frame.locator('#composer-text').evaluate((el) => {
    const data = new DataTransfer()
    data.items.add(new File(['{"build": "next build"}'], 'vercel.json', { type: 'application/json' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  await expect(frame.locator('.tile-att')).toHaveCount(2)
  await frame.locator('#composer-text').fill('This is what I see')
  await frame.locator('#composer-text').press('Enter')
  await expect.poll(() => bb.tells().length).toBe(3)
  const sent = bb.tells()[2].args
  const image = sent[sent.indexOf('--image') + 1]
  const json = sent[sent.indexOf('--file') + 1]
  expect(path.basename(image)).toBe('screenshot.png')
  expect(fs.readFileSync(image).subarray(1, 4).toString()).toBe('PNG')
  expect(fs.readFileSync(json, 'utf8')).toBe('{"build": "next build"}')
  await expect(frame.locator('.tile-att')).toHaveCount(0)

  // / lists the agent's commands; @ finds files in the thread's folder.
  await frame.locator('#composer-text').fill('/gro')
  await expect(frame.locator('#chat-pop .pop-item')).toHaveText([/groundcover-cli/])
  await frame.locator('#composer-text').press('Enter')
  await expect(frame.locator('#composer-text')).toHaveValue('/groundcover-cli ')
  await frame.locator('#composer-text').fill('compare with @conf')
  await expect(frame.locator('#chat-pop .pop-item')).toHaveText([/config\.ts/])
  await frame.locator('#composer-text').press('Tab')
  await expect(frame.locator('#composer-text')).toHaveValue('compare with @src/config.ts ')

  // Alt+Enter queues it; the queued message shows and can be deleted.
  await frame.locator('#composer-text').press('Alt+Enter')
  await expect.poll(() => bb.tells().length).toBe(4)
  expect(bb.tells()[3].args).toContain('queue')
  await expect(frame.locator('.queued')).toContainText('compare with @src/config.ts')
  await frame.locator('.queued button[aria-label="Delete the queued message"]').click()
  await expect(frame.locator('.queued')).toHaveCount(0)
  expect(bb.calls().at(-1).args.slice(0, 3)).toEqual(['thread', 'queue', 'delete'])

  // A question from the agent is answered in place.
  bb.change((s) => { s.interactions = [{ id: 'int_1', status: 'pending', payload: { kind: 'approval', subject: { kind: 'command', itemId: 'x', command: 'vercel env add NEXT_PUBLIC_API_URL preview', cwd: null, actions: [], sessionGrant: null }, reason: null, availableDecisions: ['allow_once', 'deny'] } }] })
  await expect(frame.locator('.chat-card')).toContainText('vercel env add NEXT_PUBLIC_API_URL preview', { timeout: 10_000 })
  await frame.locator('.chat-card button', { hasText: 'Allow' }).click()
  await expect(frame.locator('.chat-card')).toHaveCount(0)
  expect(bb.calls().at(-1).args).toEqual(['thread', 'interactions', 'approve', 'int_1', THREAD, '--json'])

  // Take over from the header: the agent is paused and the conversation folds, giving the page its room. Nothing is sent to bb: the agent learns from user_has_control.
  const told = bb.tells().length
  await frame.locator('#convo-take').click()
  await expect.poll(async () => (await skiff.state()).tabs.find((t) => t.id === tab.id).agentControl).toBe('user')
  await expect.poll(() => pageBounds(skiff, url)).toEqual(folded)
  await expect(frame.locator('#rail-take')).toHaveText('Give back')
  await skiff.shell.waitForTimeout(500)
  expect(bb.tells().length).toBe(told)
  // Giving back from the rail opens it again, and wakes the agent with one message.
  await frame.locator('#rail-take').click()
  await expect.poll(async () => (await skiff.state()).tabs.find((t) => t.id === tab.id).agentControl).toBe('agent')
  await expect.poll(() => pageBounds(skiff, url)).toEqual(open)
  await expect.poll(() => bb.tells().length).toBe(told + 1)
  expect(bb.tells().at(-1).input).toMatch(/^The user took over tab .* \(t\w+\) in Skiff and has now given it back to you\. The page may have changed while they had it: look at it again, then carry on with your task\.$/)
  // Opened by hand while the user has the tab, giving back with a note sends the note and the give back line as one message.
  await frame.locator('#convo-take').click()
  await expect.poll(() => pageBounds(skiff, url)).toEqual(folded)
  await frame.locator('#rail-open').click()
  await expect(frame.locator('.convo-title')).toHaveText('Claude is paused')
  await frame.locator('#composer-text').fill('Added both, carry on')
  await frame.locator('#convo-take').click()
  await expect.poll(async () => (await skiff.state()).tabs.find((t) => t.id === tab.id).agentControl).toBe('agent')
  await expect.poll(() => bb.tells().length).toBe(told + 2)
  await skiff.shell.waitForTimeout(500)
  expect(bb.tells().length).toBe(told + 2)
  expect(bb.tells().at(-1).input).toMatch(/^Added both, carry on\n\nThe user took over tab .* in Skiff and has now given it back to you\. /)
  await expect(frame.locator('#composer-text')).toHaveValue('')
  await expect(frame.locator('#convo')).toBeVisible()

  // Folded again, the page gets its room back.
  await frame.locator('#convo-close').click()
  await expect.poll(() => pageBounds(skiff, url)).toEqual(folded)
  await expect(frame.locator('.chat-badge')).toHaveCount(0)
})

test('a thread on a server this machine is enrolled with is read and answered there', async ({ skiff }) => {
  const bb = fakeBb(skiff, { enrolled: true })
  const tab = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent-form', agent: 'Claude', thread: THREAD })
  await skiff.rpc('tabs.activate', { id: tab.id })
  const frame = await shellPage(skiff, `/frame.html?tab=${tab.id}`)
  await expect(frame.locator('.msg-agent')).toHaveCount(2)
  await expect(frame.locator('.convo-title')).toHaveText('Fix the preview deploy')
  await expect(frame.locator('#tb-model')).toContainText('Opus 5.5 · High')
  await frame.locator('#composer-text').fill('Carry on')
  await frame.locator('#composer-text').press('Enter')
  await expect(frame.locator('.msg-agent').last()).toHaveText('Got it: Carry on')
  await skiff.rpc('agent.takeOver', { id: tab.id })
  await skiff.rpc('agent.giveBack', { id: tab.id })
  await expect.poll(() => bb.tells().length).toBe(2)
  expect(bb.tells()[1].input).toMatch(/has now given it back to you/)
})

test('picking an element hands the page to the user until they click, and attaches its HTML and a picture of it', async ({ skiff }) => {
  const bb = fakeBb(skiff)
  const url = skiff.origin + '/agent-form'
  const tab = await skiff.rpc('tabs.create', { url, agent: 'Claude', thread: THREAD })
  await skiff.rpc('tabs.activate', { id: tab.id })
  await skiff.rpc('tabs.setAgentPanel', { id: tab.id, open: true })
  const frame = await shellPage(skiff, `/frame.html?tab=${tab.id}`)
  await expect(frame.locator('#tb-attach')).toBeVisible()
  await frame.locator('#tb-attach').click()
  await frame.locator('#att-pick').click()
  await expect(frame.locator('.picking-note')).toContainText('Click an element')
  // The click lands in the page itself, at the Run Query button.
  const page = await skiff.page('/agent-form')
  const box = await page.locator('button', { hasText: 'Run Query' }).boundingBox()
  await page.mouse.move(box.x + 5, box.y + 5)
  await page.mouse.click(box.x + 5, box.y + 5)
  await expect(frame.locator('.tile-att')).toHaveCount(2)
  await expect(frame.locator('.tile-att .cap')).toHaveText(['button.png', 'button.html'])
  // The page's own click handler never ran.
  expect(await page.evaluate(() => document.body.innerText)).not.toContain('RAN:')
  await frame.locator('#composer-text').fill('this button')
  await frame.locator('#composer-text').press('Enter')
  await expect.poll(() => bb.tells().length).toBe(1)
  const args = bb.tells()[0].args
  const html = fs.readFileSync(args[args.indexOf('--file') + 1], 'utf8')
  expect(html).toContain('Run Query')
  expect(html).toContain('<button')

  // Escape-free cancel from the frame ends picking with nothing attached.
  await frame.locator('#tb-attach').click()
  await frame.locator('#att-pick').click()
  await expect(frame.locator('.picking-note')).toBeVisible()
  await frame.locator('.picking-note button').click()
  await expect(frame.locator('.picking-note')).toHaveCount(0)
  await expect(frame.locator('.tile-att')).toHaveCount(0)
})

test('Allow and Deny on a request for a tab each send the agent\'s bb thread one message', async ({ skiff }) => {
  const bb = fakeBb(skiff)
  const user = await skiff.rpc('tabs.create', { url: skiff.origin + '/agent-form' })
  const answer = async (allow) => {
    const pending = skiff.http('agent.requestTab', { id: user.id, agent: 'Claude', thread: THREAD })
    await expect.poll(async () => (await skiff.state()).tabs.find((t) => t.id === user.id).agentRequest).toEqual({ agent: 'Claude', thread: THREAD })
    await skiff.rpc('agent.answerTab', { id: user.id, allow })
    expect((await pending).result).toMatchObject({ allowed: allow })
  }
  await answer(false)
  await expect.poll(() => bb.tells().length).toBe(1)
  expect(bb.tells()[0].input).toMatch(/^The user denied your request to use tab .* \(t\w+\) in Skiff\. Leave that tab alone\.$/)
  await answer(true)
  await expect.poll(() => bb.tells().length).toBe(2)
  expect(bb.tells()[1].input).toMatch(/^The user allowed you to use tab .* \(t\w+\) in Skiff\. It is yours to use now: carry on with your task\.$/)
  // A request that named no thread has nowhere to send the answer.
  await skiff.rpc('agent.finish', { tabId: user.id, agent: 'Claude' })
  const plain = skiff.http('agent.requestTab', { id: user.id, agent: 'omp' })
  await expect.poll(async () => (await skiff.state()).tabs.find((t) => t.id === user.id).agentRequest).toEqual({ agent: 'omp' })
  await skiff.rpc('agent.answerTab', { id: user.id, allow: true })
  expect((await plain).result).toMatchObject({ allowed: true })
  await skiff.shell.waitForTimeout(500)
  expect(bb.tells().length).toBe(2)
})

test('a tab whose agent named no thread keeps the thick frame and rail, with nothing to open', async ({ skiff }) => {
  const url = skiff.origin + '/agent-form'
  const tab = await skiff.rpc('tabs.create', { url, agent: 'omp' })
  await skiff.rpc('tabs.activate', { id: tab.id })
  const frame = await shellPage(skiff, `/frame.html?tab=${tab.id}`)
  await expect(frame.locator('#agent-rail')).toBeVisible()
  await expect(frame.locator('#rail-open')).toHaveCount(0)
  await expect(frame.locator('#rail-take')).toHaveText('Take over')
  await expect(frame.locator('#rail-take')).toHaveAttribute('title', /Take over: omp stops/)
  await expect(skiff.rpc('tabs.setAgentPanel', { id: tab.id, open: true })).rejects.toThrow(/no agent conversation/)
  // The rail moves to the right with the setting, and the page to the left.
  const rect = (await skiff.state()).tabs.find((t) => t.id === tab.id).desk
  await expect.poll(() => pageBounds(skiff, url)).toEqual({ x: rect.x + 44, y: rect.y + 10, width: rect.width - 54, height: rect.height - 20 })
  await skiff.rpc('settings.set', { agentSide: 'right' })
  await expect.poll(() => pageBounds(skiff, url)).toEqual({ x: rect.x + 10, y: rect.y + 10, width: rect.width - 54, height: rect.height - 20 })
  await expect(frame.locator('#agent')).not.toHaveClass(/left/)
  // Taking it over from the rail.
  await frame.locator('#rail-take').click()
  await expect.poll(async () => (await skiff.state()).tabs.find((t) => t.id === tab.id).agentControl).toBe('user')
  await expect(frame.locator('#rail-label')).toContainText('paused')
  await expect(frame.locator('#rail-take')).toHaveText('Give back')
  await expect(frame.locator('#rail-take')).toHaveClass(/held/)
})

test('a conversation is read while its tab is on screen, not at all once it is out of sight, and again when it is back', async ({ skiff }) => {
  const bb = fakeBb(skiff)
  // A debugger makes every page count as visible, so this one has none.
  await withStandaloneSkiff(skiff, async (rpc) => {
    const during = async (ms) => { const n = bb.runs(); await new Promise((resolve) => setTimeout(resolve, ms)); return bb.runs() - n }
    const tab = await rpc('tabs.create', { url: `${skiff.origin}/agent-form`, agent: 'Claude', thread: THREAD })
    await rpc('tabs.activate', { id: tab.id })
    // Xvfb has no window manager, so another window can lie over the desk, and a desk wholly covered counts as out of sight.
    await rpc('ui.raise')
    await expect.poll(() => during(3000), { timeout: 20_000 }).toBeGreaterThan(0)
    await rpc('desk.hide', { id: tab.id })
    await expect.poll(() => during(4000), { timeout: 20_000 }).toBe(0)
    await rpc('tabs.activate', { id: tab.id })
    expect(await during(3000)).toBeGreaterThan(0)
  }, { SKIFF_BB: `'${bb.path}'` })
})
