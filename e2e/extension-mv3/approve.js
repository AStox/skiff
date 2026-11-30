const method = new URLSearchParams(location.search).get('method')
document.getElementById('method').textContent = method
document.getElementById('approve').addEventListener('click', async () => {
  const current = await chrome.windows.getCurrent()
  chrome.runtime.sendMessage({ what: 'decide', windowId: current.id, method })
})
