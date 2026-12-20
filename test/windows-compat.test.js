'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { extractZip } = require('../src/extensions')
const { prepareWinCommand } = require('../src/machines')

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
