'use strict'
const { pathToFileURL } = require('node:url')
const log = require('./log').scope('page-basics')

const BLOCKED_SCHEMES = new Set([
  'http:', 'https:', 'javascript:', 'vbscript:', 'data:', 'blob:', 'file:',
  'about:', 'chrome:', 'chrome-extension:', 'devtools:', 'view-source:', 'skiff:', 'filesystem:'
])

function parseExternalUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 8192) return null
  let parsed
  try { parsed = new URL(raw) } catch { return null }
  const scheme = parsed.protocol.toLowerCase()
  if (BLOCKED_SCHEMES.has(scheme) || !/^[a-z][a-z0-9+.-]*:$/.test(scheme)) return null
  return { url: parsed.href, scheme: scheme.slice(0, -1) }
}

const originOf = (url) => { try { const u = new URL(url); return ['http:', 'https:'].includes(u.protocol) ? u.origin : '' } catch { return '' } }
const clip = (s, n = 40) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }

// Builds the native right-click menu for a web page, preserving Skiff's page actions alongside spellcheck, edit, link and image items.
function buildPageContextMenu(info = {}, ctx = {}) {
  const sections = []
  const push = (items) => { const clean = items.filter(Boolean); if (clean.length) sections.push(clean) }
  const flags = info.editFlags || {}
  const selection = String(info.selectionText || '').trim()
  const misspelled = String(info.misspelledWord || '').trim()
  const suggestions = Array.isArray(info.dictionarySuggestions) ? info.dictionarySuggestions.slice(0, 6) : []

  if (misspelled) {
    push([
      ...(suggestions.length
        ? suggestions.map((word) => ({ label: word, click: () => ctx.replaceMisspelling?.(word) }))
        : [{ label: 'No Spelling Suggestions', enabled: false }]),
      { label: 'Add to Dictionary', click: () => ctx.addToDictionary?.(misspelled) }
    ])
  }

  if (info.linkURL && /^https?:/.test(info.linkURL)) {
    push([
      { label: 'Open Link in New Tab', click: () => ctx.openInBackground?.(info.linkURL) },
      { label: 'Peek Link', click: () => ctx.peekLink?.(info.linkURL) },
      { label: 'Open Link in Split', click: () => ctx.openInSplit?.(info.linkURL) },
      { label: 'Copy Link Address', click: () => ctx.copyText?.(info.linkURL) }
    ])
  }

  if (info.mediaType === 'image' && info.srcURL) {
    push([
      /^https?:/.test(info.srcURL) && { label: 'Open Image in New Tab', click: () => ctx.openInBackground?.(info.srcURL) },
      { label: 'Save Image As…', click: () => ctx.downloadURL?.(info.srcURL) },
      Number.isFinite(info.x) && Number.isFinite(info.y) && { label: 'Copy Image', click: () => ctx.copyImageAt?.(info.x, info.y) },
      { label: 'Copy Image Address', click: () => ctx.copyText?.(info.srcURL) }
    ])
  }

  if (info.isEditable) {
    push([
      { label: 'Undo', enabled: Boolean(flags.canUndo), click: () => ctx.undo?.() },
      { label: 'Redo', enabled: Boolean(flags.canRedo), click: () => ctx.redo?.() },
      { type: 'separator' },
      { label: 'Cut', enabled: Boolean(flags.canCut), click: () => ctx.cut?.() },
      { label: 'Copy', enabled: Boolean(flags.canCopy), click: () => ctx.copy?.() },
      { label: 'Paste', enabled: Boolean(flags.canPaste), click: () => ctx.paste?.() },
      { label: 'Paste as Plain Text', enabled: Boolean(flags.canPaste), click: () => ctx.pasteAndMatchStyle?.() },
      { label: 'Select All', enabled: flags.canSelectAll !== false, click: () => ctx.selectAll?.() }
    ])
  } else if (selection) {
    push([
      { label: 'Copy', enabled: flags.canCopy !== false, click: () => ctx.copy?.() },
      ctx.mac && { label: `Look Up "${clip(selection, 28)}"`, click: () => ctx.lookUp?.() },
      { label: `Search for "${clip(selection, 32)}"`, click: () => ctx.searchSelection?.(selection) }
    ])
  }

  push([
    { label: 'Back', enabled: Boolean(ctx.canGoBack), click: () => ctx.back?.() },
    { label: 'Forward', enabled: Boolean(ctx.canGoForward), click: () => ctx.forward?.() },
    { label: 'Reload', click: () => ctx.reload?.() }
  ])

  push([
    { label: 'Find in Page', click: () => ctx.openFind?.() },
    { label: 'Read Article', click: () => ctx.openReader?.() },
    { label: ctx.muted ? 'Unmute Tab' : 'Mute Tab', click: () => ctx.toggleMute?.() },
    { label: 'Site Controls', click: () => ctx.openSiteControls?.() },
    ...(ctx.moveToSpace || [])
  ])

  push([
    { label: 'Save Page As…', click: () => ctx.savePage?.() },
    { label: 'Print…', click: () => ctx.print?.() },
    ctx.canViewSource && { label: 'View Page Source', click: () => ctx.viewSource?.() },
    Number.isFinite(info.x) && Number.isFinite(info.y) && { label: 'Inspect Element', click: () => ctx.inspectElement?.(info.x, info.y) }
  ])

  const template = []
  for (const section of sections) {
    if (template.length) template.push({ type: 'separator' })
    template.push(...section)
  }
  return template
}

function createExternalUrlHandler({ dialog, shell, getWindow = () => null }) {
  const remembered = new Set()
  const inflight = new Set()

  return async function openExternalApp(url, { partition = 'persist:main', pageUrl = '' } = {}) {
    const parsed = parseExternalUrl(url)
    if (!parsed) return false
    const origin = originOf(pageUrl) || 'This page'
    const key = JSON.stringify([partition, origin, parsed.scheme])
    if (remembered.has(key)) {
      await shell.openExternal(parsed.url)
      return true
    }
    if (inflight.has(key)) return false
    inflight.add(key)
    try {
      const target = parsed.url.length > 160 ? `${parsed.url.slice(0, 157)}…` : parsed.url
      const options = {
        type: 'question',
        message: `Open ${parsed.scheme} link in an external app?`,
        detail: `${origin} wants to open:\n${target}`,
        buttons: ['Cancel', 'Open', `Always allow ${parsed.scheme} for this site`],
        defaultId: 1,
        cancelId: 0,
        noLink: true
      }
      const win = getWindow()
      const { response } = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
      if (response === 0) return false
      if (response === 2 && originOf(pageUrl)) remembered.add(key)
      await shell.openExternal(parsed.url)
      return true
    } catch (e) {
      log.warn('external app open failed', { scheme: parsed.scheme, err: e.message })
      return false
    } finally {
      inflight.delete(key)
    }
  }
}

function createCertHandler({ dialog, getWindow = () => null }) {
  const allowed = new Set()
  const pending = new Map() // host -> Promise<boolean>

  function onCertificateError(event, _wc, url, error, certificate, callback) {
    let host = ''
    try { host = new URL(url).host } catch {}
    const fp = certificate?.fingerprint || ''
    const key = `${host}|${fp}`
    if (!host) return callback(false)
    if (allowed.has(key)) {
      event.preventDefault()
      return callback(true)
    }
    event.preventDefault()
    if (pending.has(key)) {
      pending.get(key).then(callback, () => callback(false))
      return
    }
    const issuer = certificate?.issuerName || 'Unknown issuer'
    const options = {
      type: 'warning',
      message: `Your connection to ${host} is not private`,
      detail: `${error}\nIssued by: ${issuer}\n\nProceed only if you trust this server (for example a local development server or router).`,
      buttons: ['Go Back', 'Proceed anyway (unsafe)'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }
    const win = getWindow()
    const ask = Promise.resolve()
      .then(() => (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)))
      .then(({ response }) => {
        const ok = response === 1
        if (ok) allowed.add(key)
        return ok
      })
      .catch(() => false)
      .finally(() => pending.delete(key))
    pending.set(key, ask)
    ask.then(callback)
  }

  function onSelectClientCertificate(event, _wc, url, list, callback) {
    if (!Array.isArray(list) || !list.length) return callback()
    event.preventDefault()
    let host = url
    try { host = new URL(url).host } catch {}
    const labels = list.map((cert) => `${cert.subjectName || 'Certificate'} (${cert.issuerName || 'Unknown issuer'})`)
    const options = {
      type: 'question',
      message: `${host} is asking for a client certificate`,
      detail: 'Choose a certificate to identify yourself to this site.',
      buttons: ['Cancel', ...labels],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }
    const win = getWindow()
    Promise.resolve()
      .then(() => (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)))
      .then(({ response }) => callback(response > 0 ? list[response - 1] : undefined))
      .catch(() => callback())
  }

  return { onCertificateError, onSelectClientCertificate }
}

function createDevicePicker({ dialog, getWindow = () => null }) {
  const granted = new Set()
  // The permission check gets a device without the id the picker had, so a grant goes by serial number.
  // Electron itself remembers a device that has none, until it is unplugged.
  const keyOf = (partition, origin, type, device = {}) => {
    const serial = device.serialNumber ?? device.serial_number
    return serial ? JSON.stringify([partition, origin, type, Number(device.vendorId ?? device.vendor_id), Number(device.productId ?? device.product_id), serial]) : null
  }
  const requesterOf = (url) => (String(url).startsWith('chrome-extension://') ? `chrome-extension://${new URL(url).host}` : originOf(url))
  const nameOf = (ses, origin) => {
    const { host, protocol } = new URL(origin)
    return (protocol === 'chrome-extension:' && ses?.extensions?.getExtension(host)?.name) || host
  }

  function deviceIdOf(type, device) {
    if (type === 'serial') return device?.portId ?? ''
    return device?.deviceId ?? ''
  }

  function deviceLabelOf(device) {
    const parts = [device?.deviceName || device?.displayName || device?.name || device?.portName || 'Unknown device']
    if (device?.vendorId && device?.productId) parts.push(`(${device.vendorId.toString(16)}:${device.productId.toString(16)})`)
    return parts.join(' ')
  }

  function attachSession(ses, partition) {
    ses.setDevicePermissionHandler?.((details) => {
      const origin = requesterOf(details?.origin || '')
      return Boolean(origin) && granted.has(keyOf(partition, origin, details.deviceType, details.device))
    })

    const wire = (eventName, deviceType, listKey) => {
      ses.on(eventName, (event, details, callback) => {
        event.preventDefault()
        const origin = requesterOf(details?.frame?.url || details?.origin || '')
        const list = Array.isArray(details?.[listKey]) ? details[listKey] : []
        if (!origin || !list.length) return callback('')
        const labels = list.map(deviceLabelOf)
        const options = {
          type: 'question',
          message: `${nameOf(ses, origin)} wants to connect to a ${deviceType.toUpperCase()} device`,
          detail: 'Choose a device to share until Skiff quits.',
          buttons: ['Cancel', ...labels],
          defaultId: 0,
          cancelId: 0,
          noLink: true
        }
        const win = getWindow()
        Promise.resolve()
          .then(() => (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)))
          .then(({ response }) => {
            const chosen = response > 0 ? list[response - 1] : null
            const id = chosen ? deviceIdOf(deviceType, chosen) : ''
            const key = chosen && keyOf(partition, origin, deviceType, chosen)
            if (key) granted.add(key)
            callback(id)
          })
          .catch(() => callback(''))
      })
    }

    wire('select-usb-device', 'usb', 'deviceList')
    wire('select-hid-device', 'hid', 'deviceList')
    wire('select-serial-port', 'serial', 'portList')
  }

  function attachWebContents(wc) {
    wc.on('select-bluetooth-device', (event, devices, callback) => {
      event.preventDefault()
      const origin = originOf(wc.getURL())
      if (!origin || !Array.isArray(devices) || !devices.length) return callback('')
      let host = origin
      try { host = new URL(origin).host } catch {}
      const options = {
        type: 'question',
        message: `${host} wants to pair with a Bluetooth device`,
        buttons: ['Cancel', ...devices.map(deviceLabelOf)],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      }
      const win = getWindow()
      Promise.resolve()
        .then(() => (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)))
        .then(({ response }) => {
          const chosen = response > 0 ? devices[response - 1] : null
          callback(chosen?.deviceId || '')
        })
        .catch(() => callback(''))
    })
  }

  return { attachSession, attachWebContents }
}

function errorPageUrl(file, { url, code, description }) {
  const target = pathToFileURL(file)
  target.searchParams.set('url', String(url || ''))
  target.searchParams.set('code', String(code ?? ''))
  target.searchParams.set('desc', String(description || ''))
  return target.href
}

// Browser shortcuts a page must never hijack via keydown preventDefault(), matching Chromium's reserved set.
function reservedShortcut(input, shortcuts = {}, platform = process.platform) {
  if (!input || input.type !== 'keyDown' || input.isComposing || input.alt) return null
  const key = String(input.key || '').toLowerCase()
  if (input.isAutoRepeat && key !== 'tab') return null
  const mac = platform === 'darwin'
  const primary = mac ? (input.meta && !input.control) : (input.control && !input.meta)
  if (mac && primary && !input.shift && key === 'q') return { quit: true }
  let acc = null
  if (primary && !input.shift && key === 'w') acc = 'CmdOrCtrl+W'
  else if (primary && !input.shift && key === 't') acc = 'CmdOrCtrl+T'
  else if (primary && input.shift && key === 't') acc = 'CmdOrCtrl+Shift+T'
  else if (primary && input.shift && key === 'n') acc = 'CmdOrCtrl+Shift+N'
  else if (input.control && !input.meta && key === 'tab') acc = input.shift ? 'Ctrl+Shift+Tab' : 'Ctrl+Tab'
  return acc ? shortcuts[acc] || null : null
}

module.exports = {
  parseExternalUrl,
  buildPageContextMenu,
  createExternalUrlHandler,
  createCertHandler,
  createDevicePicker,
  errorPageUrl,
  reservedShortcut
}
