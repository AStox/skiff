'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFile, execFileSync } = require('node:child_process')
const log = require('./log').scope('machines')

const TIMEOUT = 8000
const loginShell = () => (!process.env.SHELL || /(nologin|false)$/.test(process.env.SHELL) ? '/bin/sh' : process.env.SHELL)
// The ssh host alias of a bb machine: its name lowercased, each run of other characters turned into one "-".
const aliasOf = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
// Single quotes make the text one literal word for the shell that reads it.
const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`
const winQuote = (arg) => (/[\s"&|<>^()']/.test(String(arg)) ? `"${String(arg).replace(/"/g, '\\"')}"` : String(arg))
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '')

// Translates POSIX-style leading VAR=val env assignments and single-quoted arguments for cmd.exe.
function prepareWinCommand(command) {
  let rest = String(command || '').trimStart()
  const env = {}
  while (true) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(?:'([^']*)'|"([^"]*)"|(\S+))\s+/.exec(rest)
    if (!match) break
    env[match[1]] = match[2] ?? match[3] ?? match[4]
    rest = rest.slice(match[0].length)
  }
  let out = ''
  let inSingle = false
  let inDouble = false
  let buf = ''
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]
    if (inSingle) {
      if (ch === "'") {
        out += `"${buf.replace(/\r?\n/g, ' ').replace(/"/g, '\\"')}"`
        buf = ''
        inSingle = false
      } else buf += ch
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      out += ch
    } else if (ch === "'" && !inDouble) {
      inSingle = true
    } else {
      out += ch
    }
  }
  if (inSingle) out += `'${buf}`
  return { command: out, env }
}

function spawnCommand(command, opts = {}) {
  if (process.platform === 'win32') {
    const prepared = prepareWinCommand(command)
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${prepared.command}"`], {
      ...opts,
      env: { ...process.env, ...opts.env, ...prepared.env },
      windowsHide: true,
      windowsVerbatimArguments: true,
      detached: false
    })
  }
  return spawn(loginShell(), ['-lc', command], opts)
}

function execCommand(command, opts = {}, cb) {
  if (process.platform === 'win32') {
    const prepared = prepareWinCommand(command)
    return execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${prepared.command}"`], {
      ...opts,
      env: { ...process.env, ...opts.env, ...prepared.env },
      windowsHide: true,
      windowsVerbatimArguments: true
    }, cb)
  }
  return execFile(loginShell(), ['-lc', command], opts, cb)
}

function killTree(child) {
  if (!child) return
  if (process.platform === 'win32') {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 })
        return
      } catch {}
    }
    try { child.kill() } catch {}
    return
  }
  try {
    process.kill(-child.pid)
  } catch {
    try { child.kill() } catch {}
  }
}

// bb's machines, from `bb machine list --json` run in the user's shell (bb is on its PATH, not necessarily Skiff's).
// The machine this app runs on is the one whose id is in ~/.bb-machines/*/host-id. Without bb the list is just this machine.
function createMachines({ home = os.homedir(), bb = 'bb', run = (command) => new Promise((resolve, reject) => execCommand(command, { timeout: TIMEOUT, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => (error ? reject(error) : resolve(stdout)))) } = {}) {
  let localId = ''
  let remote = []
  let fetched = false
  let inflight = null

  function readLocal() {
    const root = path.join(home, '.bb-machines')
    try {
      for (const folder of fs.readdirSync(root)) {
        const id = fs.readFileSync(path.join(root, folder, 'host-id'), 'utf8').trim()
        if (id) return id
      }
    } catch {}
    return ''
  }

  async function refresh() {
    localId = readLocal()
    let found = []
    try {
      const list = JSON.parse(await run(`${process.platform === 'win32' ? winQuote(bb) : bb} machine list --json`))
      found = (Array.isArray(list) ? list : []).filter((m) => m && typeof m.id === 'string' && typeof m.name === 'string' && aliasOf(m.name)).map((m) => ({ id: text(m.id, 200), name: text(m.name, 100), status: text(m.status, 40) || 'unknown' }))
    } catch (e) {
      log.warn('bb machine list failed', { err: e.message })
    }
    remote = found
    fetched = true
  }

  // A refresh is shared by callers that arrive while it runs.
  function load() {
    inflight ??= refresh().finally(() => { inflight = null })
    return inflight
  }

  const here = { id: '', name: process.platform === 'win32' ? 'This PC' : 'This Mac', status: 'connected', local: true, alias: '' }
  const all = () => [here, ...remote.filter((m) => !localId || m.id !== localId).map((m) => ({ ...m, local: false, alias: aliasOf(m.name) }))]

  localId = readLocal()
  return {
    // {id, name, status, local, alias} with this machine first (id ''); the machine ids chats store are these ids.
    async list({ refresh: force = false } = {}) {
      if (force || !fetched) await load()
      return all()
    },
    // Folds this machine's own bb id into '' so a chat never ssh-es to itself.
    normalize: (id) => (!id || id === localId ? '' : id),
    // A known remote machine, refreshing the list once when the id is not in it yet.
    async find(id) {
      if (!remote.some((m) => m.id === id)) await load()
      return all().find((m) => !m.local && m.id === id) || null
    }
  }
}

module.exports = { createMachines, aliasOf, quote, winQuote, loginShell, prepareWinCommand, spawnCommand, execCommand, killTree }
