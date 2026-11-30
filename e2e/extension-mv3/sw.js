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

// Rabby off Linux: an approval is rejected when focus goes to any window but its own, including -1, which a window's focus leaving Skiff reports.
chrome.windows.onFocusChanged.addListener((focusedId) => {
  for (const [windowId, waiting] of pending) {
    if (focusedId === windowId) continue
    pending.delete(windowId)
    waiting({ error: 'rejected' })
    chrome.windows.remove(windowId).catch(() => {})
  }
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
