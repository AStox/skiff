'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { iconOf, pick } = require('../src/extension-icon')

test('pick takes a string as is, the smallest size of at least 32 from a map, else the largest', () => {
  assert.equal(pick('a.png'), 'a.png')
  assert.equal(pick({ 16: 'a.png', 48: 'c.png', 32: 'b.png', 128: 'd.png' }), 'b.png')
  assert.equal(pick({ 16: 'a.png', 24: 'b.png' }), 'b.png')
  assert.equal(pick({ 64: 'b.png', 128: 'c.png' }), 'b.png')
  assert.equal(pick(undefined), '')
  assert.equal(pick({}), '')
})

test('iconOf prefers the action icon, falls back to the manifest icons, refuses paths outside the folder and follows an in-place update', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-icon-'))
  const folder = path.join(root, 'ext')
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(root, 'secret.png'), 'secret')
  fs.writeFileSync(path.join(folder, 'own.png'), 'one')
  fs.writeFileSync(path.join(folder, 'bar.svg'), '<svg/>')
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'no')
  const data = (type, text) => `data:${type};base64,${Buffer.from(text).toString('base64')}`

  assert.equal(iconOf(folder, { browser_action: { default_icon: 'bar.svg' }, icons: { 32: 'own.png' } }), data('image/svg+xml', '<svg/>'))
  assert.equal(iconOf(folder, { action: { default_icon: { 16: 'missing.png' } }, icons: { 32: '/own.png' } }), data('image/png', 'one'))
  assert.equal(iconOf(folder, {}), '')
  assert.equal(iconOf(folder, { icons: { 32: 'notes.txt' } }), '')
  assert.equal(iconOf(folder, { browser_action: { default_icon: '../secret.png' }, icons: { 32: 'sub/../../secret.png' } }), '')
  try {
    fs.symlinkSync(path.join(root, 'secret.png'), path.join(folder, 'link.png'))
    assert.equal(iconOf(folder, { icons: { 32: 'link.png' } }), '')
  } catch (e) {
    if (process.platform !== 'win32' || e.code !== 'EPERM') throw e
  }
  const linkDir = path.join(folder, 'linkdir')
  fs.symlinkSync(root, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(iconOf(folder, { icons: { 32: 'linkdir/secret.png' } }), '')
  if (process.platform === 'win32') fs.rmdirSync(linkDir)
  else fs.unlinkSync(linkDir)

  fs.writeFileSync(path.join(folder, 'own.png'), 'newer')
  assert.equal(iconOf(folder, { icons: { 32: 'own.png' } }), data('image/png', 'newer'))
  fs.rmSync(root, { recursive: true })
})
