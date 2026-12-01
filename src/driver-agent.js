'use strict'
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const { connect } = require('./acp')
const { RULES } = require('./driver')
const log = require('./log').scope('driver')

// The fast driver's model: one of the user's own agents (Settings, Agents), so it runs on their subscription, in a process of its own beside the chats.
// omp is started lean (no tools, skills, rules or context files, the driver's rules as its system prompt), which takes a Haiku turn from about 1.1 s to 0.6 s.
// A spare session is kept ready, so a task starts without waiting for one.

const LEAN = ['--no-tools', '--no-skills', '--no-rules', '--no-context-files', '--no-extensions', '--no-lsp', '--no-title', '--no-session']
const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`
const loginShell = () => (!process.env.SHELL || /(nologin|false)$/.test(process.env.SHELL) ? '/bin/sh' : process.env.SHELL)
const err = (code, message) => Object.assign(new Error(message), { code })
// Thinking costs time and a click needs none: the first of these an agent offers is the default effort.
const LOW_EFFORTS = ['off', 'none', 'minimal', 'low']

// Whether a command starts omp's ACP server, which takes the lean flags.
const isOmp = (command) => /(^|[\s/])omp\s+acp(\s|$)/.test(String(command || ''))

// The command the driver runs: omp lean with the rules as system prompt, anything else as configured.
function driverCommand(command) {
  if (!isOmp(command)) return { command, lean: false }
  return { command: `${command} ${LEAN.join(' ')} --system-prompt=${quote(RULES)}`, lean: true }
}

// The select options of a session: model, effort (thought_level) and account (the subscription the agent signs in with).
function choices(configOptions) {
  const list = Array.isArray(configOptions) ? configOptions : []
  const pick = (test) => {
    const o = list.find((x) => x && Array.isArray(x.options) && test(x))
    if (!o) return null
    const values = o.options.flatMap((x) => (Array.isArray(x?.options) ? x.options : [x])).filter((x) => x && typeof x.value === 'string').slice(0, 200).map((x) => ({ value: x.value, name: typeof x.name === 'string' && x.name ? x.name : x.value }))
    return { id: o.id, values, current: typeof o.currentValue === 'string' ? o.currentValue : null }
  }
  return {
    model: pick((x) => x.category === 'model'),
    effort: pick((x) => x.category === 'thought_level'),
    account: pick((x) => /account/i.test(`${x.category || ''} ${x.id || ''}`))
  }
}

// What the driver uses: the setting when the agent offers it, else the recommended one: a Haiku model, the lowest effort, the agent's own account.
function resolve(found, want = {}) {
  const has = (kind, value) => Boolean(value && found[kind]?.values.some((o) => o.value === value))
  const model = has('model', want.model) ? want.model : found.model?.values.find((o) => /haiku/i.test(`${o.value} ${o.name}`))?.value || found.model?.current || null
  const effort = has('effort', want.effort) ? want.effort : LOW_EFFORTS.map((e) => found.effort?.values.find((o) => o.value.toLowerCase() === e)?.value).find(Boolean) || found.effort?.current || null
  const account = has('account', want.account) ? want.account : found.account?.current || null
  return { model, effort, account }
}

// settings(): {agent, command, model, effort, account} from Skiff's settings; null when no agent is set up.
function createDriverAgent({ dir, settings, version = '0' }) {
  let proc = null
  let spare = null
  let found = { model: null, effort: null, account: null }
  let last = { status: 'idle', error: '' }

  function stop() {
    const p = proc
    proc = null
    spare = null
    last = { status: 'idle', error: '' }
    if (!p) return
    p.rpc.close()
    try { process.kill(-p.child.pid) } catch { p.child.kill() }
  }

  function start(conf) {
    if (proc && proc.key === `${conf.agent}\n${conf.command}`) return proc.ready
    stop()
    fs.mkdirSync(dir, { recursive: true })
    const { command, lean } = driverCommand(conf.command)
    const child = spawn(loginShell(), ['-lc', command], { cwd: dir, stdio: 'pipe', detached: true })
    const started = Date.now()
    log.info('driver spawn', { agent: conf.agent, lean, pid: child.pid })
    const p = { key: `${conf.agent}\n${conf.command}`, child, lean, sessions: new Map(), tail: '' }
    child.stderr.setEncoding('utf8').on('data', (d) => { p.tail = (p.tail + d).slice(-2000) })
    const gone = (message) => {
      if (proc !== p) return
      log.warn('driver agent down', { agent: conf.agent, message: message.slice(0, 300) })
      proc = null
      spare = null
      last = { status: 'error', error: message }
      for (const s of p.sessions.values()) s.reject?.(err('unavailable', message))
    }
    child.on('error', (e) => gone(`The driver's agent could not start: ${e.message}`))
    child.on('close', (code, signal) => gone(`The driver's agent exited with code ${code ?? signal}${p.tail.trim() ? `\n${p.tail.trim().split('\n').slice(-3).join('\n')}` : ''}`))
    p.rpc = connect({
      input: child.stdout,
      output: child.stdin,
      onNotification: (method, params) => {
        const s = method === 'session/update' && p.sessions.get(params?.sessionId)
        const u = params?.update
        if (s && u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') s.text += u.content.text
      },
      // The driver never lets its agent run tools or touch files: every request is turned down.
      onRequest: (method, _params, id) => p.rpc.respond(id, method === 'session/request_permission' ? { outcome: { outcome: 'cancelled' } } : Object.assign(new Error(`Method not found: ${method}`), { code: -32601 })),
      onClose: (e) => e && gone(e.message)
    })
    proc = p
    last = { status: 'starting', error: '' }
    p.ready = (async () => {
      const init = await p.rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'skiff-driver', version } }, { timeout: 60000 })
      p.auth = Array.isArray(init?.authMethods) ? init.authMethods : []
      log.info('driver ready', { agent: conf.agent, ms: Date.now() - started })
      last = { status: 'ready', error: '' }
      return p
    })()
    p.ready.catch((e) => gone(e.message))
    return p.ready
  }

  // A session set to the driver's model, effort and account.
  async function open(p, conf) {
    const params = { cwd: dir, mcpServers: [] }
    const created = await p.rpc.request('session/new', params, { timeout: 60000 }).catch(async (e) => {
      if (e.code !== -32000 || !p.auth.length) throw e
      await p.rpc.request('authenticate', { methodId: p.auth[0].id }, { timeout: 60000 })
      return p.rpc.request('session/new', params, { timeout: 60000 })
    })
    if (typeof created?.sessionId !== 'string') throw err('unavailable', 'The driver\'s agent gave no session')
    let options = choices(created.configOptions)
    found = options
    const want = resolve(options, conf)
    for (const kind of ['account', 'model', 'effort']) {
      if (!want[kind] || !options[kind] || options[kind].current === want[kind]) continue
      const result = await p.rpc.request('session/set_config_option', { sessionId: created.sessionId, configId: options[kind].id, value: want[kind] }, { timeout: 30000 })
      options = Array.isArray(result?.configOptions) ? choices(result.configOptions) : { ...options, [kind]: { ...options[kind], current: want[kind] } }
    }
    found = options
    return { id: created.sessionId, p, key: JSON.stringify(want) }
  }

  // A ready session for one task: the spare, when it was made for the same agent and choices, else a new one; a new spare is made meanwhile.
  async function session() {
    const conf = settings()
    if (!conf) throw err('unavailable', 'The fast driver needs an agent: add one in Settings, Agents')
    const p = await start(conf)
    const taken = spare
    spare = null
    let s = await taken?.catch(() => null)
    if (!s || s.p !== p || s.key !== JSON.stringify(resolve(found, conf))) s = await open(p, conf)
    spare = open(p, conf)
    spare.catch(() => {})
    return {
      lean: p.lean,
      // One turn: the prompt in, the agent's text out.
      ask: (text) => new Promise((resolveTurn, reject) => {
        if (proc !== p) return reject(err('unavailable', last.error || 'The driver\'s agent stopped'))
        const turn = { text: '', reject }
        p.sessions.set(s.id, turn)
        p.rpc.request('session/prompt', { sessionId: s.id, prompt: [{ type: 'text', text }] }, { timeout: 0 })
          .then((r) => (r?.stopReason === 'cancelled' ? reject(err('cancelled', 'The task was stopped')) : resolveTurn(turn.text)), (e) => reject(typeof e.code === 'string' ? e : err('unavailable', e.message)))
          .finally(() => p.sessions.delete(s.id))
      }),
      cancel: () => p.rpc.notify('session/cancel', { sessionId: s.id })
    }
  }

  // Starts the agent and a spare session, so the first task and Settings' lists need not wait.
  async function warm() {
    const conf = settings()
    if (!conf) return status()
    try {
      const p = await start(conf)
      if (!spare) {
        spare = open(p, conf)
        spare.catch(() => {})
      }
      await spare
    } catch (e) {
      last = { status: 'error', error: e.message }
    }
    return status()
  }

  function status() {
    const conf = settings()
    const want = resolve(found, conf || {})
    return {
      agent: conf?.agent || null,
      status: last.status,
      ...(last.error && { error: last.error }),
      lean: isOmp(conf?.command),
      model: want.model, effort: want.effort, account: want.account,
      models: found.model?.values || null, efforts: found.effort?.values || null, accounts: found.account?.values || null
    }
  }

  // A change of agent restarts it; a change of model, effort or account only makes the next spare differently.
  function changed() {
    const conf = settings()
    if (!conf || (proc && proc.key !== `${conf.agent}\n${conf.command}`)) stop()
    else spare = null
  }

  return { session, warm, status, changed, stop }
}

module.exports = { createDriverAgent, driverCommand, choices, resolve, isOmp, LEAN }
