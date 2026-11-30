chrome.runtime.sendMessage({ what: 'report' }, (reply) => {
  document.getElementById('events').textContent = JSON.stringify(reply.events)
})
