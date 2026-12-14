'use strict'
// Electron's BrowserContext has no ClientHintsControllerDelegate, so Chromium sends no Sec-CH-UA* headers even though
// navigator.userAgentData is exposed. Implementing this as an internal extension coexists with uBlock Origin's webRequest.
const quote = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const withChromeBrand = (list) => {
  if (!Array.isArray(list) || !list.length || list.some((b) => b.brand === 'Google Chrome')) return list
  const chromium = list.find((b) => b.brand === 'Chromium')
  return chromium ? [...list, { brand: 'Google Chrome', version: chromium.version }] : list
}
const formatBrands = (list) => withChromeBrand(list).map((b) => `${quote(b.brand)};v=${quote(b.version)}`).join(', ')
const originOf = (url) => { try { return new URL(url).origin } catch { return '' } }

const data = navigator.userAgentData
const base = data && Array.isArray(data.brands) && data.brands.length ? [
  ['Sec-CH-UA', formatBrands(data.brands)],
  ['Sec-CH-UA-Mobile', data.mobile ? '?1' : '?0'],
  ['Sec-CH-UA-Platform', quote(data.platform || '')]
] : []

const high = {}
data?.getHighEntropyValues?.(['architecture', 'bitness', 'fullVersionList', 'model', 'platformVersion', 'uaFullVersion', 'wow64']).then((values) => {
  if (values.architecture !== undefined) high['sec-ch-ua-arch'] = ['Sec-CH-UA-Arch', quote(values.architecture)]
  if (values.bitness !== undefined) high['sec-ch-ua-bitness'] = ['Sec-CH-UA-Bitness', quote(values.bitness)]
  if (Array.isArray(values.fullVersionList)) high['sec-ch-ua-full-version-list'] = ['Sec-CH-UA-Full-Version-List', formatBrands(values.fullVersionList)]
  if (values.model !== undefined) high['sec-ch-ua-model'] = ['Sec-CH-UA-Model', quote(values.model)]
  if (values.platformVersion !== undefined) high['sec-ch-ua-platform-version'] = ['Sec-CH-UA-Platform-Version', quote(values.platformVersion)]
  if (values.uaFullVersion !== undefined) high['sec-ch-ua-full-version'] = ['Sec-CH-UA-Full-Version', quote(values.uaFullVersion)]
  if (typeof values.wow64 === 'boolean') high['sec-ch-ua-wow64'] = ['Sec-CH-UA-WoW64', values.wow64 ? '?1' : '?0']
}).catch(() => {})

// ponytail: bounded in-memory Accept-CH cache per origin; persist if sites expect hints on cold launch.
const accepted = new Map()
const urls = ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*']

chrome.webRequest.onHeadersReceived.addListener((details) => {
  const wanted = new Set()
  for (const header of details.responseHeaders || []) {
    const name = header.name.toLowerCase()
    if (name !== 'accept-ch' && name !== 'critical-ch') continue
    for (const token of String(header.value || '').split(',')) {
      const key = token.trim().toLowerCase()
      if (key.startsWith('sec-ch-ua-')) wanted.add(key)
    }
  }
  if (!wanted.size) return
  const origin = originOf(details.url)
  if (!origin) return
  accepted.delete(origin)
  accepted.set(origin, [...wanted])
  if (accepted.size > 500) accepted.delete(accepted.keys().next().value)
}, { urls }, ['responseHeaders'])

chrome.webRequest.onBeforeSendHeaders.addListener((details) => {
  if (!base.length) return
  const headers = details.requestHeaders || []
  const present = new Set(headers.map((h) => h.name.toLowerCase()))
  let changed = false
  const add = (name, value) => {
    if (present.has(name.toLowerCase())) return
    headers.push({ name, value })
    present.add(name.toLowerCase())
    changed = true
  }
  for (const [name, value] of base) add(name, value)
  const extra = accepted.get(originOf(details.url))
  if (extra) {
    for (const key of extra) {
      const pair = high[key]
      if (pair) add(pair[0], pair[1])
    }
  }
  if (changed) return { requestHeaders: headers }
}, { urls }, ['blocking', 'requestHeaders'])
