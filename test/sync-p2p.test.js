'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const createTestnet = require('hyperdht/testnet')
const Hyperswarm = require('hyperswarm')
const { createSync } = require('../src/sync')
const S = require('../src/state')

let testnet
test.before(async () => { testnet = await createTestnet(3) })
test.after(async () => { await testnet.destroy() })

const storage = () => ({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (text) => Buffer.from(`sealed:${text}`),
  decryptString: (bytes) => bytes.toString().replace(/^sealed:/, '')
})

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-p2p-test-'))
  const safeStorage = storage()
  const instances = new Set()
  t.after(async () => {
    await Promise.all([...instances].map((instance) => instance.stop()))
    fs.rmSync(root, { recursive: true, force: true })
  })
  const make = (name, state = S.load(), options = {}) => {
    const sync = createSync({ dir: path.join(root, name), state: () => state, safeStorage, bootstrap: testnet.bootstrap, debounceMs: 10, ...options })
    instances.add(sync)
    sync.start()
    return { sync, state, name }
  }
  return { root, make }
}

function join(devices) {
  const [first, ...rest] = devices
  first.sync.configure({ transport: 'p2p' })
  first.sync.createKey()
  for (const device of rest) {
    device.sync.configure({ transport: 'p2p' })
    device.sync.importKey(first.sync.exportKey())
  }
}

async function until(check, what, ms = 20000) {
  const end = Date.now() + ms
  for (;;) {
    if (await check()) return
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const open = (url) => ({ url, title: url })
const hasTab = (device, id) => device.state.tabs.some((x) => x.id === id) || device.state.archive.some((x) => x.id === id)
const edit = (device, fn) => { fn(device.state); device.sync.notifyLocalChange() }
const meet = (devices) => until(() => devices.every((d) => d.sync.snapshot().peers === devices.length - 1), 'devices to find each other')

test('two devices with one pairing code converge live in both directions, including a permanent deletion', async (t) => {
  const f = fixture(t), a = f.make('a'), b = f.make('b')
  join([a, b])
  await meet([a, b])
  assert.equal(a.sync.snapshot().connected, true)
  let id
  edit(a, (state) => { id = S.createTab(state, { url: 'https://example.com/live' }, 100).id })
  await until(() => hasTab(b, id), 'the tab to reach B')
  edit(b, (state) => { S.findTab(state, id).title = 'renamed on B' })
  await until(() => S.findTab(a.state, id).title === 'renamed on B', 'the edit to reach A')
  edit(a, (state) => { S.closeTab(state, { id }, 200) })
  await until(() => b.state.archive.some((x) => x.id === id), 'the archived tab to reach B')
  edit(a, (state) => { S.removeArchived(state, { id }) })
  await until(() => !hasTab(b, id), 'the permanent deletion to reach B')
  assert.equal(hasTab(a, id), false)
})

test('a device that was off catches up on start, deletions included, and nothing deleted returns', async (t) => {
  const f = fixture(t), a = f.make('a'), b = f.make('b')
  join([a, b])
  await meet([a, b])
  const ids = []
  edit(a, (state) => { for (const name of ['gone', 'stays']) ids.push(S.createTab(state, { url: `https://example.com/${name}` }, 100).id) })
  await until(() => ids.every((id) => hasTab(b, id)), 'both tabs to reach B')
  const { key } = b.sync.exportKey()
  await b.sync.stop()
  await until(() => a.sync.snapshot().peers === 0, 'A to notice B left')
  let added
  edit(a, (state) => {
    S.closeTab(state, { id: ids[0] }, 200)
    S.removeArchived(state, { id: ids[0] })
    added = S.createTab(state, { url: 'https://example.com/added' }, 300).id
  })
  const back = f.make('b', b.state)
  assert.equal(back.sync.snapshot().locked, false)
  await until(() => hasTab(back, added) && !hasTab(back, ids[0]), 'B to catch up')
  assert.equal(hasTab(back, ids[1]), true)
  await meet([a, back])
  assert.equal(hasTab(a, ids[0]), false)
  assert.equal(back.sync.exportKey().key, key)
})

test('three devices find each other and a change on one reaches both others', async (t) => {
  const f = fixture(t), devices = ['a', 'b', 'c'].map((name) => f.make(name))
  join(devices)
  await meet(devices)
  let id
  edit(devices[0], (state) => { id = S.createTab(state, { url: 'https://example.com/three' }, 100).id })
  await until(() => hasTab(devices[1], id) && hasTab(devices[2], id), 'the tab to reach both others')
  edit(devices[2], (state) => { S.findTab(state, id).title = 'from C' })
  await until(() => devices.every((d) => S.findTab(d.state, id).title === 'from C'), 'the edit from C to reach everyone')
})

function readMessages(bytes) {
  const messages = []
  let buf = Buffer.concat(bytes)
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
    const length = buf.readUInt32BE(0)
    messages.push(JSON.parse(buf.subarray(4, 4 + length).toString()))
    buf = buf.subarray(4 + length)
  }
  return messages
}
const framed = (value) => {
  const body = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))
  const head = Buffer.alloc(4); head.writeUInt32BE(body.length)
  return Buffer.concat([head, body])
}

test('a stranger without the pairing code is disconnected and never receives records', async (t) => {
  const f = fixture(t), a = f.make('a', S.load(), { authMs: 600 }), b = f.make('b', S.load(), { authMs: 600 })
  join([a, b])
  await meet([a, b])
  edit(a, (state) => S.createTab(state, { url: 'https://example.com/secret' }, 100))
  await until(() => b.state.tabs.length === 1, 'the tab to reach B')
  const info = (name) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(a.sync.exportKey().key, 'base64url'), Buffer.alloc(0), name, 32))
  const topic = info('skiff-sync/p2p/topic/v1')
  const strangers = {
    silent: () => {},
    garbage: (conn) => conn.write(framed('this is not json')),
    'wrong proof': (conn) => conn.write(framed({ t: 'auth', device: crypto.randomBytes(16).toString('hex'), proof: crypto.randomBytes(32).toString('base64') })),
    'records first': (conn) => conn.write(framed({ t: 'records', envelope: {} }))
  }
  for (const [name, behave] of Object.entries(strangers)) {
    const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
    const bytes = []
    let closed = false
    swarm.on('connection', (conn) => {
      conn.on('error', () => {})
      conn.on('data', (chunk) => bytes.push(chunk))
      conn.on('close', () => { closed = true })
      behave(conn)
    })
    swarm.join(topic, { server: true, client: true })
    await until(() => closed, `the ${name} stranger to be disconnected`)
    await swarm.destroy()
    const messages = readMessages(bytes)
    assert.ok(messages.every((message) => message.t === 'auth'), `${name} stranger got ${messages.map((m) => m.t)}`)
    assert.equal(a.sync.snapshot().peers, 1)
  }
})

test('after a restart with protected storage a device reconnects and syncs with no key entry', async (t) => {
  const f = fixture(t), a = f.make('a'), b = f.make('b')
  join([a, b])
  await meet([a, b])
  await Promise.all([a.sync.stop(), b.sync.stop()])
  const a2 = f.make('a', a.state), b2 = f.make('b', b.state)
  assert.equal(a2.sync.snapshot().locked, false)
  assert.equal(b2.sync.snapshot().locked, false)
  await meet([a2, b2])
  let id
  edit(b2, (state) => { id = S.createTab(state, { url: 'https://example.com/after-restart' }, 100).id })
  await until(() => hasTab(a2, id), 'the tab to reach A after restart')
})

test('turning sync off leaves the group and sync.now with no other device succeeds', async (t) => {
  const f = fixture(t), a = f.make('a'), b = f.make('b')
  join([a, b])
  await a.sync.now()
  await meet([a, b])
  b.sync.disable()
  assert.equal(b.sync.snapshot().peers, 0)
  await until(() => a.sync.snapshot().peers === 0, 'A to see B leave')
  assert.equal(a.sync.snapshot().connected, false)
  assert.equal((await a.sync.now()).enabled, true)
})

test('a full first sync of a large profile is split over several messages', async (t) => {
  const f = fixture(t), a = f.make('a'), b = f.make('b')
  for (let i = 0; i < 6000; i++) S.createTab(a.state, { url: `https://example.com/page/${i}` }, 100 + i)
  join([a, b])
  await until(() => b.state.tabs.length === 6000, 'all tabs to reach B', 60000)
})

test('an old server config starts as sync off and the old server directory is deleted', (t) => {
  const f = fixture(t)
  const device = crypto.randomBytes(16).toString('hex')
  const root = path.join(f.root, 'a', 'sync')
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ version: 1, enabled: true, device, transport: 'server', endpoint: 'https://sync.example.com', username: 'old-user', keyId: 'abc', sealedKey: 'def', sealedToken: 'ghi' }))
  fs.writeFileSync(path.join(root, 'journal.enc.json'), '{}')
  fs.mkdirSync(path.join(f.root, 'sync-server'))
  fs.writeFileSync(path.join(f.root, 'sync-server', 'users.json'), '{}')
  const a = f.make('a')
  const status = a.sync.snapshot()
  assert.equal(status.enabled, false)
  assert.equal(status.transport, null)
  assert.equal(fs.existsSync(path.join(f.root, 'sync-server')), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'config.json'))), { version: 1, enabled: false, device })
  a.sync.configure({ transport: 'p2p' })
  a.sync.createKey()
  assert.equal(a.sync.snapshot().peers, 0)
})
