'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createConversations, fold, emptyLog, interaction, commandLine, tabsIn } = require('../src/conversation')

const ev = (seq, type, data) => ({ seq, type, createdAt: 1000 + seq, data })
const EVENTS = [
  ev(1, 'client/turn/requested', { initiator: 'user', source: 'composer', input: [{ type: 'text', text: 'Why does the deploy fail?' }], execution: { model: 'claude-opus-5-5', reasoningLevel: 'high', serviceTier: 'default', permissionMode: 'auto' } }),
  ev(2, 'turn/started', {}),
  ev(3, 'item/started', { item: { type: 'reasoning', id: 'r1' } }),
  ev(4, 'item/completed', { item: { type: 'reasoning', id: 'r1', content: ['thinking'] } }),
  ev(5, 'item/started', { item: { type: 'agentMessage', id: 'a1', text: '' } }),
  ev(6, 'item/agentMessage/delta', { itemId: 'a1', delta: 'Checking ' }),
  ev(7, 'item/agentMessage/delta', { itemId: 'a1', delta: 'CI first.' }),
  ev(8, 'item/started', { item: { type: 'commandExecution', id: 'c1', command: 'gh run view 1188\n--log-failed', status: 'pending', presentation: { label: { pending: 'Running command', completed: 'Ran command' } } } }),
  ev(9, 'item/commandExecution/outputDelta', { itemId: 'c1', delta: 'lots of output' }),
  ev(10, 'item/completed', { item: { type: 'commandExecution', id: 'c1', command: 'gh run view 1188\n--log-failed', status: 'completed', aggregatedOutput: 'lots of output' } }),
  ev(11, 'item/completed', { item: { type: 'agentMessage', id: 'a1', text: 'Checking CI first.' } }),
  ev(12, 'item/completed', { item: { type: 'fileChange', id: 'f1', changes: [{ path: '/repo/src/config.ts', kind: 'update' }], status: 'completed' } }),
  ev(13, 'turn/completed', {})
]

test('the log folds into what was said and done, without reasoning or command output', () => {
  const model = emptyLog()
  assert.equal(fold(model, EVENTS), true)
  assert.equal(model.seq, 13)
  assert.equal(model.running, false)
  assert.deepEqual(model.execution, { model: 'claude-opus-5-5', reasoningLevel: 'high', serviceTier: 'default', permissionMode: 'auto' })
  assert.deepEqual(model.items.map((i) => [i.kind, i.text ?? i.detail]), [
    ['user', 'Why does the deploy fail?'],
    ['agent', 'Checking CI first.'],
    ['tool', 'gh run view 1188'],
    ['tool', 'config.ts']
  ])
  assert.equal(model.items[2].label, 'Ran command')
  assert.equal(model.items[1].live, false)
  assert.ok(!JSON.stringify(model.items).includes('lots of output'))
})

test('a page folded twice changes nothing, and a streaming message grows as its deltas arrive', () => {
  const model = emptyLog()
  fold(model, EVENTS.slice(0, 7))
  assert.equal(model.running, true)
  assert.equal(model.items[1].text, 'Checking CI first.')
  assert.equal(model.items[1].live, true)
  assert.equal(fold(model, EVENTS.slice(0, 7)), false)
  assert.equal(model.items.length, 2)
})

test('a message with only attachments is kept, a system turn with nothing to read is not', () => {
  const model = emptyLog()
  fold(model, [
    ev(1, 'client/turn/requested', { initiator: 'user', input: [{ type: 'image', path: '/tmp/a/shot.png' }] }),
    ev(2, 'client/turn/requested', { initiator: 'system', input: [] })
  ])
  assert.deepEqual(model.items.map((i) => i.attachments), [[{ type: 'image', name: 'shot.png' }]])
})

test('interactions keep what the panel needs to answer them', () => {
  assert.deepEqual(interaction({ id: 'i1', createdAt: 5, payload: { kind: 'approval', subject: { kind: 'command', itemId: 'x', command: 'vercel env add X preview', cwd: null, actions: [], sessionGrant: null }, reason: null, availableDecisions: ['allow_once', 'allow_for_session', 'deny'] } }),
    { id: 'i1', kind: 'approval', at: 5, subject: 'command', detail: 'vercel env add X preview', reason: '', decisions: ['allow_once', 'allow_for_session', 'deny'] })
  const q = interaction({ id: 'i2', payload: { kind: 'user_question', questions: [{ id: 'q1', prompt: 'Which URL?', multiSelect: false, allowFreeText: true, options: [{ value: 'a', label: 'api.staging' }] }] } })
  assert.deepEqual(q.questions, [{ id: 'q1', prompt: 'Which URL?', multi: false, free: true, options: [{ value: 'a', label: 'api.staging' }] }])
})

test('sending passes every choice to bb thread tell, with the text on stdin', async () => {
  const calls = []
  const run = async (args, opts) => { calls.push({ args, input: opts?.input }); return args[1] === 'tell' ? '{"delivery":"sent"}' : '[]' }
  const c = createConversations({ run })
  const out = await c.send('thr_abc', { text: "it's 'quoted'", model: 'claude-sonnet-5-5', reasoningLevel: 'max', serviceTier: 'fast', permissionMode: 'accept-edits', mode: 'queue', plan: true, sendAt: '10m', files: ['/a/b.json'], images: ['/a/c.png'] })
  assert.deepEqual(out, { delivery: 'sent' })
  assert.deepEqual(calls[0].args, ['thread', 'tell', 'thr_abc', '--message-file', '-', '--json', '--model', 'claude-sonnet-5-5', '--reasoning-level', 'max', '--service-tier', 'fast', '--permission-mode', 'accept-edits', '--mode', 'queue', '--send-at', '10m', '--plan', '--file', '/a/b.json', '--image', '/a/c.png'])
  assert.equal(calls[0].input, "it's 'quoted'")
  c.stopAll()
})

test('answers go to the matching bb interactions command', async () => {
  const calls = []
  const c = createConversations({ run: async (args) => { calls.push(args); return '{}' } })
  await c.resolve('thr_a', 'int_1', 'answer', { answers: { q1: 'a', q2: ['x', 'y'] }, texts: { q3: 'free', q4: ' ' } })
  await c.resolve('thr_a', 'int_2', 'session')
  await c.resolve('thr_a', 'int_3', 'deny')
  assert.deepEqual(calls.filter((a) => a[1] === 'interactions'), [
    ['thread', 'interactions', 'answer', 'int_1', 'thr_a', '--json', '--choice', 'q1=a', '--choice', 'q2=x', '--choice', 'q2=y', '--text', 'q3=free'],
    ['thread', 'interactions', 'grant', 'int_2', 'thr_a', '--scope', 'session', '--json'],
    ['thread', 'interactions', 'deny', 'int_3', 'thr_a', '--json']
  ])
  assert.throws(() => c.resolve('thr_a', 'int_4', 'explode'), /Unknown answer/)
  c.stopAll()
})

test('watching reads the whole log in pages, then the thread, its questions, queue and provider', async () => {
  const pages = { 0: Array.from({ length: 2000 }, (_, i) => ev(i + 1, 'turn/started', {})), 2000: EVENTS.map((e) => ({ ...e, seq: e.seq + 2000 })) }
  const runs = []
  const run = async (args) => {
    runs.push(args.slice(0, 3).join(' '))
    if (args[1] === 'log') return JSON.stringify(pages[args[args.indexOf('--after-seq') + 1]] || [])
    if (args[1] === 'show') return JSON.stringify({ thread: { title: 'Fix deploy', status: 'idle', providerId: 'claude-code' }, environment: { id: 'env_1', path: '/repo', hostId: 'host_1' } })
    if (args[0] === 'provider' && args[1] === 'list') return JSON.stringify([{ id: 'claude-code', displayName: 'Claude Code', capabilities: { permissionModes: ['accept-edits', 'auto', 'full'] }, reasoningLevels: [{ id: 'high', label: 'High' }], serviceTiers: [{ id: 'default', label: 'Default' }, { id: 'fast', label: 'Fast' }], composerActions: [{ kind: 'plan' }] }])
    if (args[0] === 'provider') return JSON.stringify([{ model: 'claude-opus-5-5', displayName: 'Opus 5.5', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }])
    if (args[1] === 'interactions') return JSON.stringify([{ id: 'int_1', status: 'pending', payload: { kind: 'user_question', questions: [{ id: 'q', prompt: 'Sure?', multiSelect: false, allowFreeText: false, options: [{ value: 'y', label: 'Yes' }] }] } }, { id: 'int_0', status: 'resolved', payload: { kind: 'approval' } }])
    if (args[1] === 'queue') return JSON.stringify([{ id: 'q_1', content: [{ type: 'text', text: 'later' }], sendAt: 99, waitingOn: { kind: 'turn' }, failureReason: null }])
    if (args[1] === 'commands') return JSON.stringify({ commands: [{ name: 'plan', description: 'Plan first\nmore' }] })
    return '[]'
  }
  const pushed = []
  const c = createConversations({ run, push: (thread, snap) => pushed.push([thread, snap]) })
  const snap = await c.watch('thr_a', 't1', true)
  assert.equal(snap.title, 'Fix deploy')
  assert.equal(snap.provider.name, 'Claude Code')
  assert.equal(snap.provider.plan, true)
  assert.deepEqual(snap.provider.permissionModes, ['accept-edits', 'auto', 'full'])
  assert.deepEqual(snap.models, [{ id: 'claude-opus-5-5', name: 'Opus 5.5', default: true, efforts: ['high'] }])
  assert.equal(snap.items.length, 4)
  assert.deepEqual(snap.interactions.map((i) => i.id), ['int_1'])
  assert.deepEqual(snap.queue, [{ id: 'q_1', text: 'later', attachments: 0, sendAt: 99, waiting: 'turn', failure: null }])
  assert.deepEqual(snap.commands, [{ name: 'plan', description: 'Plan first' }])
  assert.equal(runs.filter((r) => r === 'thread log thr_a').length, 2)
  assert.ok(runs.includes('provider models claude-code'))
  assert.equal(pushed.length, 1)
  c.unwatch('t1')
  c.stopAll()
})

test('a failing bb shows as an error on the conversation, not a crash', async () => {
  const c = createConversations({ run: async () => { throw Object.assign(new Error('Thread thr_x not found'), { code: 'unavailable' }) } })
  const snap = await c.watch('thr_x', 't1', false)
  assert.equal(snap.error, 'Thread thr_x not found')
  assert.equal(snap.loaded, false)
  c.stopAll()
})

test('a message sent from Skiff is marked as Skiff\'s when it comes back in the log', async () => {
  let events = []
  const run = async (args) => (args[1] === 'log' ? JSON.stringify(events) : args[1] === 'show' ? '{"thread":{}}' : args[1] === 'tell' ? '{}' : '[]')
  const c = createConversations({ run })
  await c.watch('thr_a', 't1', true)
  await c.send('thr_a', { text: 'Do not touch production' })
  events = [ev(1, 'client/turn/requested', { input: [{ type: 'text', text: 'Do not touch production' }] }), ev(2, 'client/turn/requested', { input: [{ type: 'text', text: 'typed in bb' }] })]
  await c.refresh('thr_a')
  assert.deepEqual(c.snapshotOf('thr_a').items.map((i) => Boolean(i.skiff)), [true, false])
  c.stopAll()
})

test('attachments are stored privately under the data folder with a safe name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-conv-'))
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const c = createConversations({ run: async () => '[]', dir })
  const file = c.store('../../etc/passwd', Buffer.from('x'))
  assert.ok(file.startsWith(path.join(dir, 'attachments')))
  assert.equal(path.basename(file), '.._.._etc_passwd'.replace(/^\.+/, ''))
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.throws(() => c.store('big', Buffer.alloc(26 * 1024 * 1024)), /larger than 25 MB/)
})

test('a step of the Skiff skill reads as what it did, and names the tabs it touched', () => {
  const call = `skiff() { d="\${SKIFF_DATA:-$HOME/Library/Application Support/Skiff}"; p=\${2:-'{}'}
  curl -sS -X POST "http://127.0.0.1:1/rpc" \\
    -H "Authorization: Bearer x" \\
    -d "{}"; }
skiff tabs.click '{"tabId":"t9f84fcc1","agent":"Claude","ref":"e12"}'`
  assert.equal(commandLine(call), 'click e12')
  assert.deepEqual(tabsIn(call), ['t9f84fcc1'])
  assert.equal(commandLine(`skiff tabs.type '{"tabId":"t1","ref":"e3","text":"select 1"}'`), 'type "select 1"')
  assert.equal(commandLine(`skiff tabs.create "{\\"url\\":\\"https://example.com/a\\",\\"agent\\":\\"C\\"}"`), 'open example.com/a')
  assert.equal(commandLine('gh run view 1188 --log-failed\nmore'), 'gh run view 1188 --log-failed')
  assert.deepEqual(tabsIn('gh run view 1188'), [])
})
