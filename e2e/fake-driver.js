'use strict'
// An ACP agent standing in for the fast driver's model: it answers each prompt with one JSON object, as a small model would, for the form in e2e/agent-form.html.
// FAKE_DRIVER_LOG: a file each request is appended to as a JSON line (args, set_config_option, prompts). FAKE_DRIVER_DELAY: ms before answering a turn after the first.
const fs = require('node:fs')
const { connect } = require('../src/acp')

const logFile = process.env.FAKE_DRIVER_LOG
const note = (entry) => { if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`) }
note({ argv: process.argv.slice(2) })
const options = (s) => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.model, options: [{ value: 'fake/opus', name: 'Fake Opus' }, { value: 'fake/haiku-5-5', name: 'Fake Haiku 5.5' }] },
  { id: 'thinking', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: s.effort, options: [{ value: 'high', name: 'High' }, { value: 'off', name: 'Off' }] },
  { id: 'account', name: 'Account', type: 'select', currentValue: s.account, options: [{ value: 'work@example.com', name: 'work@example.com' }, { value: 'home@example.com', name: 'home@example.com' }] }
]
const sessions = new Map()
let count = 0
const rpc = connect({
  input: process.stdin,
  output: process.stdout,
  onNotification: (method, params) => { if (method === 'session/cancel') sessions.get(params.sessionId)?.cancel?.() },
  onRequest: async (method, params, id) => {
    note({ method, params: method === 'session/prompt' ? { sessionId: params.sessionId, text: params.prompt.map((p) => p.text).join('') } : params })
    if (method === 'initialize') return rpc.respond(id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] })
    if (method === 'session/new') {
      const s = { model: 'fake/opus', effort: 'high', account: 'work@example.com', turns: 0 }
      const sessionId = `drv-${++count}`
      sessions.set(sessionId, s)
      return rpc.respond(id, { sessionId, configOptions: options(s) })
    }
    if (method === 'session/set_config_option') {
      const s = sessions.get(params.sessionId)
      s[{ model: 'model', thinking: 'effort', account: 'account' }[params.configId]] = params.value
      return rpc.respond(id, { configOptions: options(s) })
    }
    if (method === 'session/prompt') {
      const s = sessions.get(params.sessionId)
      const text = params.prompt.map((p) => p.text).join('')
      const delay = s.turns++ ? Number(process.env.FAKE_DRIVER_DELAY || 0) : 0
      const cancelled = await new Promise((resolve) => { const t = setTimeout(() => resolve(false), delay); s.cancel = () => { clearTimeout(t); resolve(true) } })
      if (cancelled) return rpc.respond(id, { stopReason: 'cancelled' })
      let reply
      // Only the page counts: the rules give status "Saved" as an example.
      const page = text.slice(text.lastIndexOf('The page now:'))
      const query = /(e\d+) textbox "Query"/.exec(page)?.[1]
      const save = /(e\d+) button "Save"/.exec(page)?.[1]
      if (page.includes('status "Saved"')) reply = { done: 'Saved the query; the page says Saved.' }
      else if (query && save) reply = { actions: [{ do: 'type', ref: query, text: 'select 1', clear: true }, { do: 'click', ref: save }] }
      else reply = { fail: `No form or no Saved in: ${page.slice(-300)}` }
      // Small models sometimes wrap the object in a code fence.
      rpc.notify('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '```json\n' } } })
      rpc.notify('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${JSON.stringify(reply)}\n\`\`\`` } } })
      return rpc.respond(id, { stopReason: 'end_turn' })
    }
    rpc.respond(id, Object.assign(new Error(`Method not found: ${method}`), { code: -32601 }))
  },
  onClose: () => process.exit(0)
})
