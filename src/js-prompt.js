'use strict'
const path = require('node:path')
const log = require('./log').scope('js-prompt')

// Electron does not implement window.prompt(); this shows a small modal input window and answers the sync IPC call.
function createJsPrompt({ BrowserWindow, ipcMain, fallbackWindow }) {
  const dialogs = new Map()

  ipcMain.on('js-prompt:result', (event, value) => {
    const settle = dialogs.get(event.sender.id)
    if (!settle) return
    settle(typeof value === 'string' ? value : null)
  })

  function show(wc, { message = '', defaultValue = '', origin = '' } = {}) {
    if (!wc || wc.isDestroyed()) return Promise.resolve(null)
    const owner = BrowserWindow.fromWebContents(wc) || null
    const fallback = fallbackWindow()
    const parent = [owner, fallback].find((w) => w && !w.isDestroyed() && w.isVisible())
    return new Promise((resolve) => {
      const dialog = new BrowserWindow({
        parent: parent || undefined, modal: !!parent, show: false, width: 420, height: 210,
        resizable: false, minimizable: false, maximizable: false, fullscreenable: false, title: 'Prompt',
        webPreferences: { preload: path.join(__dirname, 'js-prompt-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
      })
      dialog.removeMenu()
      const dwc = dialog.webContents
      const id = dwc.id
      let done = false
      const settle = (value) => {
        if (done) return
        done = true
        dialogs.delete(id)
        wc.removeListener('destroyed', onGone)
        if (!dialog.isDestroyed()) dialog.destroy()
        resolve(value)
      }
      const onGone = () => settle(null)
      dialogs.set(id, settle)
      wc.once('destroyed', onGone)
      dialog.on('closed', () => settle(null))
      dialog.once('ready-to-show', () => dialog.show())
      dwc.on('will-navigate', (e) => e.preventDefault())
      dwc.setWindowOpenHandler(() => ({ action: 'deny' }))
      let host = ''
      try { host = new URL(origin).host } catch {}
      const query = {
        host,
        message: String(message ?? '').slice(0, 2000),
        value: String(defaultValue ?? '').slice(0, 4000)
      }
      dialog.loadFile(path.join(__dirname, 'js-prompt.html'), { query }).catch((e) => {
        log.error('prompt dialog failed to load', { err: e?.message })
        settle(null)
      })
    })
  }

  let queue = Promise.resolve()
  return function onPrompt(event, payload = {}) {
    const wc = event.sender
    const origin = event.senderFrame?.url || wc?.getURL?.() || ''
    if (!/^https?:\/\//i.test(origin)) { event.returnValue = null; return }
    const next = queue.then(() => show(wc, { message: payload?.message, defaultValue: payload?.defaultValue, origin }))
    queue = next.then(() => {}, () => {})
    next.then(
      (value) => { event.returnValue = value },
      () => { event.returnValue = null }
    )
  }
}

module.exports = { createJsPrompt }
