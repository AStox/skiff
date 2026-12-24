'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { quote, winQuote, spawnCommand, killTree, bbFolders } = require('./machines')
const log = require('./log').scope('conversation')

// The conversation an agent running in bb is having, read and answered through the bb CLI in the user's login shell (bb is on its PATH, not necessarily Skiff's).
// Skiff keeps no copy: the thread's event log is folded into a short list of what was said and done, and anything sent goes to bb, which shows it in the thread too.

const TIMEOUT = 20000
const PAGE = 2000
// Polling while the conversation is open beside its tab, and while only its rail shows.
const OPEN_MS = 1500
const RAIL_MS = 5000
// Thread status, questions and the queue are read every few polls; the provider's models and the agent's commands less often.
const META_EVERY = 3
const CATALOG_MS = 5 * 60 * 1000
const MAX_ITEMS = 3000
const MAX_TEXT = 60000
const MAX_ATTACHMENT = 25 * 1024 * 1024
const ATTACHMENT_DAYS = 2

const clip = (text, max) => (typeof text === 'string' ? (text.length > max ? `${text.slice(0, max)}…` : text) : '')
const firstLine = (text, max) => clip(String(text || '').trim().split('\n')[0], max)

// A server is '' (the bb on the PATH, with the server it picks itself) or bb's folder for one this machine is enrolled with, which has its own bb and how to reach that server.
const folderBb = (folder) => path.join(folder, 'npm', process.platform === 'win32' ? 'bb.cmd' : 'bin/bb')
const bbServers = (home = os.homedir()) => [...bbFolders(home).filter((folder) => fs.existsSync(folderBb(folder))), '']
// Without the bb variables of whatever started Skiff: an inherited BB_CLI sends the command back to the default server.
const folderEnv = (folder) => ({ ...Object.fromEntries(Object.keys(process.env).filter((key) => key.startsWith('BB_')).map((key) => [key, undefined])), BB_DATA_DIR: folder })

function runner(bb) {
  return (args, { input, server } = {}) => new Promise((resolve, reject) => {
    const cli = server ? folderBb(server) : bb
    const cmd = process.platform === 'win32' ? [cli, ...args].map(winQuote).join(' ') : [server ? quote(cli) : cli, ...args.map(quote)].join(' ')
    const child = spawnCommand(cmd, { stdio: ['pipe', 'pipe', 'pipe'], env: server ? folderEnv(server) : {} })
    let out = ''
    let err = ''
    const timer = setTimeout(() => killTree(child), TIMEOUT)
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d })
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) return resolve(out)
      // bb prints {ok: false, error} on stdout with --json, and a sentence on stderr without.
      let message = err.trim().split('\n').filter(Boolean).slice(-1)[0] || `bb exited with ${code}`
      try { message = JSON.parse(out).error?.message || message } catch {}
      reject(Object.assign(new Error(message), { code: 'unavailable' }))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? '')
  })
}

const json = (text) => JSON.parse(text)

/* ---------- the event log, folded ---------- */

const emptyLog = () => ({ seq: 0, items: [], index: new Map(), running: false, activity: null, execution: null, dropped: 0 })

const textOf = (input) => (Array.isArray(input) ? input.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') : '')
const attachmentsOf = (input) => (Array.isArray(input) ? input.filter((part) => part && part.type !== 'text').map((part) => ({ type: part.type === 'image' || part.type === 'localImage' ? 'image' : 'file', name: path.basename(String(part.path || part.name || part.url || part.type)) })) : [])

// A call of the Skiff skill's shell function, said as what it does: `skiff tabs.click '{"tabId":..,"ref":"e5"}'` is "click e5".
function skiffCall(line) {
  const m = /^skiff\s+([a-z]+)\.([A-Za-z]+)\s*(?:'(\{.*\})'|"(\{.*\})")?/.exec(line)
  if (!m) return null
  let p = {}
  try { p = JSON.parse(m[3] || (m[4] || '{}').replace(/\\"/g, '"')) } catch {}
  const what = (p.url && p.url.replace(/^https?:\/\//, '')) || (p.text && `"${clip(p.text, 60)}"`) || p.ref || p.key || (p.steps && `${p.steps.length} steps`) || p.summary || ''
  return `${m[2] === 'create' ? 'open' : m[2]}${what ? ` ${what}` : ''}`
}

// The first line of a shell command that says what it does: the Skiff skill's function definition and curl plumbing are skipped.
function commandLine(command) {
  const lines = String(command || '').split('\n').map((l) => l.trim()).filter((l) => l && !/^(skiff\(\)|curl |-H |-d |d=|p=|\}|#)/.test(l))
  const line = lines[0] || String(command || '').trim().split('\n')[0]
  return skiffCall(line) || clip(line, 400)
}
const TAB_ID = /\\?"(?:tabId|id)\\?"\s*:\s*\\?"(t[0-9a-z]{4,})/g
const tabsIn = (text) => [...new Set([...String(text || '').matchAll(TAB_ID)].map((m) => m[1]))]

// What a tool did, in one short line: its label and the command, file or title it worked on. pending: the words for a step still running.
function toolLine(item, pending = false) {
  const label = (pending && item.presentation?.label?.pending) || item.presentation?.label?.completed || item.presentation?.label?.pending
  if (item.type === 'commandExecution') {
    const tabs = tabsIn(item.command)
    return { label: label || (pending ? 'Running a command' : 'Ran command'), detail: commandLine(item.command), ...(tabs.length && { tabs }) }
  }
  if (item.type === 'fileChange') return { label: label || 'Edited files', detail: (item.changes || []).map((c) => path.basename(String(c.path || ''))).filter(Boolean).join(', ').slice(0, 300) }
  if (item.type === 'webSearch') return { label: label || 'Searched the web', detail: firstLine(item.query, 300) }
  return { label: label || item.tool || item.type, detail: firstLine(item.presentation?.title && item.presentation.title !== item.tool ? item.presentation.title : item.tool || '', 300) }
}

function put(model, key, entry) {
  const at = model.index.get(key)
  if (at !== undefined) {
    model.items[at] = { ...model.items[at], ...entry }
    return
  }
  model.index.set(key, model.items.length)
  model.items.push(entry)
}

// Folds a page of `bb thread log --format json` events into the model, in order. Returns whether anything a reader sees changed.
function fold(model, events) {
  let changed = false
  for (const e of events) {
    if (!Number.isFinite(e?.seq) || e.seq <= model.seq) continue
    model.seq = e.seq
    const d = e.data || {}
    const at = e.createdAt || 0
    switch (e.type) {
      case 'client/turn/requested': {
        if (d.execution) model.execution = { model: d.execution.model, reasoningLevel: d.execution.reasoningLevel, serviceTier: d.execution.serviceTier, permissionMode: d.execution.permissionMode }
        const text = textOf(d.input)
        const attachments = attachmentsOf(d.input)
        if (!text && !attachments.length) break
        put(model, `u${e.seq}`, { id: `u${e.seq}`, kind: 'user', seq: e.seq, at, text: clip(text, MAX_TEXT), from: d.initiator || 'user', source: d.source || '', ...(d.senderThreadId && { sender: d.senderThreadId }), ...(attachments.length && { attachments }) })
        changed = true
        break
      }
      case 'turn/started':
        model.running = true
        changed = true
        break
      case 'turn/completed':
      case 'turn/failed':
      case 'turn/interrupted':
        model.running = false
        model.activity = null
        if (e.type !== 'turn/completed' && (d.error?.message || d.message)) put(model, `e${e.seq}`, { id: `e${e.seq}`, kind: 'error', seq: e.seq, at, text: clip(d.error?.message || d.message, 2000) })
        changed = true
        break
      case 'item/started': {
        const item = d.item
        if (!item?.id || item.type === 'reasoning' || item.type === 'userMessage') break
        if (item.type === 'agentMessage') put(model, item.id, { id: item.id, kind: 'agent', seq: e.seq, at, text: clip(item.text || '', MAX_TEXT), live: true })
        else {
          const line = toolLine(item, true)
          model.activity = line
          put(model, item.id, { id: item.id, kind: 'tool', seq: e.seq, at, ...line, live: true })
        }
        changed = true
        break
      }
      case 'item/agentMessage/delta': {
        const i = model.index.get(d.itemId)
        if (i === undefined || typeof d.delta !== 'string') break
        model.items[i] = { ...model.items[i], text: clip(model.items[i].text + d.delta, MAX_TEXT) }
        changed = true
        break
      }
      case 'item/completed': {
        const item = d.item
        if (!item?.id || item.type === 'userMessage') break
        if (item.type === 'reasoning') break
        if (item.type === 'agentMessage') {
          if (!item.text && !model.index.has(item.id)) break
          put(model, item.id, { id: item.id, kind: 'agent', at, text: clip(item.text || '', MAX_TEXT), live: false, ...(!model.index.has(item.id) && { seq: e.seq }) })
        } else {
          put(model, item.id, { id: item.id, kind: 'tool', at, ...toolLine(item), status: item.status || 'completed', live: false, ...(!model.index.has(item.id) && { seq: e.seq }) })
          if (model.activity) model.activity = null
        }
        changed = true
        break
      }
      default:
    }
  }
  if (model.items.length > MAX_ITEMS) {
    const drop = model.items.length - MAX_ITEMS
    model.dropped += drop
    model.items.splice(0, drop)
    model.index = new Map(model.items.map((item, i) => [item.id, i]))
  }
  return changed
}

/* ---------- what the panel is sent ---------- */

function provider(list, id) {
  const p = (Array.isArray(list) ? list : []).find((x) => x.id === id)
  if (!p) return { id, name: id }
  return {
    id,
    name: p.displayName || id,
    tint: p.strings?.iconTint?.light || null,
    reasoningLevels: (p.reasoningLevels || []).map((r) => ({ id: r.id, label: r.label || r.id, ...(r.description && { description: r.description }) })),
    serviceTiers: (p.serviceTiers || []).map((t) => ({ id: t.id, label: t.label || t.id, ...(t.description && { description: t.description }) })),
    permissionModes: p.capabilities?.permissionModes || [],
    plan: (p.composerActions || []).some((a) => a.kind === 'plan'),
    planCopy: p.strings?.planModeCopy || ''
  }
}

const models = (list) => (Array.isArray(list) ? list : []).map((m) => ({ id: m.model || m.id, name: m.displayName || m.model || m.id, ...(m.isDefault && { default: true }), efforts: (m.supportedReasoningEfforts || []).map((r) => r.reasoningEffort).filter(Boolean), ...(m.supportedServiceTiers && { tiers: m.supportedServiceTiers }) }))

function interaction(x) {
  const p = x.payload || {}
  const base = { id: x.id, kind: p.kind, at: x.createdAt }
  if (p.kind === 'approval') {
    const s = p.subject || {}
    const detail = s.kind === 'command' ? s.command : s.kind === 'plan' ? s.plan : s.kind === 'file_change' ? s.writeScope : s.kind === 'tool_use' ? s.presentation?.title || s.tool : s.kind === 'permission_grant' ? s.toolName : ''
    return { ...base, subject: s.kind, detail: clip(detail || '', 6000), reason: p.reason || '', decisions: p.availableDecisions || ['allow_once', 'deny'] }
  }
  if (p.kind === 'user_question') return { ...base, questions: (p.questions || []).map((q) => ({ id: q.id, prompt: q.prompt, multi: Boolean(q.multiSelect), free: Boolean(q.allowFreeText), options: (q.options || []).map((o) => ({ value: o.value, label: o.label, ...(o.description && { description: o.description }) })) })) }
  return { ...base, title: p.title || 'The agent needs an answer in bb' }
}

const queued = (q) => ({ id: q.id, text: clip(textOf(q.content), 2000), attachments: attachmentsOf(q.content).length, sendAt: q.sendAt ?? null, waiting: q.waitingOn ? String(q.waitingOn.kind || q.waitingOn) : null, failure: q.failureReason ? String(q.failureReason.message || q.failureReason.kind || q.failureReason) : null })

/* ---------- the bridge ---------- */

function createConversations({ bb = 'bb', run = runner(bb), servers = () => [''], dir, push = () => {}, now = () => Date.now() } = {}) {
  const threads = new Map()
  // thread -> the server that has it (a promise), kept until a read or a message there fails.
  const homes = new Map()
  // What a server offers, by server and command: {list, at}.
  const catalog = new Map()
  const sentByUs = new Set()

  if (dir) sweepAttachments()

  function entry(thread) {
    let t = threads.get(thread)
    if (!t) {
      t = { thread, log: emptyLog(), meta: null, interactions: [], queue: [], commands: [], commandsAt: 0, error: null, watchers: new Map(), timer: null, tick: 0, inflight: null, loaded: false }
      threads.set(thread, t)
    }
    return t
  }

  // Only the server that has a thread knows its id, so all are asked and the one that answers is it.
  async function locate(thread) {
    const all = servers()
    if (all.length === 1) return all[0]
    try {
      return await Promise.any(all.map((server) => run(['thread', 'show', thread, '--json'], { server }).then(() => server)))
    } catch (e) {
      const said = all.map((server, i) => `${path.basename(server) || 'bb on this machine'}: ${e.errors[i].message}`)
      throw Object.assign(new Error(`Thread not found on any bb server (${said.join('; ')})`), { code: 'unavailable' })
    }
  }

  function serverOf(thread) {
    if (!homes.has(thread)) homes.set(thread, locate(thread).catch((e) => { homes.delete(thread); throw e }))
    return homes.get(thread)
  }

  const ask = async (thread, args, opts) => run(args, { ...opts, server: await serverOf(thread) })

  async function readLog(t) {
    let changed = false
    for (let page = 0; page < 50; page++) {
      const events = json(await ask(t.thread, ['thread', 'log', t.thread, '--format', 'json', '--limit', String(PAGE), '--after-seq', String(t.log.seq)]))
      if (!Array.isArray(events)) break
      if (fold(t.log, events)) changed = true
      if (events.length < PAGE) break
    }
    return changed
  }

  async function offered(thread, args) {
    const key = [await serverOf(thread), ...args].join(' ')
    const hit = catalog.get(key)
    if (hit && now() - hit.at < CATALOG_MS) return hit.list
    const list = json(await ask(thread, args))
    catalog.set(key, { list, at: now() })
    return list
  }

  async function readMeta(t) {
    const [show, interactions, queue] = await Promise.all([
      ask(t.thread, ['thread', 'show', t.thread, '--json']).then(json),
      ask(t.thread, ['thread', 'interactions', 'list', t.thread, '--json']).then(json).catch(() => []),
      ask(t.thread, ['thread', 'queue', 'list', t.thread, '--json']).then(json).catch(() => [])
    ])
    const th = show.thread || {}
    const env = show.environment || {}
    const providerId = th.providerId
    const [providers, modelList] = await Promise.all([
      offered(t.thread, ['provider', 'list', '--json']).catch(() => []),
      providerId ? offered(t.thread, ['provider', 'models', providerId, ...(env.id ? ['--environment', env.id] : []), '--json']).catch(() => []) : []
    ])
    if (now() - t.commandsAt > CATALOG_MS) {
      t.commandsAt = now()
      t.commands = await ask(t.thread, ['thread', 'commands', t.thread, '--json']).then(json).then((r) => (r.commands || []).map((c) => ({ name: c.name, description: firstLine(c.description, 160), ...(c.argumentHint && { hint: c.argumentHint }) }))).catch(() => [])
    }
    t.meta = {
      title: th.title || th.titleFallback || '',
      status: th.runtime?.displayStatus || th.status || '',
      archived: Boolean(th.archivedAt),
      provider: provider(providers, providerId),
      models: models(modelList),
      environment: env.path ? { path: env.path, host: env.hostId || null } : null
    }
    t.interactions = (Array.isArray(interactions) ? interactions : []).filter((x) => x.status === 'pending').map(interaction)
    t.queue = (Array.isArray(queue) ? queue : []).map(queued)
  }

  function snapshot(t) {
    return {
      thread: t.thread,
      loaded: t.loaded,
      error: t.error,
      ...(t.meta || {}),
      running: t.log.running || t.meta?.status === 'active',
      activity: t.log.activity,
      execution: t.log.execution,
      dropped: t.log.dropped,
      items: t.log.items.map((item) => (item.kind === 'user' && sentByUs.has(hash(item.text)) ? { ...item, skiff: true } : item)),
      interactions: t.interactions,
      queue: t.queue,
      commands: t.commands
    }
  }

  // One read at a time per thread; a read asked for while one runs follows it.
  function poll(t, opts) {
    t.inflight = (t.inflight || Promise.resolve()).then(() => read(t, opts))
    return t.inflight
  }

  async function read(t, { meta = false } = {}) {
    try {
      const wantMeta = meta || !t.loaded || t.tick++ % META_EVERY === 0
      const [changed] = await Promise.all([readLog(t), wantMeta ? readMeta(t) : null])
      const first = !t.loaded
      t.loaded = true
      const hadError = t.error
      t.error = null
      if (changed || wantMeta || first || hadError) push(t.thread, snapshot(t))
    } catch (e) {
      homes.delete(t.thread)
      const message = e.code === 'ENOENT' ? 'bb is not installed' : e.message
      if (t.error !== message) {
        t.error = message
        log.warn('bb read failed', { thread: t.thread, err: message })
        push(t.thread, snapshot(t))
      }
    }
  }

  function schedule(t) {
    clearTimeout(t.timer)
    t.timer = null
    if (!t.watchers.size) return
    const open = [...t.watchers.values()].some(Boolean)
    t.timer = setTimeout(async () => {
      await poll(t)
      schedule(t)
    }, open ? OPEN_MS : RAIL_MS)
    t.timer.unref?.()
  }

  // key: who is looking (a tab's frame); open: whether the conversation is open there, which polls faster.
  async function watch(thread, key, open) {
    for (const [other, t] of threads) if (other !== thread && t.watchers.delete(key)) schedule(t)
    const t = entry(thread)
    const was = t.watchers.get(key)
    t.watchers.set(key, Boolean(open))
    if (!t.loaded) await poll(t)
    else if (was === undefined || (open && !was)) await poll(t, { meta: true })
    schedule(t)
    return snapshot(t)
  }

  function unwatch(key) {
    for (const t of threads.values()) if (t.watchers.delete(key)) schedule(t)
  }

  // A change made from here shows at once, without waiting for the next poll.
  async function refresh(thread) {
    const t = threads.get(thread)
    if (t) await poll(t, { meta: true })
  }

  async function act(thread, args, input) {
    const out = await ask(thread, args, { input }).catch((e) => { homes.delete(thread); throw e })
    refresh(thread).catch(() => {})
    try { return json(out) } catch { return { ok: true } }
  }

  // p: {text, model?, reasoningLevel?, serviceTier?, permissionMode?, plan?, mode?, sendAt?, files?: [path], images?: [path]}
  function sendArgs(thread, p) {
    const args = ['thread', 'tell', thread, '--message-file', '-', '--json']
    for (const [flag, key] of [['--model', 'model'], ['--reasoning-level', 'reasoningLevel'], ['--service-tier', 'serviceTier'], ['--permission-mode', 'permissionMode'], ['--mode', 'mode'], ['--send-at', 'sendAt']]) {
      if (typeof p[key] === 'string' && p[key]) args.push(flag, p[key])
    }
    if (p.plan === true) args.push('--plan')
    for (const file of p.files || []) args.push('--file', file)
    for (const image of p.images || []) args.push('--image', image)
    return args
  }

  function send(thread, p) {
    const text = String(p.text || '')
    if (text.trim()) {
      sentByUs.add(hash(text))
      if (sentByUs.size > 500) sentByUs.delete(sentByUs.values().next().value)
    }
    return act(thread, sendArgs(thread, p), text)
  }

  // action: approve, session (allow for the session), deny, grant, or answer with answers {questionId: value or [values]} and texts {questionId: text}.
  function resolve(thread, id, action, { answers = {}, texts = {} } = {}) {
    if (action === 'answer') {
      const args = ['thread', 'interactions', 'answer', id, thread, '--json']
      for (const [q, value] of Object.entries(answers)) for (const v of [].concat(value)) args.push('--choice', `${q}=${v}`)
      for (const [q, text] of Object.entries(texts)) if (String(text).trim()) args.push('--text', `${q}=${text}`)
      return act(thread, args)
    }
    if (action === 'session') return act(thread, ['thread', 'interactions', 'grant', id, thread, '--scope', 'session', '--json'])
    if (!['approve', 'deny', 'grant'].includes(action)) throw Object.assign(new Error(`Unknown answer ${action}`), { code: 'bad_params' })
    return act(thread, ['thread', 'interactions', action, id, thread, '--json'])
  }

  const stop = (thread) => act(thread, ['thread', 'stop', thread, '--json'])
  const unqueue = (thread, id) => act(thread, ['thread', 'queue', 'delete', thread, id, '--json'])
  const sendQueued = (thread, id) => act(thread, ['thread', 'queue', 'send', thread, id, '--json'])

  // Files in the thread's own folder, for @ in the composer.
  async function files(thread, query) {
    const env = threads.get(thread)?.meta?.environment
    if (!env) return []
    const out = json(await ask(thread, ['file', 'paths', env.path, '--query', String(query || ''), '--files', '--limit', '12', ...(env.host ? ['--host', env.host] : []), '--json']))
    return (out.paths || []).map((p) => ({ path: p.path, name: p.name }))
  }

  async function transcribe(thread, file, type) {
    const out = json(await ask(thread, ['voice', 'transcribe', file, '--type', type, '--json']))
    return { text: String(out.text ?? out.transcript ?? '') }
  }

  /* attachments: kept in the data folder until bb has read them, swept after a few days */

  function store(name, data) {
    if (!dir) throw Object.assign(new Error('No attachment folder'), { code: 'unavailable' })
    if (data.length > MAX_ATTACHMENT) throw Object.assign(new Error(`${name} is larger than 25 MB`), { code: 'bad_params' })
    const folder = path.join(dir, 'attachments', crypto.randomBytes(8).toString('hex'))
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    const file = path.join(folder, safeName(name))
    fs.writeFileSync(file, data, { mode: 0o600 })
    return file
  }

  function sweepAttachments() {
    const root = path.join(dir, 'attachments')
    let names = []
    try { names = fs.readdirSync(root) } catch { return }
    for (const name of names) {
      const folder = path.join(root, name)
      try { if (now() - fs.statSync(folder).mtimeMs > ATTACHMENT_DAYS * 864e5) fs.rmSync(folder, { recursive: true, force: true }) } catch {}
    }
  }

  function stopAll() {
    for (const t of threads.values()) clearTimeout(t.timer)
    threads.clear()
  }

  return { watch, unwatch, refresh, send, sendArgs, resolve, stop, unqueue, sendQueued, files, transcribe, store, stopAll, snapshotOf: (thread) => (threads.has(thread) ? snapshot(threads.get(thread)) : null) }
}

const hash = (text) => crypto.createHash('sha1').update(String(text).trim()).digest('hex')
const safeName = (name) => (String(name || 'file').replace(/[/\\\0]/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file')

module.exports = { createConversations, bbServers, fold, emptyLog, interaction, provider, models, runner, commandLine, tabsIn }
