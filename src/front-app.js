'use strict'

const log = require('./log').scope('front-app')

const OBJC = '/usr/lib/libobjc.A.dylib'

function bindMac() {
  const koffi = require('koffi')
  const objc = koffi.load(OBJC)
  const getClass = objc.func('void* objc_getClass(const char*)')
  const selector = objc.func('void* sel_registerName(const char*)')
  const send = (ret, ...args) => objc.func('objc_msgSend', ret, ['void*', 'void*', ...args])
  const ptr = send('void*')
  const pidOf = send('int')
  const withPid = send('void*', 'int')
  const activate = send('bool', 'uint64_t')
  const sel = new Map()
  const s = (name) => sel.get(name) ?? sel.set(name, selector(name)).get(name)
  const cls = (name) => getClass(name)
  return {
    current() {
      const app = ptr(ptr(cls('NSWorkspace'), s('sharedWorkspace')), s('frontmostApplication'))
      const pid = app ? pidOf(app, s('processIdentifier')) : 0
      return pid && pid !== process.pid ? pid : null
    },
    restore(pid) {
      const target = withPid(cls('NSRunningApplication'), s('runningApplicationWithProcessIdentifier:'), pid)
      return target ? activate(target, s('activateWithOptions:'), 0) : false
    }
  }
}

function bindWin() {
  const koffi = require('koffi')
  const user32 = koffi.load('user32.dll')
  const GetForegroundWindow = user32.func('uintptr_t GetForegroundWindow()')
  const GetWindowThreadProcessId = user32.func('uint32_t GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t*)')
  const IsWindow = user32.func('int IsWindow(uintptr_t)')
  const SetForegroundWindow = user32.func('int SetForegroundWindow(uintptr_t)')
  return {
    current() {
      const hwnd = GetForegroundWindow()
      if (!hwnd) return null
      const pid = [0]
      GetWindowThreadProcessId(hwnd, pid)
      return pid[0] === process.pid ? null : hwnd
    },
    restore: (hwnd) => Boolean(IsWindow(hwnd)) && Boolean(SetForegroundWindow(hwnd))
  }
}

let api
function bound() {
  if (api !== undefined) return api
  api = null
  try {
    if (process.platform === 'darwin') api = bindMac()
    else if (process.platform === 'win32') api = bindWin()
  } catch (error) {
    log.error('front-app unavailable', { err: error.message })
  }
  return api
}

// The app in front right now as an opaque handle (macOS pid, Windows hwnd); null when it is Skiff, unknown or unsupported.
function current() {
  try {
    return bound()?.current() ?? null
  } catch (error) {
    log.error('front-app current failed', { err: error.message })
    return null
  }
}

// Asks the system to put that app back in front, leaving Skiff's windows open behind it; true when the request was made.
function restore(handle) {
  try {
    return Boolean(bound()?.restore(handle))
  } catch (error) {
    log.error('front-app restore failed', { err: error.message })
    return false
  }
}

module.exports = { current, restore }
