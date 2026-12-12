'use strict'

const log = require('./log').scope('win-fullscreen')

const MONITOR_DEFAULTTONEAREST = 2
const QUNS_BUSY = 2
const QUNS_RUNNING_D3D_FULL_SCREEN = 3
const QUNS_PRESENTATION_MODE = 4
const FULLSCREEN_STATES = new Set([QUNS_BUSY, QUNS_RUNNING_D3D_FULL_SCREEN, QUNS_PRESENTATION_MODE])
const SHELL_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd'])

function readHwnd(handle) {
  if (typeof handle === 'bigint' || typeof handle === 'number') return BigInt(handle)
  if (Buffer.isBuffer(handle)) {
    if (handle.length >= 8) return handle.readBigUInt64LE(0)
    if (handle.length >= 4) return BigInt(handle.readUInt32LE(0))
  }
  return 0n
}

function coversMonitor(rect, monitor) {
  if (!rect || !monitor) return false
  return rect.left <= monitor.left && rect.top <= monitor.top && rect.right >= monitor.right && rect.bottom >= monitor.bottom
}

// Pure decision helper: true when another process has a full-screen window (game or video) on the same monitor as target.
function isExternalFullscreen(s) {
  if (!s || !s.fgHwnd) return false
  if (s.fgPid === s.ownPid) return false
  if (!s.visible || s.iconic) return false
  if (SHELL_CLASSES.has(s.className)) return false
  if (s.targetMonitor && s.fgMonitor && s.fgMonitor !== s.targetMonitor) return false
  if (FULLSCREEN_STATES.has(s.quns)) return true
  return coversMonitor(s.fgRect, s.monitorRect)
}

function bind() {
  const koffi = require('koffi')
  const user32 = koffi.load('user32.dll')
  const shell32 = koffi.load('shell32.dll')
  const Rect = koffi.struct('SkiffWinRect', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' })
  const MonitorInfo = koffi.struct('SkiffWinMonitorInfo', { cbSize: 'uint32', rcMonitor: Rect, rcWork: Rect, dwFlags: 'uint32' })

  const GetForegroundWindow = user32.func('uintptr_t GetForegroundWindow()')
  const GetWindowThreadProcessId = user32.func('uint32_t GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t*)')
  const IsWindowVisible = user32.func('int IsWindowVisible(uintptr_t)')
  const IsIconic = user32.func('int IsIconic(uintptr_t)')
  const GetClassNameA = user32.func('int GetClassNameA(uintptr_t, _Out_ uint8_t*, int)')
  const GetWindowRect = user32.func('int GetWindowRect(uintptr_t, _Out_ SkiffWinRect*)')
  const MonitorFromWindow = user32.func('uintptr_t MonitorFromWindow(uintptr_t, uint32_t)')
  const GetMonitorInfoW = user32.func('int GetMonitorInfoW(uintptr_t, _Inout_ SkiffWinMonitorInfo*)')
  const SHQueryUserNotificationState = shell32.func('int32_t SHQueryUserNotificationState(_Out_ int32_t*)')

  const ownPid = process.pid
  const pidOut = [0]
  const qunsOut = [0]
  const classBuf = Buffer.alloc(64)

  return {
    isFullscreen(targetHandle) {
      const fg = BigInt(GetForegroundWindow() || 0)
      if (!fg) return false
      pidOut[0] = 0
      GetWindowThreadProcessId(fg, pidOut)
      const fgPid = pidOut[0]
      if (!fgPid || fgPid === ownPid) return false

      const visible = Boolean(IsWindowVisible(fg))
      const iconic = Boolean(IsIconic(fg))
      if (!visible || iconic) return false

      const len = GetClassNameA(fg, classBuf, classBuf.length)
      const className = len > 0 ? classBuf.toString('ascii', 0, len) : ''

      const target = readHwnd(targetHandle)
      const fgMonitor = BigInt(MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST) || 0)
      const targetMonitor = target ? BigInt(MonitorFromWindow(target, MONITOR_DEFAULTTONEAREST) || 0) : 0n

      qunsOut[0] = 0
      const quns = SHQueryUserNotificationState(qunsOut) === 0 ? qunsOut[0] : 0

      const fgRect = { left: 0, top: 0, right: 0, bottom: 0 }
      const hasRect = Boolean(GetWindowRect(fg, fgRect))
      const info = { cbSize: 40, rcMonitor: { left: 0, top: 0, right: 0, bottom: 0 }, rcWork: { left: 0, top: 0, right: 0, bottom: 0 }, dwFlags: 0 }
      const hasMon = fgMonitor ? Boolean(GetMonitorInfoW(fgMonitor, info)) : false

      return isExternalFullscreen({
        fgHwnd: fg,
        fgPid,
        ownPid,
        visible,
        iconic,
        className,
        fgRect: hasRect ? fgRect : null,
        fgMonitor,
        targetMonitor,
        monitorRect: hasMon ? info.rcMonitor : null,
        quns
      })
    }
  }
}

// null off Windows or if Win32 bindings fail; else { isFullscreen(targetHandle) }.
function open() {
  if (process.platform !== 'win32') return null
  try {
    const api = bind()
    log.info('win-fullscreen open')
    return api
  } catch (error) {
    log.error('win-fullscreen unavailable', { err: error.message })
    return null
  }
}

module.exports = { open, isExternalFullscreen, coversMonitor, readHwnd, QUNS_BUSY, QUNS_RUNNING_D3D_FULL_SCREEN, QUNS_PRESENTATION_MODE }
