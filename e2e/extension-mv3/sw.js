'use strict'
const pending = new Map()
const events = []

chrome.scripting.registerContentScripts([{ id: 'provider', matches: ['http://*/*'], js: ['provider.js'], runAt: 'document_start', world: 'MAIN' }]).catch(() => {})

chrome.tabs.onUpdated.addListener((tabId, change) => { if (change.url) events.push({ what: 'updated', url: change.url }) })

chrome.windows.onRemoved.addListener((windowId) => {
  const waiting = pending.get(windowId)
  if (!waiting) return
  pending.delete(windowId)
  waiting({ error: 'rejected' })
})

async function ask(method) {
  const main = await chrome.windows.getLastFocused({ windowTypes: ['normal'] })
  const approval = await chrome.windows.create({ type: 'popup', url: `approve.html?method=${method}`, width: 360, height: 420, left: main.left + main.width - 360, top: main.top, focused: true })
  return new Promise((resolve) => pending.set(approval.id, resolve))
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.what === 'ask') {
    ask(message.method).then(reply)
    return true
  }
  if (message.what === 'decide') {
    const waiting = pending.get(message.windowId)
    pending.delete(message.windowId)
    waiting?.({ result: `approved:${message.method}` })
    chrome.windows.remove(message.windowId).then(() => reply({ ok: true }), () => reply({ ok: false }))
    return true
  }
  if (message.what === 'report') {
    reply({ events })
    return false
  }
  return false
})
