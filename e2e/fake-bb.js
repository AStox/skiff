'use strict'
// A stand-in for the bb CLI, enough for an agent tab's conversation: one thread whose events, questions and queue live in <dir>/state.json.
// Every call is recorded there (args, and stdin for tell), so a spec can see what Skiff sent.
const fs = require('node:fs')
const path = require('node:path')

const [dir, ...args] = process.argv.slice(2)
const file = path.join(dir, 'state.json')
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))
const write = (s) => { fs.writeFileSync(`${file}.tmp${process.pid}`, JSON.stringify(s)); fs.renameSync(`${file}.tmp${process.pid}`, file) }
const out = (value) => process.stdout.write(JSON.stringify(value))
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1] }
const flags = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []))
const stdin = () => { try { return fs.readFileSync(0, 'utf8') } catch { return '' } }

const s = read()
const input = args[1] === 'tell' ? stdin() : undefined
// Reads run side by side with Skiff's other reads, so only what changes the thread is written back (and recorded).
const changes = (args[0] === 'thread' && ['tell', 'stop'].includes(args[1])) || (['interactions', 'queue'].includes(args[1]) && args[2] !== 'list')
if (changes) s.calls.push({ args, ...(input !== undefined && { input }) })
const seq = () => (s.events.at(-1)?.seq || 0) + 1
const event = (type, data) => s.events.push({ seq: seq(), type, createdAt: Date.now(), data })

const [group, verb, third] = args
if (group === 'thread' && verb === 'log') {
  const after = Number(flag('--after-seq') || 0)
  out(s.events.filter((e) => e.seq > after).slice(0, Number(flag('--limit') || 100)))
} else if (group === 'thread' && verb === 'show') {
  out({ thread: { id: third, title: s.title, status: s.status, providerId: 'claude-code', runtime: { displayStatus: s.status } }, environment: { id: 'env_1', path: path.join(dir, 'repo'), hostId: 'host_1' } })
} else if (group === 'provider' && verb === 'list') {
  out([{ id: 'claude-code', displayName: 'Claude Code', capabilities: { permissionModes: ['accept-edits', 'auto', 'full'] }, composerActions: [{ kind: 'skills', trigger: '/' }, { kind: 'plan' }], strings: { iconTint: { light: '#D97757' }, planModeCopy: 'Claude Code will plan first.' }, reasoningLevels: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }, { id: 'max', label: 'Max' }], serviceTiers: [{ id: 'default', label: 'Default' }, { id: 'fast', label: 'Fast', description: 'Faster on Opus, at a higher cost' }] }])
} else if (group === 'provider' && verb === 'models') {
  const efforts = ['low', 'medium', 'high', 'max'].map((reasoningEffort) => ({ reasoningEffort }))
  out([{ model: 'claude-opus-5-5', displayName: 'Opus 5.5', isDefault: true, supportedReasoningEfforts: efforts }, { model: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', supportedReasoningEfforts: efforts }])
} else if (group === 'thread' && verb === 'commands') {
  out({ commands: [{ name: 'compact', description: 'Summarise the context' }, { name: 'groundcover-cli', description: 'Query prod logs' }] })
} else if (group === 'thread' && verb === 'interactions' && third === 'list') {
  out(s.interactions)
} else if (group === 'thread' && verb === 'interactions') {
  s.interactions = s.interactions.filter((x) => x.id !== args[3])
  out({ ok: true })
} else if (group === 'thread' && verb === 'queue' && third === 'list') {
  out(s.queue)
} else if (group === 'thread' && verb === 'queue') {
  const row = s.queue.find((q) => q.id === args[4])
  s.queue = s.queue.filter((q) => q.id !== args[4])
  if (third === 'send' && row) event('client/turn/requested', { initiator: 'user', source: 'cli', input: row.content })
  out({ ok: true })
} else if (group === 'thread' && verb === 'tell') {
  const content = [{ type: 'text', text: input }, ...flags('--image').map((p) => ({ type: 'image', path: p })), ...flags('--file').map((p) => ({ type: 'file', path: p }))]
  if (flag('--mode') === 'queue' || flag('--send-at')) {
    s.queue.push({ id: `qm_${s.calls.length}`, content, sendAt: flag('--send-at') ? Date.now() + 600000 : null, waitingOn: { kind: 'turn' }, failureReason: null })
    out({ delivery: 'queued' })
  } else {
    event('client/turn/requested', { initiator: 'user', source: 'cli', input: content, execution: { model: flag('--model') || 'claude-opus-5-5', reasoningLevel: flag('--reasoning-level') || 'high', serviceTier: flag('--service-tier') || 'default', permissionMode: flag('--permission-mode') || 'auto' } })
    event('item/completed', { item: { type: 'agentMessage', id: `reply${seq()}`, text: `Got it: ${input.trim()}` } })
    out({ delivery: 'sent' })
  }
} else if (group === 'thread' && verb === 'stop') {
  s.status = 'idle'
  event('turn/interrupted', {})
  out({ ok: true })
} else if (group === 'file' && verb === 'paths') {
  const q = String(flag('--query') || '').toLowerCase()
  out({ paths: ['src/config.ts', 'src/server.ts', 'vercel.json'].filter((p) => p.toLowerCase().includes(q)).map((p) => ({ kind: 'file', path: p, name: path.basename(p) })) })
} else if (group === 'voice' && verb === 'transcribe') {
  out({ text: 'dictated words' })
} else {
  process.stderr.write(`fake bb: unknown command ${args.join(' ')}\n`)
  process.exit(2)
}
if (changes) write(s)
