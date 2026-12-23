'use strict'
// Request headers Chromium sends and Electron leaves out. An internal extension adds them, because a session.webRequest listener would silence uBlock Origin's.
// Blink puts Sec-CH-UA* on a page's own requests. Electron has no ClientHintsControllerDelegate to put them on navigations and to remember Accept-CH, so that half is done here,
// with the engine's own values: a brand Skiff is not (Google Chrome) would contradict the page's frames, its workers and the TLS handshake.
const quote = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const formatBrands = (list) => list.map((b) => `${quote(b.brand)};v=${quote(b.version)}`).join(', ')
const originOf = (url) => { try { return new URL(url).origin } catch { return '' } }
const find = (headers, name) => headers.find((h) => h.name.toLowerCase() === name)

const data = navigator.userAgentData
const low = {
  'sec-ch-ua': { name: 'Sec-CH-UA', value: formatBrands(data.brands) },
  'sec-ch-ua-mobile': { name: 'Sec-CH-UA-Mobile', value: data.mobile ? '?1' : '?0' },
  'sec-ch-ua-platform': { name: 'Sec-CH-UA-Platform', value: quote(data.platform) }
}
const high = {}
data.getHighEntropyValues(['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'uaFullVersion', 'wow64']).then((values) => {
  Object.assign(high, {
    'sec-ch-ua-arch': { name: 'Sec-CH-UA-Arch', value: quote(values.architecture) },
    'sec-ch-ua-bitness': { name: 'Sec-CH-UA-Bitness', value: quote(values.bitness) },
    'sec-ch-ua-full-version-list': { name: 'Sec-CH-UA-Full-Version-List', value: formatBrands(values.fullVersionList) },
    'sec-ch-ua-model': { name: 'Sec-CH-UA-Model', value: quote(values.model) },
    'sec-ch-ua-platform-version': { name: 'Sec-CH-UA-Platform-Version', value: quote(values.platformVersion) },
    'sec-ch-ua-full-version': { name: 'Sec-CH-UA-Full-Version', value: quote(values.uaFullVersion) },
    'sec-ch-ua-wow64': { name: 'Sec-CH-UA-WoW64', value: values.wow64 ? '?1' : '?0' }
  })
})

// Google's sign-in refuses a browser it cannot verify as Chrome ("This browser or app may not be secure") unless the browser names itself. It reads this header, not the page.
const GOOGLE_SIGN_IN = 'https://accounts.google.com'
const PRODUCT = ' Skiff/1'

// ponytail: bounded in-memory Accept-CH cache per origin; persist if sites expect hints on cold launch.
const accepted = new Map()
const urls = ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*']

// Only a top-level page can ask for more hints, as in Chrome.
chrome.webRequest.onHeadersReceived.addListener((details) => {
  const wanted = new Set()
  for (const header of details.responseHeaders || []) {
    const name = header.name.toLowerCase()
    if (name !== 'accept-ch' && name !== 'critical-ch') continue
    for (const token of String(header.value || '').split(',')) wanted.add(token.trim().toLowerCase())
  }
  if (!wanted.size) return
  const origin = originOf(details.url)
  accepted.delete(origin)
  accepted.set(origin, [...wanted])
  if (accepted.size > 500) accepted.delete(accepted.keys().next().value)
}, { urls, types: ['main_frame'] }, ['responseHeaders'])

// After a redirect the headers still hold what was added for the address before, so each address gets exactly its own.
chrome.webRequest.onBeforeSendHeaders.addListener((details) => {
  const origin = originOf(details.url)
  const headers = details.requestHeaders.filter((h) => !Object.hasOwn(high, h.name.toLowerCase()))
  if (details.type === 'main_frame' || details.type === 'sub_frame') {
    for (const [key, header] of Object.entries(low)) if (!find(headers, key)) headers.push(header)
  }
  // A request Blink sent without hints comes from a worker, which gets none in Chrome either.
  if (find(headers, 'sec-ch-ua') && (details.type === 'main_frame' || details.initiator === origin)) {
    for (const key of accepted.get(origin) || []) if (Object.hasOwn(high, key)) headers.push(high[key])
  }
  const agent = find(headers, 'user-agent')
  if (agent) agent.value = agent.value.replace(PRODUCT, '').replace(/(?= Chrome\/)/, origin === GOOGLE_SIGN_IN ? PRODUCT : '')
  return { requestHeaders: headers }
}, { urls }, ['blocking', 'requestHeaders'])
