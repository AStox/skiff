'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { serverURL } = require('../src/sync')
const { extractZip } = require('../src/extensions')
const { prepareWinCommand } = require('../src/machines')

test('serverURL allows HTTPS everywhere and HTTP only on loopback, LAN and Tailscale', () => {
  for (const url of [
    'https://sync.example.com',
    'https://sync.example.com:8443/',
    'http://127.0.0.1:4789',
    'http://localhost:4789/',
    'http://[::1]:4789',
    'http://100.64.0.1:4789',
    'http://100.97.116.95:4789',
    'http://100.127.255.254:4789',
    'http://desktop.tail123.ts.net:4789',
    'http://192.168.1.42:4789',
    'http://10.0.0.12:4789',
    'http://172.16.0.5:4789',
    'http://172.31.255.254:4789',
    'http://mybox.local:4789'
  ]) {
    assert.equal(typeof serverURL(url), 'string')
  }
  for (const bad of [
    'http://example.com:4789',
    'http://100.63.255.1:4789',
    'http://100.128.0.1:4789',
    'http://172.15.0.1:4789',
    'http://172.32.0.1:4789',
    'https://user:pass@example.com',
    'https://example.com/?token=1',
    'https://example.com/#frag',
    'ftp://example.com'
  ]) {
    assert.throws(() => serverURL(bad), { code: 'sync_error' })
  }
})

test('extractZip uses tar with Expand-Archive fallback on win32 and unzip on POSIX', async () => {
  const calls = []
  await extractZip('C:\\tmp\\ext.zip', 'C:\\tmp\\out', {
    platform: 'win32',
    run: async (file, args) => { calls.push([file, args]) }
  })
  assert.deepEqual(calls, [['tar', ['-xf', 'C:\\tmp\\ext.zip', '-C', 'C:\\tmp\\out']]])

  const fallback = []
  await extractZip("C:\\tmp\\it's.zip", 'C:\\tmp\\out dir', {
    platform: 'win32',
    run: async (file, args) => {
      fallback.push([file, args])
      if (file === 'tar') throw new Error('tar failed')
    }
  })
  assert.equal(fallback[0][0], 'tar')
  assert.equal(fallback[1][0], 'powershell')
  assert.match(fallback[1][1][2], /Expand-Archive -LiteralPath 'C:\\tmp\\it''s\.zip' -DestinationPath 'C:\\tmp\\out dir' -Force/)

  const posix = []
  await extractZip('/tmp/ext.zip', '/tmp/out', {
    platform: 'darwin',
    run: async (file, args) => { posix.push([file, args]) }
  })
  assert.deepEqual(posix, [['unzip', ['-q', '-o', '/tmp/ext.zip', '-d', '/tmp/out']]])
})

test('prepareWinCommand extracts leading env vars, converts single quotes and flattens quoted newlines', () => {
  const parsed = prepareWinCommand(`FAKE_LOG='C:\\temp\\a b.jsonl' FOO="bar" BAZ=1 'C:\\Program Files\\node.exe' 'C:\\app\\run.js' --system-prompt='Line one\nLine two'`)
  assert.deepEqual(parsed.env, { FAKE_LOG: 'C:\\temp\\a b.jsonl', FOO: 'bar', BAZ: '1' })
  assert.equal(parsed.command, `"C:\\Program Files\\node.exe" "C:\\app\\run.js" --system-prompt="Line one Line two"`)
})

test('headless CLI sync-server --help works without a running Skiff instance', () => {
  const cli = path.join(__dirname, '..', 'bin', 'skiff')
  const out = execFileSync(process.execPath, [cli, 'sync-server', '--help'], { encoding: 'utf8' })
  assert.match(out, /usage: skiff sync-server/)
})
