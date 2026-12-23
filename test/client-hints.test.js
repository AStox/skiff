'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'
const NAMED = UA.replace(' Chrome/', ' Skiff/1 Chrome/')

// The extension's background page with a stand-in browser: send() answers with the headers one request leaves with, received() is a response coming back.
async function extension() {
  const on = {}
  const event = (name) => ({ addListener: (listener, filter) => { on[name] = { listener, filter } } })
  const brands = [{ brand: 'Not:A-Brand', version: '8' }, { brand: 'Chromium', version: '156' }]
  const high = { architecture: 'arm', bitness: '64', fullVersionList: [{ brand: 'Chromium', version: '156.0.8078.100' }], model: '', platformVersion: '15.8.3', uaFullVersion: '156.0.8078.100', wow64: false }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'client-hints', 'bg.js'), 'utf8'), {
    URL, navigator: { userAgentData: { brands, mobile: false, platform: 'macOS', getHighEntropyValues: async () => high } },
    chrome: { webRequest: { onHeadersReceived: event('received'), onBeforeSendHeaders: event('send') } }
  })
  await new Promise(setImmediate)
  const send = (url, type, { initiator, headers = { 'User-Agent': UA } } = {}) => {
    const { requestHeaders } = on.send.listener({ url, type, initiator, requestHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })) })
    return Object.fromEntries(requestHeaders.map((h) => [h.name, h.value]))
  }
  return { send, received: (url, header) => on.received.listener({ url, responseHeaders: [{ name: 'Accept-CH', value: header }] }), filters: on }
}
const LOW = { 'Sec-CH-UA': '"Not:A-Brand";v="8", "Chromium";v="156"', 'Sec-CH-UA-Mobile': '?0', 'Sec-CH-UA-Platform': '"macOS"' }

test('navigations get the engine\'s own hints, a page\'s requests keep Blink\'s, a worker\'s get none', async () => {
  const { send } = await extension()
  for (const type of ['main_frame', 'sub_frame']) assert.deepEqual(send('https://example.org/', type), { 'User-Agent': UA, ...LOW })
  const blink = { 'User-Agent': UA, 'sec-ch-ua': 'as Blink wrote it' }
  assert.deepEqual(send('https://example.org/x', 'xmlhttprequest', { headers: blink }), blink)
  assert.deepEqual(send('https://example.org/worker.js', 'script'), { 'User-Agent': UA })
})

test('only Google\'s sign-in address sees Skiff\'s name, once, and a redirect away from it takes the name off', async () => {
  const { send } = await extension()
  const agent = (url, headers) => send(url, 'main_frame', headers && { headers })['User-Agent']
  assert.equal(agent('https://accounts.google.com/v3/signin/identifier'), NAMED)
  assert.equal(send('https://accounts.google.com/_/lookup', 'xmlhttprequest')['User-Agent'], NAMED)
  for (const url of ['https://www.google.com/', 'https://accounts.google.com.example.org/', 'https://example.org/?to=https://accounts.google.com/', 'https://idmsa.apple.com/', 'https://web.whatsapp.com/']) assert.equal(agent(url), UA)
  // Each hop of a redirect starts with the headers the hop before left with.
  const hop = send('https://accounts.google.com/o/oauth2/auth', 'main_frame')
  assert.equal(agent('https://accounts.google.com/signin/oauth/consent', hop), NAMED)
  assert.deepEqual(send('https://example.org/callback?code=1', 'main_frame', { headers: hop }), { 'User-Agent': UA, ...LOW })
})

test('a site that asked for more hints gets them on its own requests, not inside another site or after a redirect to one', async () => {
  const { send, received, filters } = await extension()
  assert.deepEqual([...filters.received.filter.types], ['main_frame'])
  received('https://shop.example/', 'Sec-CH-UA-Arch, Sec-CH-UA-Full-Version-List, Sec-CH-Prefers-Color-Scheme')
  const more = { 'Sec-CH-UA-Arch': '"arm"', 'Sec-CH-UA-Full-Version-List': '"Chromium";v="156.0.8078.100"' }
  const own = { 'User-Agent': UA, ...LOW, ...more }
  assert.deepEqual(send('https://shop.example/next', 'main_frame', { initiator: 'https://other.example' }), own)
  assert.deepEqual(send('https://shop.example/frame', 'sub_frame', { initiator: 'https://shop.example' }), own)
  assert.deepEqual(send('https://shop.example/x', 'xmlhttprequest', { initiator: 'https://shop.example', headers: { 'User-Agent': UA, ...LOW } }), own)
  assert.deepEqual(send('https://shop.example/widget', 'sub_frame', { initiator: 'https://other.example' }), { 'User-Agent': UA, ...LOW })
  assert.deepEqual(send('https://shop.example/worker.js', 'script', { initiator: 'https://shop.example' }), { 'User-Agent': UA })
  assert.deepEqual(send('https://other.example/', 'main_frame', { headers: own }), { 'User-Agent': UA, ...LOW })
})
