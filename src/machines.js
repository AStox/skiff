'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFile, execFileSync } = require('node:child_process')
const log = require('./log').scope('machines')

const TIMEOUT = 8000
const loginShell = () => (!process.env.SHELL || /(nologin|false)$/.test(process.env.SHELL) ? '/bin/sh' : process.env.SHELL)
const parseSemver = (name) => {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(String(name || '').trim())
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null
}
const cmpSemverDesc = (a, b) => {
  const pa = parseSemver(a), pb = parseSemver(b)
  if (!pa && !pb) return String(b).localeCompare(String(a))
  if (!pa) return 1
  if (!pb) return -1
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i]
  return 0
}
// Packaged macOS apps launch without interactive shell rc (~/.zshrc), so version managers like nvm/fnm/volta/mise are missing from PATH when login shells run `#!/usr/bin/env node` tools like `bb`.
function nvmNodeBin(home, nvmDir) {
  const root = nvmDir || path.join(home, '.nvm')
  const versionsDir = path.join(root, 'versions', 'node')
  let versions
  try { versions = fs.readdirSync(versionsDir).filter((v) => v.startsWith('v')).sort(cmpSemverDesc) } catch { return null }
  if (!versions.length) return null
  let target = ''
  try {
    let alias = fs.readFileSync(path.join(root, 'alias', 'default'), 'utf8').trim()
    for (let hop = 0; hop < 8 && alias; hop++) {
      const aliasFile = path.join(root, 'alias', alias)
      if (!fs.existsSync(aliasFile) || !fs.statSync(aliasFile).isFile()) break
      const next = fs.readFileSync(aliasFile, 'utf8').trim()
      if (!next || next === alias) break
      alias = next
    }
    target = alias
  } catch {}
  let picked = null
  if (target && !['node', 'stable', 'default'].includes(target)) {
    const clean = target.replace(/^v/, '')
    picked = versions.find((v) => v === target || v === `v${clean}` || v.startsWith(`v${clean}.`)) || null
  }
  picked ||= versions[0]
  const bin = path.join(versionsDir, picked, 'bin')
  return fs.existsSync(bin) ? bin : null
}
function bbMachineBins(home) {
  const root = path.join(home, '.bb-machines')
  let folders = []
  try { folders = fs.readdirSync(root) } catch { return [] }
  const out = []
  for (const folder of folders) {
    out.push(path.join(root, folder, 'npm'))
  }
  return out
}
function augmentedPath(currentPath = '', { home = os.homedir(), nvmDir = process.env.NVM_DIR, platform = process.platform, env = process.env } = {}) {
  const win = platform === 'win32'
  const delim = win ? ';' : path.delimiter
  const norm = (p) => (win ? p.toLowerCase() : p)
  const existing = String(currentPath || '').split(delim).filter(Boolean)
  const seen = new Set(existing.map(norm))
  const candidates = win ? [
    path.join(home, '.bb', 'bin'),
    ...bbMachineBins(home),
    env.APPDATA ? path.join(env.APPDATA, 'npm') : null,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'bb') : null,
    path.join(home, '.volta', 'bin'),
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Volta', 'bin') : null,
    path.join(home, '.bun', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(home, 'scoop', 'shims')
  ] : [
    nvmNodeBin(home, nvmDir),
    path.join(home, '.bb', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.fnm', 'current', 'bin'),
    path.join(home, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'),
    path.join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.nodenv', 'shims'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin'
  ]
  const out = [...existing]
  for (const dir of candidates) {
    if (!dir || seen.has(norm(dir))) continue
    try { if (fs.statSync(dir).isDirectory()) { out.push(dir); seen.add(norm(dir)) } } catch {}
  }
  return out.join(delim)
}
function shellEnv(opts = {}) {
  const env = { ...process.env, ...opts.env }
  if (process.platform === 'win32') {
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH'
    const home = env.USERPROFILE || env.HOME || os.homedir()
    env[pathKey] = augmentedPath(env[pathKey], { home, platform: 'win32', env })
  } else {
    const home = env.HOME || os.homedir()
    env.PATH = augmentedPath(env.PATH, { home, nvmDir: env.NVM_DIR })
  }
  return env
}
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
      env: { ...shellEnv(opts), ...prepared.env },
      windowsHide: true,
      windowsVerbatimArguments: true,
      detached: false
    })
  }
  return spawn(loginShell(), ['-lc', command], { ...opts, env: shellEnv(opts) })
}

function execCommand(command, opts = {}, cb) {
  if (process.platform === 'win32') {
    const prepared = prepareWinCommand(command)
    return execFile(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${prepared.command}"`], {
      ...opts,
      env: { ...shellEnv(opts), ...prepared.env },
      windowsHide: true,
      windowsVerbatimArguments: true
    }, cb)
  }
  return execFile(loginShell(), ['-lc', command], { ...opts, env: shellEnv(opts) }, cb)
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
  let localIds = new Set()
  let remote = []
  let fetched = false
  let inflight = null

  function readLocal() {
    const ids = new Set()
    const root = path.join(home, '.bb-machines')
    let folders = []
    try { folders = fs.readdirSync(root) } catch { return ids }
    for (const folder of folders) {
      try {
        const id = fs.readFileSync(path.join(root, folder, 'host-id'), 'utf8').trim()
        if (id) ids.add(id)
      } catch {}
    }
    return ids
  }

  async function refresh() {
    localIds = readLocal()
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
  const all = () => [here, ...remote.filter((m) => !localIds.has(m.id)).map((m) => ({ ...m, local: false, alias: aliasOf(m.name) }))]

  localIds = readLocal()
  return {
    // {id, name, status, local, alias} with this machine first (id ''); the machine ids chats store are these ids.
    async list({ refresh: force = false } = {}) {
      if (force || !fetched) await load()
      return all()
    },
    // Folds this machine's own bb id into '' so a chat never ssh-es to itself.
    normalize: (id) => (!id || localIds.has(id) ? '' : id),
    // A known remote machine, refreshing the list once when the id is not in it yet.
    async find(id) {
      if (!remote.some((m) => m.id === id)) await load()
      return all().find((m) => !m.local && m.id === id) || null
    }
  }
}

module.exports = { createMachines, aliasOf, quote, winQuote, loginShell, prepareWinCommand, spawnCommand, execCommand, killTree, nvmNodeBin, augmentedPath }
