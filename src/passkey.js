'use strict'

const path = require('node:path')
const log = require('./log').scope('passkey')

// Electron shows no authenticator window for a WebAuthn request, so the page would wait out its timeout in silence.
// preload-page.js reports each request; this opens a small modal over the tab's window whose Cancel aborts it.
// Only the host and the kind of request are logged, never the challenge or any credential.
function createPasskey({ BrowserWindow, ipcMain, fallbackWindow }) {
  const dialogs = new Map() // dialog webContents id -> settle(outcome)
  const requests = new Map() // requesting frame -> { id, settle }
  const keyOf = (frame) => `${frame.processId}:${frame.routingId}`

  ipcMain.on('passkey:cancel', (event) => dialogs.get(event.sender.id)?.('cancelled'))
  ipcMain.on('passkey:end', (event, id) => {
    const request = event.senderFrame && requests.get(keyOf(event.senderFrame))
    if (request?.id === id) request.settle('done')
  })
  ipcMain.on('passkey:begin', (event, req) => {
    const frame = event.senderFrame
    const wc = event.sender
    // Chromium rejects a second request from a frame that has one pending, so that one gets no popup of its own.
    if (!frame || wc.isDestroyed() || !Number.isSafeInteger(req?.id) || requests.has(keyOf(frame))) return
    let url
    try { url = new URL(frame.url) } catch { return }
    if (!/^https?:$/.test(url.protocol)) return
    const host = url.hostname
    const kind = req.kind === 'create' ? 'create' : 'get'
    // The page picks the rp id, so only one that Chromium would accept for this host is shown.
    const shown = typeof req.rpId === 'string' && (host === req.rpId || host.endsWith('.' + req.rpId)) ? req.rpId : host
    const owner = BrowserWindow.fromWebContents(wc)
    const parent = [owner, fallbackWindow()].find((w) => w && !w.isDestroyed() && w.isVisible())
    const dialog = new BrowserWindow({
      parent: parent || undefined, modal: !!parent, show: false, width: 420, height: 180, useContentSize: true,
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false, title: 'Passkey',
      webPreferences: { preload: path.join(__dirname, 'passkey-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
    })
    dialog.removeMenu()
    const dwc = dialog.webContents
    const dialogId = dwc.id
    const key = keyOf(frame)
    const nodeId = frame.frameTreeNodeId
    const where = { host, kind }
    const t = Date.now()
    let finished = false
    // 'cancelled' (Cancel, Escape, the window closed) also aborts the page's request; 'done' means it ended or the page left.
    const settle = (outcome) => {
      if (finished) return
      finished = true
      requests.delete(key)
      dialogs.delete(dialogId)
      for (const name of ['destroyed', 'render-process-gone']) wc.removeListener(name, onGone)
      wc.removeListener('did-start-navigation', onNavigate)
      if (!dialog.isDestroyed()) dialog.destroy()
      if (outcome === 'cancelled') { try { frame.send('passkey:abort', req.id) } catch {} }
      log.info(`passkey ${outcome}`, { ...where, ms: Date.now() - t })
    }
    const onGone = () => settle('done')
    const onNavigate = (e) => { if (!e.isSameDocument && (e.isMainFrame || e.frame?.frameTreeNodeId === nodeId)) settle('done') }
    requests.set(key, { id: req.id, settle })
    dialogs.set(dialogId, settle)
    for (const name of ['destroyed', 'render-process-gone']) wc.once(name, onGone)
    wc.on('did-start-navigation', onNavigate)
    dialog.on('closed', () => settle('cancelled'))
    dialog.once('ready-to-show', () => dialog.show())
    dwc.on('will-navigate', (e) => e.preventDefault())
    dwc.setWindowOpenHandler(() => ({ action: 'deny' }))
    log.info('passkey prompted', where)
    dialog.loadFile(path.join(__dirname, 'passkey.html'), { query: { kind, host: shown } }).catch((e) => { log.error('passkey dialog failed to load', { ...where, err: e?.message }); settle('cancelled') })
  })
}

module.exports = { createPasskey }
