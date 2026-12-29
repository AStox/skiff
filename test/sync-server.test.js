'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const { createSyncServer } = require('../src/sync-server')
const { createSync } = require('../src/sync')
const S = require('../src/state')

async function until(fn, timeout = 4000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

function storage() {
  const wrappingKey = crypto.randomBytes(32)
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'test-keyring',
    encryptString(value) {
      const nonce = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', wrappingKey, nonce)
      return Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()])
    },
    decryptString(bytes) {
      const decipher = crypto.createDecipheriv('aes-256-gcm', wrappingKey, bytes.subarray(0, 12))
      decipher.setAuthTag(bytes.subarray(-16))
      return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8')
    }
  }
}

async function req(url, method = 'GET', headers = {}, body) {
  const data = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const r = http.request(url, {
      method,
      headers: { ...headers, ...(data !== undefined && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }) }
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null })
      })
    })
    r.on('error', reject)
    r.end(data)
  })
}

test('sync server enforces auth, salt anti-enumeration, origin rejection, registration lock and rate limit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-sync-srv-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const srv = createSyncServer({ dir: path.join(dir, 'srv'), pingMs: 5000 })
  await srv.enable({ host: '127.0.0.1', port: 0 })
  t.after(() => srv.stop())
  const base = `http://127.0.0.1:${srv.status().actualPort}`

  const health = await req(`${base}/v1/health`)
  assert.deepEqual(health, { status: 200, body: { ok: true, version: 1, allowRegistration: true } })

  const originBlocked = await req(`${base}/v1/health`, 'GET', { Origin: 'https://evil.example' })
  assert.equal(originBlocked.status, 403)

  const ghost1 = await req(`${base}/v1/auth/salt?username=GhostUser`)
  assert.equal(ghost1.status, 200)
  assert.match(ghost1.body.salt, /^[A-Za-z0-9_-]{22}$/)

  const salt = crypto.randomBytes(16).toString('base64url')
  const authKey = crypto.randomBytes(32).toString('base64url')
  const device = crypto.randomBytes(16).toString('hex')
  const reg = await req(`${base}/v1/auth/register`, 'POST', {}, { username: 'Adam', salt, authKey, device })
  assert.equal(reg.status, 201)
  assert.equal(reg.body.username, 'adam')
  assert.ok(reg.body.token)

  const dup = await req(`${base}/v1/auth/register`, 'POST', {}, { username: 'adam', salt, authKey, device })
  assert.equal(dup.status, 409)

  srv.setOptions({ allowRegistration: false })
  const closed = await req(`${base}/v1/auth/register`, 'POST', {}, { username: 'second', salt, authKey, device })
  assert.equal(closed.status, 403)

  const badLogin = await req(`${base}/v1/auth/login`, 'POST', {}, { username: 'adam', authKey: crypto.randomBytes(32).toString('base64url'), device })
  assert.equal(badLogin.status, 401)

  const okLogin = await req(`${base}/v1/auth/login`, 'POST', {}, { username: 'adam', authKey, device })
  assert.equal(okLogin.status, 200)
  const token = okLogin.body.token

  const pullOk = await req(`${base}/v1/sync/pull?since=0`, 'GET', { Authorization: `Bearer ${token}` })
  assert.equal(pullOk.status, 200)

  const logout = await req(`${base}/v1/auth/logout`, 'POST', { Authorization: `Bearer ${token}` }, {})
  assert.equal(logout.status, 200)

  const pullAfter = await req(`${base}/v1/sync/pull?since=0`, 'GET', { Authorization: `Bearer ${token}` })
  assert.equal(pullAfter.status, 401)

  // Ghost salt remains consistent across server restart while anti-enumeration holds.
  await srv.stop()
  const srv2 = createSyncServer({ dir: path.join(dir, 'srv'), pingMs: 5000 })
  await srv2.start()
  t.after(() => srv2.stop())
  const base2 = `http://127.0.0.1:${srv2.status().actualPort}`
  const ghost2 = await req(`${base2}/v1/auth/salt?username=ghostuser`)
  assert.equal(ghost2.body.salt, ghost1.body.salt)

  let hit429 = false
  for (let i = 0; i < 35; i++) {
    const attempt = await req(`${base2}/v1/auth/login`, 'POST', {}, { username: 'adam', authKey, device })
    if (attempt.status === 429) { hit429 = true; break }
  }
  assert.equal(hit429, true)
})

test('two clients sync spaces, backgrounds, ordering, folders, splits, prefs and lazy tabs live via SSE', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-live-sync-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const srv = createSyncServer({ dir: path.join(dir, 'srv'), pingMs: 5000 })
  await srv.enable({ host: '127.0.0.1', port: 0 })
  t.after(() => srv.stop())
  const endpoint = `http://127.0.0.1:${srv.status().actualPort}`

  const macState = S.load()
  const home = macState.spaces[0]
  const winState = Object.assign(S.load({ spaces: [{ id: home.id, name: home.name, color: home.color }], activeSpaceId: home.id }), { deskSize: { width: 1280, height: 800 }, deskTop: 28 })
  const mac = createSync({ dir: path.join(dir, 'mac'), state: () => macState, debounceMs: 25, reconnectMs: 50 })
  const win = createSync({ dir: path.join(dir, 'win'), state: () => winState, debounceMs: 25, reconnectMs: 50 })
  t.after(() => { mac.stop(); win.stop() })
  mac.start()
  win.start()

  await mac.registerAccount({ endpoint, username: 'adam', password: 'correct-horse-battery' })
  await win.loginAccount({ endpoint, username: 'adam', password: 'correct-horse-battery' })
  await until(() => mac.snapshot().connected && win.snapshot().connected)

  const work = S.createSpace(macState, { name: 'Work', color: '#7c5ce0' })
  work.background = { light: { color: '#e6f0ff', colors: ['#4b79f8', '#f7cc35'], overlayColors: ['#00000000'], intensity: 0.38 } }
  const reading = S.createSpace(macState, { name: 'Reading', color: '#2f9e5b' })
  S.moveSpace(macState, { id: reading.id, index: 1 })

  const folder = S.createFolder(macState, { name: 'Docs', spaceId: work.id })
  const t1 = S.createTab(macState, { url: 'https://example.com/one', spaceId: home.id }, 100)
  const t2 = S.createTab(macState, { url: 'https://example.com/two', spaceId: home.id }, 101)
  const t3 = S.createTab(macState, { url: 'https://example.com/three', spaceId: work.id }, 102)
  S.setFolder(macState, { id: t3.id, folderId: folder.id }, 103)
  S.moveTab(macState, { id: t2.id, index: 0 }, 104)
  S.setSplit(macState, { ids: [t2.id, t1.id], ratio: 0.4 }, 105)
  S.setSettings(macState, { tabLayout: 'full', hideEars: false, buoyOrientation: 'vertical', searchUrl: 'https://duckduckgo.com/?q=%s' })
  mac.notifyLocalChange()

  await until(() =>
    winState.spaces.some((x) => x.id === work.id) &&
    winState.tabs.some((x) => x.id === t1.id) &&
    winState.tabs.some((x) => x.id === t2.id) &&
    winState.tabs.some((x) => x.id === t3.id) &&
    winState.splitBySpace[home.id]?.ids.length === 2
  )

  assert.deepEqual(winState.spaces.map((s) => s.name), macState.spaces.map((s) => s.name))
  assert.deepEqual(winState.spaces.find((s) => s.id === work.id).background, work.background)
  assert.equal(winState.tabs.find((t) => t.id === t3.id).folder, 'Docs')
  assert.equal(winState.tabs.find((t) => t.id === t3.id).folderId, folder.id)
  assert.equal(winState.tabs.find((t) => t.id === t3.id).favorite, false)
  const homeTabsWin = winState.tabs.filter((t) => t.spaceId === home.id).map((t) => t.id)
  assert.deepEqual(homeTabsWin, [t2.id, t1.id])
  assert.equal(winState.splitBySpace[home.id].ratio, 0.4)
  assert.equal(winState.settings.tabLayout, 'full')
  assert.equal(winState.settings.hideEars, false)
  assert.equal(winState.settings.buoyOrientation, 'vertical')
  assert.equal(winState.settings.searchUrl, 'https://duckduckgo.com/?q=%s')
  // Newly arrived live plain tabs on a desk window stay lazy-loaded until activated.
  assert.equal(winState.tabs.find((t) => t.id === t1.id).desk.hidden, true)
  assert.equal(winState.tabs.find((t) => t.id === t2.id).desk.hidden, true)

  // Ensure encrypted storage on server never leaks plaintext URLs or titles.
  const acctFiles = fs.readdirSync(path.join(dir, 'srv', 'accounts'))
  assert.equal(acctFiles.length, 1)
  const rawAcct = fs.readFileSync(path.join(dir, 'srv', 'accounts', acctFiles[0]), 'utf8')
  assert.equal(rawAcct.includes('example.com'), false)
  assert.equal(rawAcct.includes('duckduckgo.com'), false)

  // Now Windows activates, navigates, and closes a tab; Mac updates live.
  S.activateTab(winState, { id: t1.id }, 200)
  S.navigateTab(winState, { id: t1.id, url: 'https://example.com/updated' }, 201)
  S.closeTab(winState, { id: t2.id }, 202)
  win.notifyLocalChange()

  await until(() =>
    macState.tabs.find((t) => t.id === t1.id)?.url === 'https://example.com/updated' &&
    macState.archive.some((t) => t.id === t2.id)
  )
  assert.equal(macState.tabs.some((t) => t.id === t2.id), false)
})

test('offline concurrent edits and deletions reconcile after server restart, and safeStorage auto-unlocks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-sync-offline-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const safe = storage()

  const srv = createSyncServer({ dir: path.join(dir, 'srv'), pingMs: 5000 })
  await srv.enable({ host: '127.0.0.1', port: 0 })
  const port = srv.status().actualPort
  const endpoint = `http://127.0.0.1:${port}`

  const macState = S.load()
  const winState = S.load()
  let mac = createSync({ dir: path.join(dir, 'mac'), state: () => macState, safeStorage: safe, debounceMs: 25, reconnectMs: 50 })
  let win = createSync({ dir: path.join(dir, 'win'), state: () => winState, safeStorage: safe, debounceMs: 25, reconnectMs: 50 })
  t.after(() => { mac.stop(); win.stop() })
  mac.start(); win.start()

  await mac.registerAccount({ endpoint, username: 'adam', password: 'correct-horse-battery' })
  await win.loginAccount({ endpoint, username: 'adam', password: 'correct-horse-battery' })
  await until(() => mac.snapshot().connected && win.snapshot().connected)

  const homeId = macState.spaces[0].id
  const keep = S.createTab(macState, { url: 'https://example.com/keep', spaceId: homeId }, 100)
  const doomed = S.createTab(macState, { url: 'https://example.com/doomed', spaceId: homeId }, 101)
  mac.notifyLocalChange()
  await until(() => winState.tabs.some((t) => t.id === doomed.id))

  // Simulate server downtime + client restart while offline.
  await srv.stop()
  await until(() => !mac.snapshot().connected && !win.snapshot().connected)

  S.closeTab(macState, { id: doomed.id }, 200)
  S.removeArchived(macState, { id: doomed.id })
  macState.tabs.find((t) => t.id === keep.id).title = 'Mac Offline Edit'

  winState.tabs.find((t) => t.id === doomed.id).title = 'Win Stale Edit'
  const winNew = S.createTab(winState, { url: 'https://example.com/from-win-offline', spaceId: winState.spaces[0].id }, 201)

  // Restart both clients using safeStorage (no password prompt) and restart server on same port.
  mac.stop(); win.stop()
  const srv2 = createSyncServer({ dir: path.join(dir, 'srv'), pingMs: 5000 })
  await srv2.enable({ host: '127.0.0.1', port })
  t.after(() => srv2.stop())

  mac = createSync({ dir: path.join(dir, 'mac'), state: () => macState, safeStorage: safe, debounceMs: 25, reconnectMs: 50 })
  win = createSync({ dir: path.join(dir, 'win'), state: () => winState, safeStorage: safe, debounceMs: 25, reconnectMs: 50 })
  assert.equal(mac.start().locked, false)
  assert.equal(win.start().locked, false)

  await until(() => mac.snapshot().connected && win.snapshot().connected)
  await until(() =>
    macState.tabs.some((t) => t.id === winNew.id) &&
    !winState.tabs.some((t) => t.id === doomed.id) &&
    !winState.archive.some((t) => t.id === doomed.id) &&
    winState.tabs.find((t) => t.id === keep.id)?.title === 'Mac Offline Edit'
  )
  assert.equal(macState.tabs.some((t) => t.id === doomed.id), false)
  assert.equal(macState.archive.some((t) => t.id === doomed.id), false)
})

test('server envelope tampering rejects update and preserves local state', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-sync-tamper-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const srv = createSyncServer({ dir: path.join(dir, 'srv'), pingMs: 5000 })
  await srv.enable({ host: '127.0.0.1', port: 0 })
  const port = srv.status().actualPort
  const endpoint = `http://127.0.0.1:${port}`

  const macState = S.load()
  const winState = S.load()
  const mac = createSync({ dir: path.join(dir, 'mac'), state: () => macState, debounceMs: 25, reconnectMs: 50 })
  const win = createSync({ dir: path.join(dir, 'win'), state: () => winState, debounceMs: 25, reconnectMs: 50 })
  t.after(() => { mac.stop(); win.stop() })
  mac.start(); win.start()

  await mac.registerAccount({ endpoint, username: 'adam', password: 'correct-horse-battery' })
  const t1 = S.createTab(macState, { url: 'https://example.com/legit' }, 100)
  await mac.now()
  mac.stop()
  await srv.stop()

  // Tamper the encrypted record clock on server disk while server is down.
  const acctDir = path.join(dir, 'srv', 'accounts')
  const acctFile = path.join(acctDir, fs.readdirSync(acctDir)[0])
  const acct = JSON.parse(fs.readFileSync(acctFile, 'utf8'))
  const [kHash, entry] = Object.entries(acct.items).find(([, v]) => !v.deleted)
  acct.items[kHash] = { ...entry, clock: entry.clock + 99, envelope: { ...entry.envelope, clock: entry.clock + 99 } }
  fs.writeFileSync(acctFile, JSON.stringify(acct))

  const srv2 = createSyncServer({ dir: path.join(dir, 'srv'), pingMs: 5000 })
  await srv2.enable({ host: '127.0.0.1', port })
  t.after(() => srv2.stop())

  const before = JSON.stringify(winState)
  await win.loginAccount({ endpoint, username: 'adam', password: 'correct-horse-battery' }).catch((err) => {
    assert.match(err.message, /authentication failed/)
  })
  assert.equal(winState.tabs.some((t) => t.id === t1.id), false)
  assert.equal(JSON.stringify(winState), before)
})
