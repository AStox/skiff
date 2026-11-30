window.skiffMv3 = {
  at: document.readyState,
  request: (method) => new Promise((resolve) => {
    const id = Math.random()
    addEventListener('message', function answer(event) {
      if (event.data?.skiffReply !== id) return
      removeEventListener('message', answer)
      resolve(event.data.reply)
    })
    postMessage({ skiffAsk: id, method }, '*')
  })
}
