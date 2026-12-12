'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { open, isExternalFullscreen, readHwnd, QUNS_BUSY, QUNS_RUNNING_D3D_FULL_SCREEN, QUNS_PRESENTATION_MODE } = require('../src/win-fullscreen')

const MON = { left: 0, top: 0, right: 3840, bottom: 2160 }
const base = {
  fgHwnd: 100n,
  fgPid: 2222,
  ownPid: 1111,
  visible: true,
  iconic: false,
  className: 'Chrome_WidgetWin_1',
  fgRect: { left: 0, top: 0, right: 3840, bottom: 2088 },
  fgMonitor: 1n,
  targetMonitor: 1n,
  monitorRect: MON,
  quns: 5
}

test('isExternalFullscreen detects exclusive D3D games, busy/presentation states, and borderless fullscreen windows on the same monitor', () => {
  assert.equal(isExternalFullscreen({ ...base, quns: QUNS_RUNNING_D3D_FULL_SCREEN }), true)
  assert.equal(isExternalFullscreen({ ...base, quns: QUNS_BUSY }), true)
  assert.equal(isExternalFullscreen({ ...base, quns: QUNS_PRESENTATION_MODE }), true)
  assert.equal(isExternalFullscreen({ ...base, fgRect: { left: 0, top: 0, right: 3840, bottom: 2160 } }), true)
  assert.equal(isExternalFullscreen({ ...base, fgRect: { left: -1, top: -1, right: 3841, bottom: 2161 } }), true)
})

test('isExternalFullscreen stays false for normal maximized windows, Skiff itself, Windows shell windows, minimized windows, and other monitors', () => {
  assert.equal(isExternalFullscreen(base), false, 'maximized window above taskbar')
  assert.equal(isExternalFullscreen({ ...base, fgPid: 1111, quns: QUNS_BUSY, fgRect: MON }), false, 'own process')
  assert.equal(isExternalFullscreen({ ...base, className: 'Progman', fgRect: MON }), false, 'desktop Progman')
  assert.equal(isExternalFullscreen({ ...base, className: 'WorkerW', fgRect: MON }), false, 'desktop WorkerW')
  assert.equal(isExternalFullscreen({ ...base, className: 'Shell_TrayWnd', fgRect: MON }), false, 'taskbar')
  assert.equal(isExternalFullscreen({ ...base, iconic: true, quns: QUNS_RUNNING_D3D_FULL_SCREEN, fgRect: MON }), false, 'minimized')
  assert.equal(isExternalFullscreen({ ...base, visible: false, quns: QUNS_RUNNING_D3D_FULL_SCREEN, fgRect: MON }), false, 'hidden')
  assert.equal(isExternalFullscreen({ ...base, fgMonitor: 2n, targetMonitor: 1n, quns: QUNS_RUNNING_D3D_FULL_SCREEN, fgRect: MON }), false, 'different monitor')
  assert.equal(isExternalFullscreen({ ...base, fgHwnd: 0n, quns: QUNS_BUSY }), false, 'no foreground window')
})

test('readHwnd decodes 64-bit and 32-bit native window handle buffers', () => {
  const b64 = Buffer.alloc(8)
  b64.writeBigUInt64LE(0x123456789abcdefn, 0)
  assert.equal(readHwnd(b64), 0x123456789abcdefn)
  const b32 = Buffer.alloc(4)
  b32.writeUInt32LE(0x12345678, 0)
  assert.equal(readHwnd(b32), 0x12345678n)
  assert.equal(readHwnd(42), 42n)
  assert.equal(readHwnd(null), 0n)
})

test('open returns null off Windows and binds Win32 APIs cleanly on Windows', () => {
  const api = open()
  if (process.platform !== 'win32') {
    assert.equal(api, null)
  } else {
    assert.ok(api && typeof api.isFullscreen === 'function')
    assert.equal(typeof api.isFullscreen(0n), 'boolean')
  }
})
