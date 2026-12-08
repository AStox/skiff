'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDriver, pageText, parseReply, RULES } = require('../src/driver')
const { createDriverAgent, driverCommand, choices, resolve, LEAN } = require('../src/driver-agent')

// A scripted model: each turn answers with the next reply; every prompt is kept.
function model(replies) {
  const prompts = []
  const ask = async (text) => {
    prompts.push(text)
    const r = replies.shift()
    return typeof r === 'string' ? r : JSON.stringify(r)
  }
  return { ask, prompts }
}
const page = (extra) => ({ url: 'https://shop.example/cart', title: 'Cart', refs: 3, ...extra })
function actions(answers = {}) {
  const calls = []
  const act = async (name, params) => {
    calls.push([name, params])
    const a = answers[name]
    if (typeof a === 'function') return a(params)
    return a ?? page({ changed: 'Nothing on the page changed.' })
  }
  return { act, calls }
}

test('a task runs turn by turn: the actions of a turn run in order, and only the last answers with the page', async () => {
  const m = model([
    { actions: [{ do: 'type', ref: 'e3', text: 'Ada', clear: true }, { do: 'type', ref: 'e4', text: 'ada@example.com' }, { do: 'click', ref: 'e9' }] },
    '```json\n{"done": "Submitted; the page says \\"Thanks, Ada\\"."}\n```'
  ])
  const a = actions({ snapshot: page({ text: 'e3 textbox "Name"\ne4 textbox "Email"\ne9 button "Send"' }), click: page({ changed: '+ status "Thanks, Ada"' }) })
  const out = await createDriver({ act: a.act, ask: m.ask }).run({ task: 'Sign up as Ada' })
  assert.deepEqual([out.ok, out.result, out.turns], [true, 'Submitted; the page says "Thanks, Ada".', 2])
  assert.deepEqual(a.calls, [
    ['snapshot', {}],
    ['type', { ref: 'e3', text: 'Ada', clear: true, look: false }],
    ['type', { ref: 'e4', text: 'ada@example.com', clear: false, look: false }],
    ['click', { ref: 'e9', look: true }]
  ])
  // The typed text never shows in the steps, only its length.
  assert.deepEqual(out.steps.map(({ ms, ...s }) => s), [{ do: 'type', ref: 'e3', chars: 3 }, { do: 'type', ref: 'e4', chars: 15 }, { do: 'click', ref: 'e9' }])
  // The first prompt carries the rules, the task and the page; the next only the change.
  assert.ok(m.prompts[0].startsWith(RULES))
  assert.match(m.prompts[0], /Task: Sign up as Ada\n\nThe page now:\n"Cart" https:\/\/shop.example\/cart\ne3 textbox "Name"/)
  assert.equal(m.prompts[1], 'The page now:\n"Cart" https://shop.example/cart\n+ status "Thanks, Ada"')
})

test('an agent that has the rules as its system prompt is not sent them again; actions and done in one answer end the task in one turn', async () => {
  const m = model([{ actions: [{ do: 'click', ref: 'e1' }], done: 'Accepted the cookies.' }])
  const out = await createDriver({ act: actions().act, ask: m.ask, rules: false }).run({ task: 'Accept the cookies' })
  assert.deepEqual([out.ok, out.result, out.turns, out.steps.length], [true, 'Accepted the cookies.', 1, 1])
  assert.ok(m.prompts[0].startsWith('Task: Accept the cookies'))
})

test('a failed action stops the rest of its turn; the model hears which one, with the whole page again, and goes on', async () => {
  const m = model([{ actions: [{ do: 'click', ref: 'e1' }, { do: 'click', ref: 'e2' }] }, { fail: 'The button is gone.' }])
  const a = actions({ click: (p) => { if (p.ref === 'e1') throw Object.assign(new Error('Ref e1 is gone from the page'), { code: 'bad_params' }) }, snapshot: page({ text: 'e5 button "Retry"' }) })
  const out = await createDriver({ act: a.act, ask: m.ask }).run({ task: 'x' })
  assert.deepEqual([out.ok, out.result], [false, 'The button is gone.'])
  assert.deepEqual(a.calls.map((c) => c[0]), ['snapshot', 'click', 'snapshot'])
  assert.equal(m.prompts[1], 'click e1 failed: Ref e1 is gone from the page The 1 after it did not run.\nThe page now:\n"Cart" https://shop.example/cart\ne5 button "Retry"')
  assert.equal(out.steps[0].failed, 'Ref e1 is gone from the page')
})

test('the user taking the tab over ends the task at once, as it ends any agent call', async () => {
  const a = actions({ click: () => { throw Object.assign(new Error('The user has taken over this tab'), { code: 'user_has_control' }) } })
  await assert.rejects(createDriver({ act: a.act, ask: model([{ actions: [{ do: 'click', ref: 'e1' }] }]).ask }).run({ task: 'x' }), { code: 'user_has_control' })
})

test('an answer that is not JSON is sent back twice, then the task fails; typing with enter presses Enter; the step limit ends a task that goes on', async () => {
  const chatty = model(['Sure! I will click it.', 'Here you go', 'nope'])
  const out = await createDriver({ act: actions().act, ask: chatty.ask }).run({ task: 'x' })
  assert.deepEqual([out.ok, out.turns], [false, 3])
  assert.match(out.result, /did not answer with actions: nope/)
  assert.match(chatty.prompts[1], /^That was not one JSON object/)
  const a = actions()
  const m = model([{ actions: [{ do: 'type', ref: 'e2', text: 'skiff', enter: true }] }, { actions: [{ do: 'scroll', dy: 600 }] }, { actions: [{ do: 'scroll', dy: 600 }] }])
  const long = await createDriver({ act: a.act, ask: m.ask }).run({ task: 'search', maxSteps: 2 })
  assert.deepEqual(a.calls.map(([n, p]) => [n, p.look ?? null]), [['snapshot', null], ['type', false], ['press', true], ['scroll', true]])
  assert.deepEqual([long.ok, long.result], [false, 'Stopped after 2 steps without finishing'])
})

test('the reply is the one JSON object in the text; the page reads as where it is, then the change or the outline', () => {
  assert.deepEqual(parseReply('ok ```json\n{"done":"x"}\n``` bye'), { done: 'x' })
  assert.equal(parseReply('no json'), null)
  assert.equal(parseReply('[1,2]'), null)
  assert.equal(pageText(page({ changed: '~ e1 button "Saved"' })), '"Cart" https://shop.example/cart\n~ e1 button "Saved"')
  assert.equal(pageText({ url: 'https://x.example', loadFailed: 'ERR_NAME_NOT_RESOLVED' }), 'https://x.example\nThe page failed to load: ERR_NAME_NOT_RESOLVED')
  assert.equal(pageText(null), 'Done.')
})

test('omp runs lean with the rules as its system prompt; any other agent runs as configured', () => {
  const lean = driverCommand('omp acp')
  assert.equal(lean.lean, true)
  assert.ok(lean.command.startsWith(`omp acp ${LEAN.join(' ')} --system-prompt='You operate one tab`))
  assert.equal(driverCommand('/opt/bin/omp acp --foo').lean, true)
  assert.deepEqual(driverCommand('npx -y @agentclientprotocol/claude-agent-acp'), { command: 'npx -y @agentclientprotocol/claude-agent-acp', lean: false })
  assert.equal(driverCommand('ompx acp').lean, false)
})

test('Skiff picks a Haiku model, the lowest effort and the agent\'s own account, unless the setting names one the agent offers', () => {
  const found = choices([
    { id: 'model', category: 'model', currentValue: 'anthropic/claude-opus-5-5', options: [{ value: 'anthropic/claude-haiku-5-5', name: 'Haiku' }, { value: 'anthropic/claude-opus-5-5' }] },
    { id: 'thinking', category: 'thought_level', currentValue: 'high', options: [{ value: 'off' }, { value: 'auto' }, { value: 'high' }] },
    { id: 'account', currentValue: 'email:a', options: [{ value: 'email:a' }, { value: 'email:b' }] },
    { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default' }] }
  ])
  assert.deepEqual(found.account, { id: 'account', values: [{ value: 'email:a', name: 'email:a' }, { value: 'email:b', name: 'email:b' }], current: 'email:a' })
  assert.deepEqual(resolve(found, {}), { model: 'anthropic/claude-haiku-5-5', effort: 'off', account: 'email:a' })
  assert.deepEqual(resolve(found, { model: 'anthropic/claude-opus-5-5', effort: 'auto', account: 'email:b' }), { model: 'anthropic/claude-opus-5-5', effort: 'auto', account: 'email:b' })
  assert.deepEqual(resolve(found, { model: 'gone' }).model, 'anthropic/claude-haiku-5-5')
  assert.deepEqual(resolve(choices([]), {}), { model: null, effort: null, account: null })
})

test('the driver agent sets its session to the chosen model, effort and account, answers turns, and keeps a spare session ready', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-driver-'))
  let agent
  t.after(() => {
    agent?.stop()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const logFile = path.join(dir, 'log.jsonl')
  const command = `FAKE_DRIVER_LOG='${logFile}' '${process.execPath}' '${path.join(__dirname, '..', 'e2e', 'fake-driver.js')}'`
  let conf = { agent: 'fake', command, account: 'home@example.com' }
  agent = createDriverAgent({ dir: path.join(dir, 'work'), settings: () => conf })
  const s = await agent.session()
  assert.equal(s.lean, false)
  const reply = await s.ask('Task: x\n\nThe page now:\ne1 textbox "Query"\ne2 button "Save"')
  assert.deepEqual(parseReply(reply), { actions: [{ do: 'type', ref: 'e1', text: 'select 1', clear: true }, { do: 'click', ref: 'e2' }] })
  const log = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const sets = log().filter((e) => e.method === 'session/set_config_option').map((e) => [e.params.sessionId, e.params.configId, e.params.value])
  assert.deepEqual(sets.filter((x) => x[0] === 'drv-1'), [['drv-1', 'account', 'home@example.com'], ['drv-1', 'model', 'fake/haiku-5-5'], ['drv-1', 'thinking', 'off']])
  // The spare was made meanwhile, set the same way, and the next task takes it.
  await new Promise((r) => setTimeout(r, 200))
  assert.ok(log().some((e) => e.method === 'session/new' && log().filter((x) => x.method === 'session/new').length === 2))
  const status = agent.status()
  assert.deepEqual([status.status, status.model, status.effort, status.account], ['ready', 'fake/haiku-5-5', 'off', 'home@example.com'])
  assert.deepEqual(status.accounts.map((a) => a.value), ['work@example.com', 'home@example.com'])
  const next = await agent.session()
  await next.ask('Task: y\n\nThe page now:\nnothing')
  assert.equal(log().filter((e) => e.method === 'session/prompt').at(-1).params.text.startsWith('Task: y'), true)
  assert.equal(log().filter((e) => e.method === 'session/new').length, 3)
  // A different model drops the spare; a different agent command restarts the process.
  conf = { ...conf, model: 'fake/opus' }
  agent.changed()
  const third = await agent.session()
  await third.ask('Task: z')
  const used = log().find((e) => e.method === 'session/prompt' && e.params.text === 'Task: z')
  assert.ok(used)
  const z = log().filter((e) => e.method === 'session/prompt').map((e) => e.params.sessionId)
  const zid = z[z.length - 1]
  assert.deepEqual(log().filter((e) => e.method === 'session/set_config_option' && e.params.sessionId === zid).map((e) => [e.params.configId, e.params.value]), [['account', 'home@example.com'], ['thinking', 'off']])
  conf = { ...conf, command: `${command} --again` }
  agent.changed()
  await (await agent.session()).ask('Task: w')
  assert.equal(log().filter((e) => e.argv).length, 2)
})

test('without an agent the driver says so', async () => {
  const agent = createDriverAgent({ dir: os.tmpdir(), settings: () => null })
  await assert.rejects(agent.session(), { code: 'unavailable', message: /needs an agent/ })
  assert.equal(agent.status().agent, null)
})

test('stopping a task ends it while the model is still answering', async () => {
  const halt = new AbortController()
  const ask = () => new Promise(() => {})
  const running = createDriver({ act: actions().act, ask }).run({ task: 'x', signal: halt.signal })
  setTimeout(() => halt.abort(Object.assign(new Error('The user has taken over this tab'), { code: 'user_has_control' })), 20)
  await assert.rejects(running, { code: 'user_has_control' })
})
