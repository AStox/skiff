'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const log = require('./log').scope('sync-server')

const VERSION = 1
const DEFAULT_PORT = 4789
const MAX_BYTES = 16 * 1024 * 1024
const MAX_OP_BYTES = 64 * 1024
const MAX_RECORDS = 50000
const MAX_TOKENS = 32
const AUTH_WINDOW_MS = 60e3
const AUTH_LIMIT = 30
const PING_MS = 25e3
const USERNAME = /^[a-z0-9._@+-]{1,120}$/
const BANNED = new Set(['__proto__', 'constructor', 'prototype'])
const DEVICE = /^[a-f0-9]{32}$/
const KEY_HASH = /^[a-f0-9]{64}$/
const B64U_16 = /^[A-Za-z0-9_-]{22}$/
const B64U_32 = /^[A-Za-z0-9_-]{43}$/

const fail = (status, code, message) => Object.assign(new Error(message), { status, code })
const bad = (message) => fail(400, 'bad_params', message)
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex')
const isTailscale = (ip) => /^100\.(\d+)\./.test(ip) && Number(ip.split('.')[1]) >= 64 && Number(ip.split('.')[1]) <= 127
const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)

function renameWithRetry(from, to) {
  const waits = process.platform === 'win32' ? [0, 10, 30, 60] : [0]
  for (let i = 0; i < waits.length; i++) {
    if (waits[i]) {
      const end = Date.now() + waits[i]
      while (Date.now() < end) {}
    }
    try { fs.renameSync(from, to); return } catch (error) {
      if (i === waits.length - 1 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
    }
  }
}

function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`
  let fd
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.writeFileSync(fd, JSON.stringify(value))
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    renameWithRetry(tmp, file)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    fs.rmSync(tmp, { force: true })
  }
}

function readJSON(file, fallback) {
  if (!fs.existsSync(file)) return fallback()
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function normalizeUsername(raw) {
  if (typeof raw !== 'string') throw bad('Username is required')
  const name = raw.trim().toLowerCase()
  if (!USERNAME.test(name) || BANNED.has(name)) throw bad('Username must be 1 to 120 characters (letters, digits, . _ + - @)')
  return name
}

function checkToken(raw, regex, label) {
  if (typeof raw !== 'string' || !regex.test(raw)) throw bad(`Invalid ${label}`)
  return raw
}

function normalizePublicUrl(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') throw bad('publicUrl must be a URL string')
  let url
  try { url = new URL(value.trim()) } catch { throw bad('publicUrl must be a valid HTTP or HTTPS URL') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw bad('publicUrl must be an HTTP or HTTPS URL without credentials or query parameters')
  }
  return url.href.replace(/\/+$/, '')
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BYTES) {
        req.destroy()
        reject(fail(413, 'bad_params', 'Request exceeds size limit'))
      } else chunks.push(chunk)
    })
    req.on('error', reject)
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(bad('Body must be valid JSON')) }
    })
  })
}

function scryptAuth(authKey, salt) {
  return crypto.scryptSync(Buffer.from(authKey, 'base64url'), Buffer.from(salt, 'base64url'), 32, { N: 16384, r: 8, p: 1 })
}

function createSyncServer({ dir, emit = () => {}, pingMs = PING_MS }) {
  const configFile = path.join(dir, 'config.json')
  const usersFile = path.join(dir, 'users.json')
  const accountsDir = path.join(dir, 'accounts')
  let config = { version: VERSION, enabled: false, host: '0.0.0.0', port: DEFAULT_PORT, allowRegistration: true, publicUrl: '' }
  let usersDoc = { version: VERSION, saltSecret: crypto.randomBytes(32).toString('hex'), users: Object.create(null) }
  const accounts = new Map()
  const streams = new Map()
  const authHits = new Map()
  let server = null
  let pingTimer = null
  let actualPort = null
  let started = false

  const saveConfig = () => atomic(configFile, config)
  const saveUsers = () => atomic(usersFile, { version: VERSION, saltSecret: usersDoc.saltSecret, users: usersDoc.users })
  const accountFile = (accountId) => path.join(accountsDir, `${accountId}.json`)
  const saveAccount = (accountId, data) => atomic(accountFile(accountId), data)

  function loadAccount(accountId) {
    if (accounts.has(accountId)) return accounts.get(accountId)
    const raw = readJSON(accountFile(accountId), () => ({ version: VERSION, seq: 0, items: Object.create(null) }))
    const items = Object.assign(Object.create(null), plain(raw.items) ? raw.items : {})
    const acct = { version: VERSION, seq: Number.isSafeInteger(raw.seq) ? raw.seq : 0, items }
    accounts.set(accountId, acct)
    return acct
  }

  function loadState() {
    if (fs.existsSync(configFile)) {
      const saved = readJSON(configFile, () => null)
      if (plain(saved) && saved.version === VERSION) {
        config = {
          version: VERSION,
          enabled: Boolean(saved.enabled),
          host: typeof saved.host === 'string' && saved.host ? saved.host : '0.0.0.0',
          port: Number.isInteger(saved.port) && saved.port >= 0 && saved.port <= 65535 ? saved.port : DEFAULT_PORT,
          allowRegistration: saved.allowRegistration !== false,
          publicUrl: typeof saved.publicUrl === 'string' ? saved.publicUrl : ''
        }
      }
    }
    const rawUsers = readJSON(usersFile, () => ({ version: VERSION, saltSecret: crypto.randomBytes(32).toString('hex'), users: {} }))
    const loadedUsers = Object.create(null)
    if (plain(rawUsers.users)) {
      for (const [k, v] of Object.entries(rawUsers.users)) {
        if (!BANNED.has(k) && plain(v)) loadedUsers[k] = v
      }
    }
    usersDoc = {
      version: VERSION,
      saltSecret: typeof rawUsers.saltSecret === 'string' && /^[a-f0-9]{64}$/.test(rawUsers.saltSecret) ? rawUsers.saltSecret : crypto.randomBytes(32).toString('hex'),
      users: loadedUsers
    }
  }

  function addresses() {
    const port = actualPort ?? config.port
    const tailscale = []
    const lan = []
    const ifaces = os.networkInterfaces()
    for (const entries of Object.values(ifaces)) {
      for (const entry of entries || []) {
        if (entry.family !== 'IPv4' || entry.internal) continue
        if (isTailscale(entry.address)) tailscale.push(`http://${entry.address}:${port}`)
        else if (isPrivate(entry.address)) lan.push(`http://${entry.address}:${port}`)
      }
    }
    const list = [
      ...(config.publicUrl ? [config.publicUrl] : []),
      ...tailscale.sort(),
      ...lan.sort(),
      `http://127.0.0.1:${port}`
    ]
    return [...new Set(list)]
  }

  function clientCount() {
    let total = 0
    for (const set of streams.values()) total += set.size
    return total
  }

  function status() {
    return {
      running: Boolean(server && server.listening),
      enabled: config.enabled,
      host: config.host,
      port: config.port,
      actualPort,
      allowRegistration: config.allowRegistration,
      publicUrl: config.publicUrl,
      addresses: addresses(),
      users: Object.keys(usersDoc.users).length,
      connectedClients: clientCount()
    }
  }

  const notify = () => emit('sync-server-changed', status())

  function sendJson(res, statusCode, body) {
    if (res.writableEnded || res.destroyed) return
    const text = JSON.stringify(body)
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' })
    res.end(text)
  }

  function rateLimit(req) {
    const ip = req.socket?.remoteAddress || 'unknown'
    const now = Date.now()
    const cutoff = now - AUTH_WINDOW_MS
    let hits = (authHits.get(ip) || []).filter((ts) => ts > cutoff)
    if (hits.length >= AUTH_LIMIT) throw fail(429, 'rate_limited', 'Too many authentication attempts; try again in a minute')
    hits.push(now)
    authHits.set(ip, hits)
    if (authHits.size > 1000) {
      for (const [k, v] of authHits) if (!v.some((ts) => ts > cutoff)) authHits.delete(k)
    }
  }

  function authenticate(req) {
    const header = req.headers.authorization || ''
    if (!header.startsWith('Bearer ')) throw fail(401, 'unauthorized', 'Bearer token required')
    const raw = header.slice(7).trim()
    if (!raw) throw fail(401, 'unauthorized', 'Bearer token required')
    const digest = hashToken(raw)
    for (const [username, user] of Object.entries(usersDoc.users)) {
      const token = (user.tokens || []).find((entry) => entry.hash === digest)
      if (token) {
        token.lastSeen = Date.now()
        return { username, user, token }
      }
    }
    throw fail(401, 'unauthorized', 'Invalid or expired session token')
  }

  function issueToken(user, device) {
    const raw = crypto.randomBytes(32).toString('base64url')
    const now = Date.now()
    user.tokens = (user.tokens || []).filter((t) => t.device !== device)
    user.tokens.push({ id: crypto.randomBytes(8).toString('hex'), hash: hashToken(raw), device, createdAt: now, lastSeen: now })
    if (user.tokens.length > MAX_TOKENS) {
      user.tokens.sort((a, b) => (a.lastSeen || a.createdAt) - (b.lastSeen || b.createdAt))
      user.tokens = user.tokens.slice(-MAX_TOKENS)
    }
    return raw
  }

  function closeStreams(filter) {
    for (const [accountId, set] of streams) {
      for (const client of [...set]) {
        if (!filter || filter(client)) {
          set.delete(client)
          try { client.res.end() } catch {}
        }
      }
      if (!set.size) streams.delete(accountId)
    }
  }

  function broadcast(accountId, senderDevice, seq, ops) {
    if (!ops.length) return
    const set = streams.get(accountId)
    if (!set || !set.size) return
    const frame = `event: ops\nid: ${seq}\ndata: ${JSON.stringify({ seq, ops })}\n\n`
    for (const client of [...set]) {
      if (client.device === senderDevice) continue
      if (client.res.writableEnded || client.res.destroyed) { set.delete(client); continue }
      try { client.res.write(frame) } catch { set.delete(client) }
    }
  }

  function validateOp(op, expectedDevice) {
    if (!plain(op)) throw bad('Each sync op must be an object')
    const keyHash = checkToken(op.keyHash, KEY_HASH, 'keyHash')
    const device = checkToken(op.device, DEVICE, 'device')
    if (device !== expectedDevice) throw fail(403, 'forbidden', 'Op device does not match authenticated device')
    if (!Number.isSafeInteger(op.clock) || op.clock < 1) throw bad('Invalid op clock')
    if (typeof op.deleted !== 'boolean') throw bad('Invalid op deleted flag')
    if (!plain(op.envelope)) throw bad('Invalid op envelope')
    const env = op.envelope
    if (env.device !== device || env.clock !== op.clock || env.deleted !== op.deleted || env.keyHash !== keyHash) {
      throw bad('Op envelope metadata mismatch')
    }
    if (Buffer.byteLength(JSON.stringify(env), 'utf8') > MAX_OP_BYTES) throw fail(413, 'bad_params', 'Sync op exceeds 64 KB limit')
    return { keyHash, device, clock: op.clock, deleted: op.deleted, envelope: env }
  }

  function shouldAccept(cur, op) {
    if (!cur) return true
    if (op.deleted !== cur.deleted) return op.deleted
    return op.clock > cur.clock || (op.clock === cur.clock && op.device > cur.device)
  }

  function opsSince(acct, since, excludeDevice) {
    const out = []
    for (const [keyHash, item] of Object.entries(acct.items)) {
      if (item.seq > since && (!excludeDevice || item.device !== excludeDevice)) out.push({ keyHash, ...item })
    }
    return out.sort((a, b) => a.seq - b.seq)
  }

  async function handleRequest(req, res) {
    if (req.headers.origin !== undefined) return sendJson(res, 403, { error: 'Origin header forbidden' })
    const url = new URL(req.url, 'http://localhost')
    const route = `${req.method} ${url.pathname}`

    if (route === 'GET /v1/health') {
      return sendJson(res, 200, { ok: true, version: VERSION, allowRegistration: config.allowRegistration })
    }

    if (route === 'GET /v1/auth/salt') {
      rateLimit(req)
      const username = normalizeUsername(url.searchParams.get('username'))
      const user = usersDoc.users[username]
      const salt = user ? user.clientSalt : crypto.createHmac('sha256', Buffer.from(usersDoc.saltSecret, 'hex')).update(username).digest().subarray(0, 16).toString('base64url')
      return sendJson(res, 200, { salt })
    }

    if (route === 'POST /v1/auth/register') {
      rateLimit(req)
      const body = await readBody(req)
      const userCount = Object.keys(usersDoc.users).length
      if (userCount > 0 && !config.allowRegistration) throw fail(403, 'forbidden', 'New account sign-ups are closed on this host')
      const username = normalizeUsername(body.username)
      if (usersDoc.users[username]) throw fail(409, 'conflict', 'Username already exists')
      const clientSalt = checkToken(body.salt, B64U_16, 'salt')
      const authKey = checkToken(body.authKey, B64U_32, 'authKey')
      const device = checkToken(body.device, DEVICE, 'device')
      const serverSalt = crypto.randomBytes(16).toString('base64url')
      const authHash = scryptAuth(authKey, serverSalt).toString('base64url')
      const accountId = `acct_${crypto.randomBytes(12).toString('hex')}`
      const user = { accountId, clientSalt, serverSalt, authHash, createdAt: Date.now(), tokens: [] }
      const token = issueToken(user, device)
      usersDoc.users[username] = user
      saveAccount(accountId, { version: VERSION, seq: 0, items: {} })
      saveUsers()
      log.info('sync user registered', { userCount: userCount + 1 })
      notify()
      return sendJson(res, 201, { accountId, username, token })
    }

    if (route === 'POST /v1/auth/login') {
      rateLimit(req)
      const body = await readBody(req)
      const username = normalizeUsername(body.username)
      const authKey = checkToken(body.authKey, B64U_32, 'authKey')
      const device = checkToken(body.device, DEVICE, 'device')
      const user = usersDoc.users[username]
      if (!user) {
        scryptAuth(authKey, crypto.randomBytes(16).toString('base64url'))
        throw fail(401, 'unauthorized', 'Invalid username or password')
      }
      const computed = scryptAuth(authKey, user.serverSalt)
      const expected = Buffer.from(user.authHash, 'base64url')
      if (computed.length !== expected.length || !crypto.timingSafeEqual(computed, expected)) {
        throw fail(401, 'unauthorized', 'Invalid username or password')
      }
      const token = issueToken(user, device)
      saveUsers()
      log.info('sync user login', { device })
      return sendJson(res, 200, { accountId: user.accountId, username, token })
    }

    if (route === 'POST /v1/auth/logout') {
      const auth = authenticate(req)
      auth.user.tokens = (auth.user.tokens || []).filter((t) => t.id !== auth.token.id)
      saveUsers()
      closeStreams((c) => c.tokenId === auth.token.id)
      notify()
      return sendJson(res, 200, { ok: true })
    }

    if (route === 'GET /v1/sync/pull') {
      const auth = authenticate(req)
      const rawSince = url.searchParams.get('since')
      const since = rawSince === null || rawSince === '' ? 0 : Number(rawSince)
      if (!Number.isSafeInteger(since) || since < 0) throw bad('since must be a non-negative integer')
      const acct = loadAccount(auth.user.accountId)
      return sendJson(res, 200, { seq: acct.seq, ops: opsSince(acct, since) })
    }

    if (route === 'POST /v1/sync/push') {
      const auth = authenticate(req)
      const body = await readBody(req)
      if (!plain(body) || !Array.isArray(body.ops) || body.ops.length > MAX_RECORDS) throw bad('ops must be an array')
      let since = null
      if (body.since !== undefined) {
        if (!Number.isSafeInteger(body.since) || body.since < 0) throw bad('since must be a non-negative integer')
        since = body.since
      }
      const acct = loadAccount(auth.user.accountId)
      const accepted = []
      let itemCount = Object.keys(acct.items).length
      for (const rawOp of body.ops) {
        const op = validateOp(rawOp, auth.token.device)
        const cur = acct.items[op.keyHash]
        if (!cur && itemCount + 1 > MAX_RECORDS) throw fail(413, 'bad_params', 'Sync record count exceeds the 50,000 limit')
        if (!shouldAccept(cur, op)) continue
        if (!cur) itemCount++
        const seq = ++acct.seq
        const stored = { seq, device: op.device, clock: op.clock, deleted: op.deleted, envelope: op.envelope }
        acct.items[op.keyHash] = stored
        accepted.push({ keyHash: op.keyHash, ...stored })
      }
      if (accepted.length) {
        saveAccount(auth.user.accountId, { version: VERSION, seq: acct.seq, items: acct.items })
        broadcast(auth.user.accountId, auth.token.device, acct.seq, accepted)
      }
      const missed = since === null ? [] : opsSince(acct, since, auth.token.device)
      return sendJson(res, 200, { seq: acct.seq, accepted: accepted.length, ops: missed })
    }

    if (route === 'GET /v1/sync/events') {
      const auth = authenticate(req)
      const rawSince = url.searchParams.get('since')
      const since = rawSince === null || rawSince === '' ? null : Number(rawSince)
      if (since !== null && (!Number.isSafeInteger(since) || since < 0)) throw bad('since must be a non-negative integer')
      const acct = loadAccount(auth.user.accountId)
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      })
      res.write(`event: ready\nid: ${acct.seq}\ndata: ${JSON.stringify({ seq: acct.seq })}\n\n`)
      if (since !== null && since < acct.seq) {
        const missed = opsSince(acct, since)
        if (missed.length) res.write(`event: ops\nid: ${acct.seq}\ndata: ${JSON.stringify({ seq: acct.seq, ops: missed })}\n\n`)
      }
      let set = streams.get(auth.user.accountId)
      if (!set) streams.set(auth.user.accountId, set = new Set())
      const client = { res, accountId: auth.user.accountId, device: auth.token.device, tokenId: auth.token.id }
      set.add(client)
      notify()
      req.on('close', () => {
        set.delete(client)
        if (!set.size) streams.delete(auth.user.accountId)
        notify()
      })
      return
    }

    sendJson(res, 404, { error: 'Not found' })
  }

  async function listen() {
    if (server && server.listening) return
    const next = http.createServer((req, res) => {
      handleRequest(req, res).catch((error) => {
        const code = Number.isInteger(error?.status) ? error.status : 500
        if (code >= 500) log.error('sync server error', { err: error?.message })
        sendJson(res, code, { error: code >= 500 ? 'Internal server error' : error.message, code: error.code || 'sync_error' })
      })
    })
    await new Promise((resolve, reject) => {
      next.once('error', reject)
      next.listen(config.port, config.host, () => {
        next.removeListener('error', reject)
        resolve()
      })
    })
    server = next
    actualPort = server.address().port
    if (!fs.existsSync(usersFile)) saveUsers()
    pingTimer = setInterval(() => {
      for (const set of streams.values()) {
        for (const client of [...set]) {
          if (client.res.writableEnded || client.res.destroyed) { set.delete(client); continue }
          try { client.res.write(': ping\n\n') } catch { set.delete(client) }
        }
      }
    }, pingMs)
    pingTimer.unref?.()
    log.info('sync server listening', { host: config.host, port: actualPort })
  }

  async function closeServer() {
    clearInterval(pingTimer)
    pingTimer = null
    closeStreams()
    const current = server
    server = null
    actualPort = null
    if (!current) return
    current.closeAllConnections?.()
    await new Promise((resolve) => current.close(resolve))
  }

  async function start() {
    if (started) return status()
    loadState()
    started = true
    if (config.enabled) await listen()
    return status()
  }

  async function enable(params = {}) {
    if (!started) loadState(), started = true
    const host = params.host === undefined ? config.host : String(params.host).trim()
    if (!host) throw bad('host must be a non-empty address')
    const port = params.port === undefined ? config.port : Number(params.port)
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw bad('port must be between 0 and 65535')
    const allowRegistration = params.allowRegistration === undefined ? config.allowRegistration : Boolean(params.allowRegistration)
    const publicUrl = params.publicUrl === undefined ? config.publicUrl : normalizePublicUrl(params.publicUrl)
    const restart = server && (host !== config.host || (port !== config.port && port !== actualPort))
    config = { version: VERSION, enabled: true, host, port, allowRegistration, publicUrl }
    if (restart) await closeServer()
    await listen()
    saveConfig()
    notify()
    return status()
  }

  async function disable() {
    if (!started) loadState(), started = true
    config.enabled = false
    saveConfig()
    await closeServer()
    notify()
    return status()
  }

  function setOptions(params = {}) {
    if (!started) loadState(), started = true
    if (params.allowRegistration !== undefined) {
      if (typeof params.allowRegistration !== 'boolean') throw bad('allowRegistration must be true or false')
      config.allowRegistration = params.allowRegistration
    }
    if (params.publicUrl !== undefined) config.publicUrl = normalizePublicUrl(params.publicUrl)
    saveConfig()
    notify()
    return status()
  }

  async function stop() {
    started = false
    await closeServer()
  }

  function register(registry) {
    const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
    const defs = [
      ['sync.server.status', 'Show self-hosted sync server status and reachable addresses', schema(), status],
      ['sync.server.start', 'Start the self-hosted sync server on this device', schema({ host: { type: 'string' }, port: { type: 'integer' }, allowRegistration: { type: 'boolean' }, publicUrl: { type: 'string' } }), enable],
      ['sync.server.stop', 'Stop the self-hosted sync server on this device', schema(), disable],
      ['sync.server.config', 'Configure self-hosted sync server registration and public address', schema({ allowRegistration: { type: 'boolean' }, publicUrl: { type: 'string' } }), setOptions]
    ]
    const disposers = defs.map(([name, description, inputSchema, run]) => registry.register('stock.sync', { name, description, inputSchema, tool: false, run }))
    return () => { for (const dispose of disposers) dispose() }
  }

  return { start, stop, enable, disable, setOptions, status, addresses, register }
}

module.exports = { createSyncServer, DEFAULT_PORT, normalizePublicUrl }
