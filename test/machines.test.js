'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createMachines, aliasOf, quote, nvmNodeBin, augmentedPath } = require('../src/machines')

const LIST = JSON.stringify([
  { id: 'host_a', name: 'Latitude', status: 'connected' },
  { id: 'host_b', name: 'Personal macbook', status: 'disconnected' },
  { id: 'host_c', name: 'Work Macbook', status: 'connected' },
  { id: 7, name: 'Broken' }
])

function home(id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-machines-'))
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  if (id) {
    fs.mkdirSync(path.join(dir, '.bb-machines', 'x'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.bb-machines', 'x', 'host-id'), `${id}\n`)
  }
  return dir
}

test('the ssh alias is the machine name lowercased with runs of other characters turned into one dash', () => {
  assert.deepEqual(['Latitude', 'Personal macbook', ' Work  MacBook (2) ', 'a_b.c'].map(aliasOf), ['latitude', 'personal-macbook', 'work-macbook-2', 'a-b-c'])
})

test('quote makes one literal shell word, single quotes included', () => {
  assert.equal(quote(`it's "$HOME"`), `'it'\\''s "$HOME"'`)
})

test('the list is this machine first, then bb\'s others with their aliases; the machine named in host-id is not listed twice', async () => {
  const asked = []
  const machines = createMachines({ home: home('host_c'), run: async (command) => { asked.push(command); return LIST } })
  assert.deepEqual(await machines.list(), [
    { id: '', name: process.platform === 'win32' ? 'This PC' : 'This Mac', status: 'connected', local: true, alias: '' },
    { id: 'host_a', name: 'Latitude', status: 'connected', local: false, alias: 'latitude' },
    { id: 'host_b', name: 'Personal macbook', status: 'disconnected', local: false, alias: 'personal-macbook' }
  ])
  assert.deepEqual([machines.normalize('host_c'), machines.normalize(''), machines.normalize('host_a')], ['', '', 'host_a'])
  await machines.list()
  assert.deepEqual(asked, ['bb machine list --json'])
  await machines.list({ refresh: true })
  assert.equal(asked.length, 2)
})

test('without bb, or with an answer that is not a list, only this machine is listed and nothing is thrown', async () => {
  for (const run of [async () => { throw new Error('bb: command not found') }, async () => 'not json', async () => '{"machines":[]}']) {
    const machines = createMachines({ home: home(), run })
    assert.deepEqual((await machines.list()).map((m) => m.id), [''])
    assert.equal(await machines.find('host_a'), null)
  }
})

test('find refreshes once for an id it has not seen and returns only another machine', async () => {
  let answer = '[]'
  let calls = 0
  const machines = createMachines({ home: home('host_c'), run: async () => { calls++; return answer } })
  assert.equal(await machines.find('host_a'), null)
  answer = LIST
  assert.equal((await machines.find('host_a')).alias, 'latitude')
  assert.equal(await machines.find('host_c'), null)
  await machines.find('host_a')
  assert.equal(calls, 2)
})

test('nvmNodeBin resolves default and chained aliases to the highest matching semver and augmentedPath appends missing dirs without overriding PATH', () => {
  const dir = home()
  for (const v of ['v18.20.5', 'v22.23.4', 'v22.23.5', 'v24.0.0']) {
    fs.mkdirSync(path.join(dir, '.nvm', 'versions', 'node', v, 'bin'), { recursive: true })
  }
  fs.mkdirSync(path.join(dir, '.nvm', 'alias', 'lts'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.local', 'bin'), { recursive: true })
  // No alias file yet: picks highest installed semver.
  assert.equal(nvmNodeBin(dir), path.join(dir, '.nvm', 'versions', 'node', 'v24.0.0', 'bin'))
  // Major alias '22' picks highest 22.x.
  fs.writeFileSync(path.join(dir, '.nvm', 'alias', 'default'), '22\n')
  assert.equal(nvmNodeBin(dir), path.join(dir, '.nvm', 'versions', 'node', 'v22.23.5', 'bin'))
  // Chained alias default -> lts/jod -> v22.23.4.
  fs.writeFileSync(path.join(dir, '.nvm', 'alias', 'default'), 'lts/jod\n')
  fs.writeFileSync(path.join(dir, '.nvm', 'alias', 'lts', 'jod'), 'v22.23.4\n')
  assert.equal(nvmNodeBin(dir), path.join(dir, '.nvm', 'versions', 'node', 'v22.23.4', 'bin'))
  // augmentedPath keeps caller PATH first and appends nvm + .local/bin without duplicates.
  const custom = path.join(dir, 'custom-bin')
  const joined = augmentedPath(`${custom}${path.delimiter}${path.join(dir, '.local', 'bin')}`, { home: dir, nvmDir: '', platform: 'darwin' })
  const parts = joined.split(path.delimiter)
  assert.equal(parts[0], custom)
  assert.equal(parts.filter((p) => p === path.join(dir, '.local', 'bin')).length, 1)
  assert.ok(parts.includes(path.join(dir, '.nvm', 'versions', 'node', 'v22.23.4', 'bin')))
})

test('readLocal collects host-id across all ~/.bb-machines folders and ignores folders without one', async () => {
  const dir = home()
  fs.mkdirSync(path.join(dir, '.bb-machines', 'a-empty'), { recursive: true })
  fs.mkdirSync(path.join(dir, '.bb-machines', 'b-old'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.bb-machines', 'b-old', 'host-id'), 'host_old\n')
  fs.mkdirSync(path.join(dir, '.bb-machines', 'c-current'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.bb-machines', 'c-current', 'host-id'), 'host_c\n')
  const machines = createMachines({ home: dir, run: async () => LIST })
  const list = await machines.list()
  assert.deepEqual(list.map((m) => m.id), ['', 'host_a', 'host_b'])
  assert.equal(machines.normalize('host_c'), '')
  assert.equal(machines.normalize('host_old'), '')
})

test('augmentedPath on win32 appends .bb/bin, .bb-machines/*/npm, and APPDATA/npm with case-insensitive dedup', () => {
  const dir = home()
  const bbBin = path.join(dir, '.bb', 'bin')
  const machineNpm = path.join(dir, '.bb-machines', 'host.getbb.app', 'npm')
  const appdata = path.join(dir, 'AppData', 'Roaming')
  const appdataNpm = path.join(appdata, 'npm')
  for (const d of [bbBin, machineNpm, appdataNpm]) fs.mkdirSync(d, { recursive: true })
  const joined = augmentedPath(`${bbBin.toUpperCase()};C:\\Windows\\System32`, {
    home: dir,
    platform: 'win32',
    env: { APPDATA: appdata, LOCALAPPDATA: path.join(dir, 'AppData', 'Local') }
  })
  const parts = joined.split(';')
  assert.equal(parts[0], bbBin.toUpperCase())
  assert.equal(parts.filter((p) => p.toLowerCase() === bbBin.toLowerCase()).length, 1)
  assert.ok(parts.includes(machineNpm))
  assert.ok(parts.includes(appdataNpm))
})
