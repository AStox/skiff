'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const {
  parseExternalUrl,
  buildPageContextMenu,
  createExternalUrlHandler,
  createCertHandler,
  createDevicePicker,
  errorPageUrl,
  reservedShortcut
} = require('../src/page-basics')
const { createJsPrompt } = require('../src/js-prompt')

test('parseExternalUrl accepts external app schemes and rejects web or dangerous schemes', () => {
  assert.deepEqual(parseExternalUrl('mailto:ada@example.com'), { url: 'mailto:ada@example.com', scheme: 'mailto' })
  assert.deepEqual(parseExternalUrl('zoommtg://zoom.us/join?confno=1'), { url: 'zoommtg://zoom.us/join?confno=1', scheme: 'zoommtg' })
  assert.deepEqual(parseExternalUrl('slack://open'), { url: 'slack://open', scheme: 'slack' })
  assert.deepEqual(parseExternalUrl('vscode://file/tmp/a.js'), { url: 'vscode://file/tmp/a.js', scheme: 'vscode' })
  for (const bad of ['https://example.com', 'http://localhost:3000', 'javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'vbscript:msgbox(1)', 'skiff://tab/t1', 'view-source:https://example.com', 'chrome-extension://abc/x.html', '', 'not a url']) {
    assert.equal(parseExternalUrl(bad), null, `expected ${bad} to be rejected`)
  }
})

test('buildPageContextMenu covers spellcheck, editable flags, selection, links, images and empty info', () => {
  assert.ok(buildPageContextMenu({}, {}).some((i) => i.label === 'Find in Page'))

  const called = []
  const menu = buildPageContextMenu({
    misspelledWord: 'helo',
    dictionarySuggestions: ['hello', 'halo'],
    isEditable: true,
    editFlags: { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
    linkURL: 'https://example.com/a',
    mediaType: 'image',
    srcURL: 'https://example.com/pic.png',
    x: 12,
    y: 34
  }, {
    canGoBack: true, canGoForward: false, muted: true, canViewSource: true,
    replaceMisspelling: (w) => called.push(['spell', w]),
    addToDictionary: (w) => called.push(['dict', w]),
    openInBackground: (u) => called.push(['bg', u]),
    copyText: (t) => called.push(['copy', t]),
    inspectElement: (x, y) => called.push(['inspect', x, y])
  })
  const labels = menu.filter((i) => i.label).map((i) => i.label)
  for (const expected of ['hello', 'halo', 'Add to Dictionary', 'Open Link in New Tab', 'Copy Link Address', 'Save Image As…', 'Copy Image', 'Paste as Plain Text', 'Unmute Tab', 'Save Page As…', 'View Page Source', 'Inspect Element']) {
    assert.ok(labels.includes(expected), `missing ${expected}`)
  }
  menu.find((i) => i.label === 'hello').click()
  menu.find((i) => i.label === 'Add to Dictionary').click()
  menu.find((i) => i.label === 'Open Link in New Tab').click()
  menu.find((i) => i.label === 'Inspect Element').click()
  assert.deepEqual(called, [['spell', 'hello'], ['dict', 'helo'], ['bg', 'https://example.com/a'], ['inspect', 12, 34]])

  const selMenu = buildPageContextMenu({ selectionText: 'electron browser', editFlags: { canCopy: true } }, { mac: true })
  const selLabels = selMenu.filter((i) => i.label).map((i) => i.label)
  assert.ok(selLabels.some((l) => l.startsWith('Look Up "electron browser"')))
  assert.ok(selLabels.some((l) => l.startsWith('Search for "electron browser"')))
})

test('createExternalUrlHandler prompts, remembers per origin and scheme, and blocks on cancel', async () => {
  const opened = []
  let prompts = 0
  let answer = 0
  const open = createExternalUrlHandler({
    dialog: { showMessageBox: async () => { prompts++; return { response: answer } } },
    shell: { openExternal: async (u) => { opened.push(u) } }
  })
  assert.equal(await open('mailto:a@b.com', { partition: 'persist:main', pageUrl: 'https://site.test/' }), false)
  assert.equal(opened.length, 0)
  answer = 2
  assert.equal(await open('mailto:a@b.com', { partition: 'persist:main', pageUrl: 'https://site.test/' }), true)
  assert.equal(await open('mailto:c@d.com', { partition: 'persist:main', pageUrl: 'https://site.test/other' }), true)
  assert.equal(prompts, 2)
  assert.equal(opened.length, 2)
  // Different origin must prompt again.
  answer = 1
  assert.equal(await open('mailto:e@f.com', { partition: 'persist:main', pageUrl: 'https://other.test/' }), true)
  assert.equal(prompts, 3)
})

test('createCertHandler remembers bypassed host+fingerprint pairs and picks client certificates', async () => {
  let answer = 0
  let prompts = 0
  const certs = createCertHandler({
    dialog: { showMessageBox: async () => { prompts++; return { response: answer } } }
  })
  const check = (url, fp) => new Promise((resolve) => {
    let prevented = false
    certs.onCertificateError({ preventDefault: () => { prevented = true } }, null, url, 'ERR_CERT_AUTHORITY_INVALID', { fingerprint: fp, issuerName: 'Self' }, (ok) => resolve({ ok, prevented }))
  })
  assert.deepEqual(await check('https://dev.local:8443/', 'fp1'), { ok: false, prevented: true })
  answer = 1
  assert.deepEqual(await check('https://dev.local:8443/', 'fp1'), { ok: true, prevented: true })
  assert.deepEqual(await check('https://dev.local:8443/api', 'fp1'), { ok: true, prevented: true })
  assert.equal(prompts, 2)
  // Different fingerprint re-prompts.
  answer = 0
  assert.deepEqual(await check('https://dev.local:8443/', 'fp2'), { ok: false, prevented: true })
  assert.equal(prompts, 3)

  // Client certificate picker.
  const list = [{ subjectName: 'Alice', issuerName: 'Corp CA' }, { subjectName: 'Bob', issuerName: 'Corp CA' }]
  answer = 2
  const chosen = await new Promise((resolve) => certs.onSelectClientCertificate({ preventDefault: () => {} }, null, 'https://mtls.test/', list, resolve))
  assert.equal(chosen, list[1])
  answer = 0
  const cancelled = await new Promise((resolve) => certs.onSelectClientCertificate({ preventDefault: () => {} }, null, 'https://mtls.test/', list, resolve))
  assert.equal(cancelled, undefined)
})

test('createDevicePicker selects devices and remembers grants per partition and origin', async () => {
  let answer = 1
  const asked = []
  const picker = createDevicePicker({ dialog: { showMessageBox: async (options) => { asked.push(options.message); return { response: answer } } } })
  const attach = (partition) => {
    const ses = new EventEmitter()
    ses.extensions = { getExtension: (id) => (id === 'abcdef' ? { name: 'Rabby Wallet' } : null) }
    ses.setDevicePermissionHandler = (fn) => { ses.check = fn }
    picker.attachSession(ses, partition)
    return ses
  }
  const ses = attach('persist:main'), other = attach('persist:other')
  const pick = (type, url, device) => new Promise((resolve) => ses.emit(`select-${type}-device`, { preventDefault: () => {} }, { frame: { url }, deviceList: [device] }, resolve))

  // Electron 45: the picker's HID device has a deviceId, the one in the permission check does not.
  const ledger = { name: 'Nano S', vendorId: 0x2c97, productId: 0x1011, serialNumber: '0001' }
  for (const [type, url, origin, name] of [
    ['hid', 'chrome-extension://abcdef/index.html#/import', 'chrome-extension://abcdef', 'Rabby Wallet'],
    ['hid', 'https://wallet.test/connect', 'https://wallet.test', 'wallet.test'],
    ['usb', 'https://wallet.test/connect', 'https://wallet.test', 'wallet.test']
  ]) {
    const allowed = (from, by, device = ledger) => from.check({ origin: by, deviceType: type, device })
    assert.equal(allowed(ses, origin), false)
    answer = 0
    assert.equal(await pick(type, url, { ...ledger, deviceId: 'physical-1' }), '')
    assert.equal(allowed(ses, origin), false)
    answer = 1
    assert.equal(await pick(type, url, { ...ledger, deviceId: 'physical-1' }), 'physical-1')
    assert.equal(asked.at(-1), `${name} wants to connect to a ${type.toUpperCase()} device`)
    assert.equal(allowed(ses, origin), true)
    assert.equal(allowed(ses, 'https://other.test'), false)
    assert.equal(allowed(ses, 'chrome-extension://other'), false)
    assert.equal(allowed(other, origin), false)
    assert.equal(allowed(ses, origin, { ...ledger, productId: 0x1015 }), false)
  }

  // Without a serial number nothing is remembered here, so no other such device gets in.
  assert.equal(await pick('hid', 'https://wallet.test/', { name: 'Pad', vendorId: 1, productId: 2, guid: 'g1', deviceId: 'g1' }), 'g1')
  assert.equal(ses.check({ origin: 'https://wallet.test', deviceType: 'hid', device: { name: 'Pad', vendorId: 1, productId: 2, guid: 'g2' } }), false)
  assert.equal(await pick('hid', 'file:///x.html', { ...ledger, deviceId: 'physical-1' }), '')
})

test('createJsPrompt handles submit, cancel, and non-HTTP rejection', async () => {
  const ipc = new EventEmitter()
  const windows = []
  class FakeWindow extends EventEmitter {
    constructor() {
      super()
      this.destroyed = false
      this.webContents = Object.assign(new EventEmitter(), { id: windows.length + 100, setWindowOpenHandler() {} })
      windows.push(this)
    }
    removeMenu() {}
    show() {}
    isDestroyed() { return this.destroyed }
    isVisible() { return true }
    destroy() { this.destroyed = true; this.emit('closed') }
    async loadFile(_file, { query }) { this.query = query; this.emit('ready-to-show') }
  }
  FakeWindow.fromWebContents = () => null
  const onPrompt = createJsPrompt({ BrowserWindow: FakeWindow, ipcMain: ipc, fallbackWindow: () => null })

  // Non-HTTP frame is refused synchronously.
  const badEv = { sender: Object.assign(new EventEmitter(), { isDestroyed: () => false }), senderFrame: { url: 'file:///x.html' } }
  onPrompt(badEv, { message: 'x' })
  assert.equal(badEv.returnValue, null)

  // HTTP frame resolves when js-prompt:result arrives.
  const ev = { sender: Object.assign(new EventEmitter(), { isDestroyed: () => false }), senderFrame: { url: 'https://app.test/page' } }
  onPrompt(ev, { message: 'Name?', defaultValue: 'Ada' })
  await new Promise((r) => setImmediate(r))
  assert.equal(windows.length, 1)
  assert.equal(windows[0].query.host, 'app.test')
  assert.equal(windows[0].query.message, 'Name?')
  assert.equal(windows[0].query.value, 'Ada')
  ipc.emit('js-prompt:result', { sender: windows[0].webContents }, 'Grace')
  await new Promise((r) => setImmediate(r))
  assert.equal(ev.returnValue, 'Grace')
})

test('errorPageUrl encodes url, code and description', () => {
  const href = errorPageUrl('/tmp/error-page.html', { url: 'https://down.test/?a=1&b=2', code: -105, description: 'ERR_NAME_NOT_RESOLVED' })
  const u = new URL(href)
  assert.equal(u.searchParams.get('url'), 'https://down.test/?a=1&b=2')
  assert.equal(u.searchParams.get('code'), '-105')
  assert.equal(u.searchParams.get('desc'), 'ERR_NAME_NOT_RESOLVED')
})

test('reservedShortcut matches core browser shortcuts per platform and ignores page-owned or non-matching keys', () => {
  const shortcuts = {
    'CmdOrCtrl+W': { method: 'tabs.close' },
    'CmdOrCtrl+T': { method: 'ui.emit', params: { name: 'new-tab' } },
    'CmdOrCtrl+Shift+T': { method: 'archive.restore' },
    'CmdOrCtrl+Shift+N': { method: 'incognito.toggle' },
    'Ctrl+Tab': { method: 'tabs.cycle', params: { delta: 1 } },
    'Ctrl+Shift+Tab': { method: 'tabs.cycle', params: { delta: -1 } },
    'CmdOrCtrl+F': { method: 'ui.openFind' }
  }
  const key = (k, mods = {}) => ({ type: 'keyDown', key: k, meta: false, control: false, shift: false, alt: false, isAutoRepeat: false, isComposing: false, ...mods })

  assert.deepEqual(reservedShortcut(key('w', { meta: true }), shortcuts, 'darwin'), { method: 'tabs.close' })
  assert.deepEqual(reservedShortcut(key('W', { meta: true }), shortcuts, 'darwin'), { method: 'tabs.close' })
  assert.deepEqual(reservedShortcut(key('t', { meta: true }), shortcuts, 'darwin'), { method: 'ui.emit', params: { name: 'new-tab' } })
  assert.deepEqual(reservedShortcut(key('T', { meta: true, shift: true }), shortcuts, 'darwin'), { method: 'archive.restore' })
  assert.deepEqual(reservedShortcut(key('N', { meta: true, shift: true }), shortcuts, 'darwin'), { method: 'incognito.toggle' })
  assert.deepEqual(reservedShortcut(key('Tab', { control: true }), shortcuts, 'darwin'), { method: 'tabs.cycle', params: { delta: 1 } })
  assert.deepEqual(reservedShortcut(key('Tab', { control: true, shift: true }), shortcuts, 'darwin'), { method: 'tabs.cycle', params: { delta: -1 } })
  assert.deepEqual(reservedShortcut(key('q', { meta: true }), shortcuts, 'darwin'), { quit: true })

  assert.deepEqual(reservedShortcut(key('w', { control: true }), shortcuts, 'linux'), { method: 'tabs.close' })
  assert.equal(reservedShortcut(key('w', { meta: true }), shortcuts, 'linux'), null)
  assert.equal(reservedShortcut(key('w', { control: true }), shortcuts, 'darwin'), null)
  assert.equal(reservedShortcut(key('q', { control: true }), shortcuts, 'linux'), null)

  // Non-reserved shortcuts, plain keys, extra modifiers, keyUp, composing, auto-repeat (except Tab), and removed bindings are ignored.
  assert.equal(reservedShortcut(key('f', { meta: true }), shortcuts, 'darwin'), null)
  assert.equal(reservedShortcut(key('w'), shortcuts, 'darwin'), null)
  assert.equal(reservedShortcut(key('w', { meta: true, shift: true }), shortcuts, 'darwin'), null)
  assert.equal(reservedShortcut(key('w', { meta: true, alt: true }), shortcuts, 'darwin'), null)
  assert.equal(reservedShortcut(key('w', { meta: true, control: true }), shortcuts, 'darwin'), null)
  assert.equal(reservedShortcut({ ...key('w', { meta: true }), type: 'keyUp' }, shortcuts, 'darwin'), null)
  assert.equal(reservedShortcut({ ...key('w', { meta: true }), isComposing: true }, shortcuts, 'darwin'), null)
  assert.equal(reservedShortcut({ ...key('w', { meta: true }), isAutoRepeat: true }, shortcuts, 'darwin'), null)
  assert.deepEqual(reservedShortcut({ ...key('Tab', { control: true }), isAutoRepeat: true }, shortcuts, 'darwin'), { method: 'tabs.cycle', params: { delta: 1 } })
  assert.equal(reservedShortcut(key('w', { meta: true }), {}, 'darwin'), null)
})
