'use strict'
// Runs in every browser-page frame with no exposed browser API. HTTP(S) frames
// report draft/media safety and have WebAuthn requests wrapped so the host can
// show a Cancel popup; their main frame also owns link peek and the existing
// swipe gesture below.
const { contextBridge, ipcRenderer, webFrame } = require('electron')

// Errors the page itself raises, for the main-process log; capped so a looping page stays cheap.
{
  let sent = 0, windowStart = 0
  const send = (kind, payload) => {
    const now = Date.now()
    if (now - windowStart > 1000) { windowStart = now; sent = 0 }
    if (++sent > 10) return
    try { ipcRenderer.send('skiff:renderer-error', { kind, url: location.href.slice(0, 2048), ...payload }) } catch {}
  }
  addEventListener('error', (e) => { try { send('error', { message: e.message, source: e.filename, line: e.lineno, column: e.colno, stack: e.error?.stack }) } catch {} })
  addEventListener('unhandledrejection', (e) => { try { send('unhandledrejection', { message: String(e.reason?.message ?? e.reason), stack: e.reason?.stack }) } catch {} })
}

// Page CSS must not create native window drag regions through sibling views.
// User-origin rules override author !important, including closed shadow roots.
webFrame.insertCSS(`
  *, *::before, *::after {
    app-region: no-drag !important;
    window-drag: none !important;
  }
`, { cssOrigin: 'user' })

if (/^https?:$/.test(location.protocol)) {
  const documentId = `${performance.timeOrigin}:${Math.random().toString(36).slice(2)}`
  let generation = null
  let dirty = false
  let queued = false
  const playing = new Set()
  const report = () => {
    queued = false
    ipcRenderer.send('skiff:page-state', {
      document: documentId, generation, timeOrigin: performance.timeOrigin,
      url: location.href.slice(0, 8192), dirty, media: playing.size > 0
    })
  }
  const scheduleReport = () => {
    if (queued) return
    queued = true
    queueMicrotask(report)
  }
  ipcRenderer.on('skiff:page-state-generation', (_event, value) => {
    if (!Number.isSafeInteger(value) || value < 1 || value === generation) return
    generation = value
    scheduleReport()
  })
  const edited = (event) => {
    if (!event.isTrusted || dirty) return
    if (!event.composedPath().some((node) => node instanceof Element && (node.matches('input, textarea, select, [role="textbox"], [role="combobox"]') || node.isContentEditable))) return
    // A submit or autosave is not evidence that a draft reached its server.
    // Keep protection until a new document; never send field contents.
    dirty = true
    scheduleReport()
  }
  for (const type of ['beforeinput', 'input', 'change', 'paste', 'cut', 'drop']) addEventListener(type, edited, true)
  // Custom editors may consume modifier shortcuts without native beforeinput.
  // Conservatively protect those too, including nonmutating shortcuts in editors.
  addEventListener('keydown', (event) => {
    if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.key.length === 1 || ['Backspace', 'Delete', 'Enter'].includes(event.key)) edited(event)
  }, true)
  for (const type of ['play', 'playing', 'pause', 'ended', 'emptied']) addEventListener(type, (event) => {
    const media = event.target
    if (!(media instanceof HTMLMediaElement)) return
    if (!media.paused && !media.ended) playing.add(media)
    else playing.delete(media)
    scheduleReport()
  }, true)
  const ready = () => {
    for (const media of document.querySelectorAll('audio, video')) if (!media.paused && !media.ended) playing.add(media)
    scheduleReport()
  }
  addEventListener('DOMContentLoaded', ready, { once: true })
  addEventListener('pageshow', ready)
  if (document.readyState !== 'loading') ready()
}

if (window === window.top && /^https?:$/.test(location.protocol)) {
  addEventListener('click', (event) => {
    if (!event.isTrusted || event.button !== 0 || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const link = event.composedPath().find((node) => node instanceof Element && node.matches('a[href]'))
    if (!link || typeof link.href !== 'string' || link.href.length > 8192 || !URL.canParse(link.href) || !/^https?:$/.test(new URL(link.href).protocol)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    ipcRenderer.send('skiff:link-peek', { url: link.href })
  }, true)
  // A two finger swipe at the scroll edge goes back or forward, as in Chrome on the Mac. A gesture is a wheel stream that a 120 ms pause
  // ends; it counts only if it starts sideways where nothing under the pointer can scroll that way, with history that way and the
  // page not taking the wheel. 140px of travel navigates once, momentum included; reversing first cancels. Page wheel events stay untouched.
  const SWIPE_GAP = 120
  const SWIPE_COMMIT = 140
  const SWIPE_SHOW = 8
  // A momentum tail flows on into the page a swipe opened, so that page ignores its first gesture this soon after the swipe.
  const SWIPE_TAIL = 1200
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  let history = null
  let swipe = null
  let gestures = 0
  let swipeTimer = 0

  const learn = (next) => { history = next && { ...history, ...next } }
  const askHistory = () => ipcRenderer.invoke('skiff:swipe-page').then(learn, () => {})
  askHistory()
  ipcRenderer.on('skiff:swipe-page', (_e, next) => learn(next))

  const sideways = (x, y) => Math.abs(x) > Math.abs(y) * 1.3
  const span = (left, range, direction) => (direction === 'rtl' ? { left, min: -range, max: 0 } : { left, min: 0, max: range })
  // Every horizontal scroller under the pointer, the viewport included, as it stood when the gesture began.
  const scrollers = (e) => {
    const root = document.documentElement
    const viewport = document.scrollingElement || root
    const rootX = getComputedStyle(root).overflowX
    const list = []
    for (const el of e.composedPath()) {
      if (!(el instanceof Element) || el === root || el === viewport || (el === document.body && rootX === 'visible')) continue
      const style = getComputedStyle(el)
      if (/auto|scroll|overlay/.test(style.overflowX) && el.scrollWidth > el.clientWidth) list.push(span(el.scrollLeft, el.scrollWidth - el.clientWidth, style.direction))
    }
    const viewX = rootX === 'visible' && document.body ? getComputedStyle(document.body).overflowX : rootX
    if (!/hidden|clip/.test(viewX) && viewport.scrollWidth > viewport.clientWidth) list.push(span(viewport.scrollLeft, viewport.scrollWidth - viewport.clientWidth, getComputedStyle(root).direction))
    if (visualViewport && visualViewport.scale > 1.01) list.push(span(visualViewport.offsetLeft, root.clientWidth - visualViewport.width, 'ltr'))
    return list
  }
  const canScroll = (list, dir) => list.some((s) => (dir < 0 ? s.left > s.min + 1 : s.left < s.max - 1))

  const ARROW = { back: 'M14.5 6.5 9 12l5.5 5.5M9.5 12H19', forward: 'M9.5 6.5 15 12l-5.5 5.5M14.5 12H5' }
  const bubble = (way) => {
    const dark = matchMedia('(prefers-color-scheme: dark)').matches
    const host = document.createElement('skiff-swipe')
    host.style.cssText = 'all: initial !important; position: fixed !important; inset: 0 !important; overflow: hidden !important; z-index: 2147483647 !important; pointer-events: none !important'
    const root = host.attachShadow({ mode: 'closed' })
    const disc = document.createElement('div')
    const fill = document.createElement('div')
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    disc.style.cssText = `position: absolute; top: calc(50% - 22px); ${way === 'back' ? 'left' : 'right'}: 0; width: 44px; height: 44px; border-radius: 50%; overflow: hidden; box-sizing: border-box; background: ${dark ? '#3c4043' : '#fff'}; box-shadow: 0 1px 3px rgba(0,0,0,.3), 0 4px 10px rgba(0,0,0,.15)`
    fill.style.cssText = 'position: absolute; inset: 0; border-radius: 50%; background: #1a73e8; opacity: .3'
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.style.cssText = `position: absolute; inset: 10px; width: 24px; height: 24px; fill: none; stroke: ${dark ? '#e8eaed' : '#5f6368'}; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round`
    path.setAttribute('d', ARROW[way])
    svg.append(path)
    disc.append(fill, svg)
    root.append(disc)
    document.documentElement.append(host)
    const side = way === 'back' ? 1 : -1
    const place = (p) => {
      disc.style.transform = `translateX(${side * (-48 + 64 * p)}px)`
      fill.style.transform = `scale(${p})`
    }
    const fade = (ms, also) => {
      if (still.matches) return host.remove()
      disc.style.transition = `transform ${ms}ms ease-out, opacity ${ms}ms ease-out`
      also()
      disc.style.opacity = '0'
      setTimeout(() => host.remove(), ms + 20)
    }
    place(0)
    return {
      progress: place,
      commit() {
        place(1)
        Object.assign(fill.style, { opacity: '1', transition: still.matches ? '' : 'opacity 120ms' })
        svg.style.stroke = '#fff'
        // The bubble stays up until the page goes, or briefly when the navigation stays inside the page.
        setTimeout(() => fade(200, () => {}), 400)
      },
      cancel: () => fade(160, () => { disc.style.transform = `translateX(${side * -48}px) scale(.6)` }),
      remove: () => host.remove()
    }
  }

  const cancelSwipe = () => {
    swipe.bubble?.cancel()
    swipe.phase = 'cancelled'
  }
  const begin = (e) => {
    clearTimeout(swipeTimer)
    if (swipe?.phase === 'tracking') cancelSwipe()
    swipe = { phase: 'pending', last: e.timeStamp, x: 0, y: 0, events: [], scrollers: scrollers(e), first: gestures++ === 0, dir: 0, travel: 0, bubble: null }
  }
  const qualifies = () => {
    const { events, x, y } = swipe
    if (!history || (swipe.first && Date.now() - (history.swipedAt || 0) < SWIPE_TAIL)) return false
    if (!sideways(x, y) || events.some((ev) => ev.ctrlKey || ev.shiftKey || ev.altKey || ev.metaKey || ev.deltaMode !== 0)) return false
    // This event has not reached the page's own listeners yet; the next event checks it.
    if (events.slice(0, -1).some((ev) => ev.defaultPrevented)) return false
    swipe.dir = Math.sign(x)
    return history[swipe.dir < 0 ? 'back' : 'forward'] && !canScroll(swipe.scrollers, swipe.dir)
  }
  const track = (e) => {
    const prev = swipe.events.at(-1)
    swipe.events = [e]
    if (prev !== e && prev.defaultPrevented) return cancelSwipe()
    if (e.ctrlKey) return cancelSwipe()
    swipe.travel += e.deltaX * swipe.dir
    if (swipe.travel <= 0) return cancelSwipe()
    const way = swipe.dir < 0 ? 'back' : 'forward'
    if (!swipe.bubble && swipe.travel > SWIPE_SHOW) swipe.bubble = bubble(way)
    swipe.bubble?.progress(Math.min(1, swipe.travel / SWIPE_COMMIT))
    if (swipe.travel < SWIPE_COMMIT) return
    swipe.phase = 'done'
    swipe.bubble?.commit()
    ipcRenderer.send('skiff:swipe-nav', way)
  }
  addEventListener('wheel', (e) => {
    if (!e.isTrusted) return
    // Momentum never reverses, so a reversal after a finished or refused gesture is a new touch.
    const reversal = swipe && (swipe.phase === 'done' || swipe.phase === 'off') && swipe.dir && Math.abs(e.deltaX) >= 4 && sideways(e.deltaX, e.deltaY) && Math.sign(e.deltaX) !== swipe.dir
    if (!swipe || e.timeStamp - swipe.last >= SWIPE_GAP || reversal) begin(e)
    swipe.last = e.timeStamp
    clearTimeout(swipeTimer)
    // Fingers that lift short of the threshold with no momentum; only the next event's timestamp starts a new gesture.
    swipeTimer = setTimeout(() => swipe?.phase === 'tracking' && cancelSwipe(), SWIPE_GAP + 30)
    if (swipe.phase === 'tracking') return track(e)
    if (swipe.phase !== 'pending') return
    swipe.events.push(e)
    swipe.x += e.deltaX
    swipe.y += e.deltaY
    if (Math.abs(swipe.x) < 4 && Math.abs(swipe.y) < 4) return
    if (!qualifies()) {
      swipe.phase = 'off'
      return
    }
    swipe.phase = 'tracking'
    swipe.travel = Math.abs(swipe.x) - e.deltaX * swipe.dir
    track(e)
  }, { capture: true, passive: true })
  addEventListener('pageshow', (e) => {
    if (!e.persisted) return
    // Back from the back/forward cache: a fresh start, momentum tail included.
    swipe?.bubble?.remove()
    swipe = null
    gestures = 0
    askHistory()
  })
  addEventListener('pagehide', () => swipe?.bubble?.remove())
}

// Electron's permission check handler returns only granted or denied, so unprompted permissions report denied
// instead of prompt/default. Surface the host's prompt state when Chromium reports denied without an explicit block.
if (/^https?:$/.test(location.protocol)) {
  contextBridge.executeInMainWorld({
    func: (queryState) => {
      const names = new WeakMap()
      if (typeof Notification !== 'undefined') {
        const desc = Object.getOwnPropertyDescriptor(Notification, 'permission')
        if (desc?.get && desc.configurable) {
          Object.defineProperty(Notification, 'permission', {
            ...desc,
            get: new Proxy(desc.get, {
              apply(target, self, args) {
                const value = Reflect.apply(target, self, args)
                return value === 'denied' && queryState('notifications') === 'prompt' ? 'default' : value
              }
            })
          })
        }
      }
      if (typeof Permissions !== 'undefined' && typeof PermissionStatus !== 'undefined') {
        const stateDesc = Object.getOwnPropertyDescriptor(PermissionStatus.prototype, 'state')
        const origQuery = Permissions.prototype.query
        if (stateDesc?.get && stateDesc.configurable && typeof origQuery === 'function') {
          Object.defineProperty(PermissionStatus.prototype, 'state', {
            ...stateDesc,
            get: new Proxy(stateDesc.get, {
              apply(target, self, args) {
                const value = Reflect.apply(target, self, args)
                if (value === 'denied') {
                  const name = names.get(self)
                  if (name && queryState(name) === 'prompt') return 'prompt'
                }
                return value
              }
            })
          })
          Permissions.prototype.query = new Proxy(origQuery, {
            apply(target, self, args) {
              const name = args[0] && typeof args[0] === 'object' ? args[0].name : null
              const promise = Reflect.apply(target, self, args)
              if (typeof name !== 'string' || !promise?.then) return promise
              return promise.then((status) => {
                if (status && typeof status === 'object') names.set(status, name)
                return status
              })
            }
          })
        }
      }
    },
    args: [(name) => (typeof name === 'string' ? ipcRenderer.sendSync('skiff:permission-state', name) : 'denied')]
  })
}

// Unbranded Chromium (2 brands: Chromium + GREASE, no Google Chrome) and an empty window.chrome object are
// standard headless/Electron fingerprints that sign-in and anti-bot flows reject. Mirror client-hints/bg.js here so
// JS navigator.userAgentData agrees with Sec-CH-UA headers, and supply Chrome's standard window.chrome surface.
if (/^https?:$/.test(location.protocol)) {
  contextBridge.executeInMainWorld({
    func: () => {
      const withChromeBrand = (list) => {
        if (!Array.isArray(list) || !list.length || list.some((b) => b.brand === 'Google Chrome')) return list
        const chromium = list.find((b) => b.brand === 'Chromium')
        return chromium ? [...list, { brand: 'Google Chrome', version: chromium.version }] : list
      }
      if (typeof NavigatorUAData !== 'undefined') {
        const brandsDesc = Object.getOwnPropertyDescriptor(NavigatorUAData.prototype, 'brands')
        if (brandsDesc?.get && brandsDesc.configurable) {
          Object.defineProperty(NavigatorUAData.prototype, 'brands', {
            ...brandsDesc,
            get: new Proxy(brandsDesc.get, {
              apply(target, self, args) { return withChromeBrand(Reflect.apply(target, self, args)) }
            })
          })
        }
        if (typeof NavigatorUAData.prototype.toJSON === 'function') {
          NavigatorUAData.prototype.toJSON = new Proxy(NavigatorUAData.prototype.toJSON, {
            apply(target, self, args) {
              const out = Reflect.apply(target, self, args)
              return out && typeof out === 'object' ? { ...out, brands: withChromeBrand(out.brands) } : out
            }
          })
        }
        if (typeof NavigatorUAData.prototype.getHighEntropyValues === 'function') {
          NavigatorUAData.prototype.getHighEntropyValues = new Proxy(NavigatorUAData.prototype.getHighEntropyValues, {
            apply(target, self, args) {
              return Reflect.apply(target, self, args).then((values) => {
                if (!values || typeof values !== 'object') return values
                const next = { ...values }
                if (Array.isArray(next.brands)) next.brands = withChromeBrand(next.brands)
                if (Array.isArray(next.fullVersionList)) next.fullVersionList = withChromeBrand(next.fullVersionList)
                return next
              })
            }
          })
        }
      }
      if (typeof window.chrome === 'object' && window.chrome) {
        if (!('app' in window.chrome)) {
          window.chrome.app = {
            isInstalled: false,
            InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
            RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
            getDetails: () => null,
            getIsInstalled: () => false,
            runningState: () => 'cannot_run'
          }
        }
        if (!('csi' in window.chrome)) {
          window.chrome.csi = () => {
            const nav = performance.getEntriesByType?.('navigation')?.[0]
            const startE = Math.round(performance.timeOrigin || Date.now())
            const onloadT = nav?.loadEventEnd ? Math.round(startE + nav.loadEventEnd) : startE
            return { startE, onloadT, pageT: +(performance.now()).toFixed(3), tran: 15 }
          }
        }
        if (!('loadTimes' in window.chrome)) {
          window.chrome.loadTimes = () => {
            const nav = performance.getEntriesByType?.('navigation')?.[0]
            const origin = (performance.timeOrigin || Date.now()) / 1000
            return {
              requestTime: origin,
              startLoadTime: origin,
              commitLoadTime: origin + (nav?.responseStart || 0) / 1000,
              finishDocumentLoadTime: origin + (nav?.domContentLoadedEventEnd || 0) / 1000,
              finishLoadTime: origin + (nav?.loadEventEnd || 0) / 1000,
              firstPaintTime: origin + (nav?.domInteractive || 0) / 1000,
              firstPaintAfterLoadTime: 0,
              navigationType: 'Other',
              wasFetchedViaSpdy: nav?.nextHopProtocol === 'h2' || nav?.nextHopProtocol === 'h3',
              wasNpnNegotiated: Boolean(nav?.nextHopProtocol),
              npnNegotiatedProtocol: nav?.nextHopProtocol || 'unknown',
              wasAlternateProtocolAvailable: false,
              connectionInfo: nav?.nextHopProtocol || 'unknown'
            }
          }
        }
      }
    }
  })
}

// Electron does not implement window.prompt() and does not focus the owning tab when a web Notification is clicked.
if (/^https?:$/.test(location.protocol)) {
  contextBridge.executeInMainWorld({
    func: (askPrompt, onNotifyClick) => {
      if (typeof window.prompt === 'function') {
        window.prompt = new Proxy(window.prompt, {
          apply(_target, _self, args) {
            const message = args[0] === undefined ? '' : String(args[0])
            const defaultValue = args[1] === undefined ? '' : String(args[1])
            return askPrompt(message, defaultValue)
          }
        })
      }
      if (typeof window.Notification === 'function') {
        window.Notification = new Proxy(window.Notification, {
          construct(target, args, newTarget) {
            const notice = Reflect.construct(target, args, newTarget)
            try { notice.addEventListener('click', () => onNotifyClick()) } catch {}
            return notice
          }
        })
      }
    },
    args: [
      (message, defaultValue) => ipcRenderer.sendSync('skiff:js-prompt', { message, defaultValue }),
      () => ipcRenderer.send('skiff:notification-click')
    ]
  })
}

// Electron shows no authenticator window, so a WebAuthn request would wait silently for its timeout. The page world's
// get/create are wrapped (a Proxy, so name and length stay) to ask the host for a popup (src/passkey.js) whose Cancel
// aborts the request. Skiff only supports USB/cross-platform security keys (no Touch ID, iCloud Keychain, or phone QR),
// so platform/hybrid/conditional capabilities report false and platform/hybrid-only requests reject immediately instead
// of popping up a security-key dialog. Conditional/silent and publicKey-less calls go straight through. Keep this last: a throw here ends the file.
if (/^https?:$/.test(location.protocol)) {
  const cancels = new Map()
  const stop = (id) => { if (cancels.delete(id)) ipcRenderer.send('passkey:end', id) }
  ipcRenderer.on('passkey:abort', (_event, id) => cancels.get(id)?.())
  addEventListener('pagehide', () => { for (const id of cancels.keys()) stop(id) })
  contextBridge.executeInMainWorld({
    func: (begin, end) => {
      if (typeof PublicKeyCredential === 'function') {
        const unsupportedCaps = {
          conditionalCreate: false,
          conditionalGet: false,
          hybridTransport: false,
          passkeyPlatformAuthenticator: false,
          userVerifyingPlatformAuthenticator: false
        }
        if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
          PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = new Proxy(
            PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable,
            { apply: () => Promise.resolve(false) }
          )
        }
        if (typeof PublicKeyCredential.isConditionalMediationAvailable === 'function') {
          PublicKeyCredential.isConditionalMediationAvailable = new Proxy(
            PublicKeyCredential.isConditionalMediationAvailable,
            { apply: () => Promise.resolve(false) }
          )
        }
        if (typeof PublicKeyCredential.getClientCapabilities === 'function') {
          PublicKeyCredential.getClientCapabilities = new Proxy(
            PublicKeyCredential.getClientCapabilities,
            {
              apply(target, self, args) {
                return Reflect.apply(target, self, args).then((caps) => ({ ...caps, ...unsupportedCaps }))
              }
            }
          )
        }
      }
      if (typeof CredentialsContainer === 'undefined') return
      const message = 'The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.'
      const platformOnlyTransports = new Set(['internal', 'hybrid'])
      const isUnsupportedBySkiff = (kind, publicKey) => {
        if (kind === 'create') return publicKey.authenticatorSelection?.authenticatorAttachment === 'platform'
        const list = publicKey.allowCredentials
        if (!Array.isArray(list) || list.length === 0) return false
        return list.every((cred) => Array.isArray(cred?.transports) && cred.transports.length > 0 && cred.transports.every((t) => platformOnlyTransports.has(t)))
      }
      let seq = 0
      for (const kind of ['get', 'create']) {
        const scan = (options) => {
          try {
            const publicKey = options?.publicKey
            const signal = options?.signal
            if (!publicKey || options.mediation === 'conditional' || options.mediation === 'silent' || (signal !== undefined && (!(signal instanceof AbortSignal) || signal.aborted))) return
            if (isUnsupportedBySkiff(kind, publicKey)) return { unsupported: true }
            const rp = kind === 'get' ? publicKey.rpId : publicKey.rp?.id
            return { rpId: typeof rp === 'string' ? rp : '', signal }
          } catch {}
        }
        CredentialsContainer.prototype[kind] = new Proxy(CredentialsContainer.prototype[kind], {
          apply(target, self, args) {
            const plan = scan(args[0])
            if (!plan) return Reflect.apply(target, self, args)
            if (plan.unsupported) return Promise.reject(new DOMException(message, 'NotAllowedError'))
            const id = ++seq
            const abort = new AbortController()
            const merged = Object.create(args[0], { signal: { value: AbortSignal.any(plan.signal ? [abort.signal, plan.signal] : [abort.signal]) } })
            let refused
            begin(id, kind, plan.rpId, () => { refused = new DOMException(message, 'NotAllowedError'); abort.abort(refused) })
            let promise
            try { promise = Reflect.apply(target, self, [merged]) } catch (error) { end(id); throw error }
            return promise.then((value) => { end(id); return value }, (error) => { end(id); throw refused || error })
          }
        })
      }
    },
    args: [(id, kind, rpId, cancel) => { cancels.set(id, cancel); ipcRenderer.send('passkey:begin', { id, kind, rpId }) }, stop]
  })
}
