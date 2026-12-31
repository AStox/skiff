'use strict'
// Runs in every frame of a persistent session, and as a service-worker preload there. In extension pages and in an
// extension's service worker it adds the chrome.* surface Electron lacks and uBlock Origin, Rabby, MetaMask and Phantom expect:
// tab and navigation events, windows, notifications, identity, action/browserAction, privacy, and tab calls answered by the main process.
// Extension pages have no context isolation, so the page's own chrome object is patched directly; browser is uBO's
// alias of it. A service worker's preload runs in an isolated world and installs the same shim into the worker's world.
// In web pages it holds the first script until the extensions have taken the frame's navigation event, so what a
// blocker injects from it lands before the page's own scripts.
const { ipcRenderer, contextBridge } = require('electron')

// Runs in the world that owns chrome, so it holds no reference to this file's scope; bridge is the only way out. A web
// page's own service worker has no chrome.runtime.id and gets nothing, and loses the WebHID names main.js turns on for
// extension workers: Chrome shows them to no site, and captchas compare.
function install(bridge) {
  if (!globalThis.chrome?.runtime?.id) {
    delete globalThis.WorkerNavigator?.prototype.hid
    for (const name of ['HID', 'HIDDevice', 'HIDConnectionEvent', 'HIDInputReportEvent']) delete globalThis[name]
    return
  }
  const listeners = new Map()
  const events = new Map()
  const event = (name) => {
    if (!events.has(name)) {
      const fns = new Set()
      listeners.set(name, fns)
      events.set(name, { addListener: (fn) => { fns.add(fn); if (name === 'webNavigation.onBeforeNavigate') bridge.announce?.() }, removeListener: (fn) => fns.delete(fn), hasListener: (fn) => fns.has(fn), hasListeners: () => fns.size > 0 })
    }
    return events.get(name)
  }
  const dispatch = (name, args) => {
    for (const fn of listeners.get(name) || []) {
      try { fn(...args) } catch (e) { console.error(`${name} listener failed`, e) }
    }
  }
  bridge.listen(dispatch)
  const call = (method) => (...args) => {
    const callback = typeof args.at(-1) === 'function' ? args.pop() : null
    const result = bridge.invoke(method, args)
    if (callback) { result.then((value) => callback(value), () => callback()); return }
    return result
  }
  const done = (...args) => {
    const callback = typeof args.at(-1) === 'function' ? args.pop() : null
    if (callback) callback()
    return Promise.resolve()
  }
  const setting = () => ({
    get: (_d, callback) => { const value = { levelOfControl: 'not_controllable' }; if (callback) callback(value); return Promise.resolve(value) },
    set: done,
    clear: done,
    onChange: event('privacy.onChange')
  })
  const patch = (chrome) => {
    const action = { setIcon: done, setBadgeText: done, setBadgeBackgroundColor: done, setBadgeTextColor: done, setTitle: done, setPopup: call('action.setPopup'), getPopup: call('action.getPopup'), enable: done, disable: done, getBadgeText: call('browserAction.getBadgeText'), onClicked: event('browserAction.onClicked') }
    chrome.browserAction = action
    if (chrome.action) {
      Object.assign(chrome.action, action)
      delete chrome.action.openPopup
    }
    chrome.contextMenus = { create: (props, callback) => { if (callback) callback(); return props.id }, update: done, remove: done, removeAll: done, onClicked: event('contextMenus.onClicked') }
    chrome.privacy = { network: { networkPredictionEnabled: setting(), webRTCIPHandlingPolicy: setting() }, websites: { hyperlinkAuditingEnabled: setting() }, services: {} }
    chrome.windows = { WINDOW_ID_NONE: -1, WINDOW_ID_CURRENT: -2, get: call('windows.get'), getCurrent: call('windows.getCurrent'), getLastFocused: call('windows.getLastFocused'), getAll: call('windows.getAll'), create: call('windows.create'), update: call('windows.update'), remove: call('windows.remove'), onFocusChanged: event('windows.onFocusChanged'), onCreated: event('windows.onCreated'), onRemoved: event('windows.onRemoved') }
    chrome.identity = { getRedirectURL: (p = '') => `https://${chrome.runtime.id}.chromiumapp.org/${String(p).replace(/^\/+/, '')}`, launchWebAuthFlow: call('identity.launchWebAuthFlow') }
    chrome.notifications = { create: call('notifications.create'), clear: call('notifications.clear'), onClicked: event('notifications.onClicked'), onClosed: event('notifications.onClosed') }
    chrome.webNavigation = { getFrame: call('webNavigation.getFrame'), getAllFrames: call('webNavigation.getAllFrames'), onBeforeNavigate: event('webNavigation.onBeforeNavigate'), onCommitted: event('webNavigation.onCommitted'), onDOMContentLoaded: event('webNavigation.onDOMContentLoaded'), onCompleted: event('webNavigation.onCompleted'), onErrorOccurred: event('webNavigation.onErrorOccurred'), onCreatedNavigationTarget: event('webNavigation.onCreatedNavigationTarget'), onHistoryStateUpdated: event('webNavigation.onHistoryStateUpdated'), onReferenceFragmentUpdated: event('webNavigation.onReferenceFragmentUpdated') }
    if (chrome.tabs) {
      chrome.tabs.TAB_ID_NONE ??= -1
      for (const name of ['get', 'getCurrent', 'query', 'create', 'remove', 'update', 'insertCSS', 'removeCSS']) chrome.tabs[name] = call(`tabs.${name}`)
      for (const name of ['onCreated', 'onUpdated', 'onRemoved', 'onActivated']) chrome.tabs[name] = event(`tabs.${name}`)
    }
  }
  patch(chrome)
  if (globalThis.browser && globalThis.browser !== chrome) patch(globalThis.browser)
}

const invoke = (method, args) => ipcRenderer.invoke('skiff:extension', method, args)
// Tabs and service workers keep context isolation on, so the shim goes into the main world, where chrome is; the popup and background pages have none.
const run = (bridge) => (typeof location === 'undefined' || process.contextIsolated
  ? contextBridge.executeInMainWorld({ func: install, args: [bridge] })
  : install(bridge))

if (typeof location === 'undefined') {
  run({ invoke, listen: (fn) => ipcRenderer.on('skiff:extension-event', (_e, name, ...args) => fn(name, args)) })
} else if (/^https?:$/.test(location.protocol)) {
  ipcRenderer.sendSync('skiff:frame-start', location.href)
} else if (location.protocol === 'chrome-extension:') {
  // An extension that listens for navigations is up and filtering; main holds the session's page loads until it says so.
  let announced = false
  const announce = () => {
    if (announced) return
    announced = true
    setTimeout(() => ipcRenderer.send('skiff:extension-ready'), 0)
  }
  run({ invoke, announce, listen: (fn) => {
    ipcRenderer.on('skiff:extension-event', (_e, name, ...args) => fn(name, args))
    ipcRenderer.on('skiff:extension-event-acked', (_e, name, token, ...args) => {
      fn(name, args)
      ipcRenderer.send('skiff:extension-ack', token)
    })
  } })
}
