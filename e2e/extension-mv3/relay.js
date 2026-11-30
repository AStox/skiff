addEventListener('message', (event) => {
  if (event.source !== window || !event.data?.skiffAsk) return
  chrome.runtime.sendMessage({ what: 'ask', method: event.data.method }, (reply) => postMessage({ skiffReply: event.data.skiffAsk, reply }, '*'))
})
