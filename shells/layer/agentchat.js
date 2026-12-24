'use strict'

// The agent's side of an agent tab's frame: a rail with who is driving, and, when its agent runs in bb and named its thread, the whole conversation with a composer that answers it there.
// Runs in frame.html after frame.js, whose id, call, IN and reportHit it uses.
;(() => {
  const $ = (name) => document.getElementById(name)
  const root = $('agent')
  const log = $('convo-log')
  const text = $('composer-text')
  const tabId = id

  let state = null
  let convo = null
  let watching = null
  let atts = []
  let pop = null
  let popSel = 0
  let sending = false
  let picking = false
  let recorder = null
  let note = ''
  let noteError = false
  let fileHits = []
  let fileQuery = null
  let showMore = false
  // Whether the rail and conversation are on the left of the page (settings.agentSide).
  let left = true
  const openGroups = new Set()

  const AVATAR = '#7a5af8'
  const STATE_TEXT = { working: 'working', idle: 'waiting', done: 'done' }
  const ACCESS = {
    default: ['Ask', 'Asks before edits and commands'],
    'accept-edits': ['Accept edits', 'Edits files; asks before commands'],
    auto: ['Auto', 'Runs safe actions, asks for risky ones'],
    full: ['Full access', 'Never asks'],
    plan: ['Plan only', 'Reads and plans, changes nothing'],
    bypassPermissions: ['Full access', 'Never asks']
  }
  const SUBJECT = { command: 'Approve command', file_change: 'Approve file changes', plan: 'Approve plan', tool_use: 'Approve tool', permission_grant: 'Grant permission' }
  const LATER = [['In 10 minutes', '10m'], ['In 30 minutes', '30m'], ['In 1 hour', '1h'], ['In 3 hours', '3h'], ['Tomorrow', '1d']]

  const tab = () => state?.tabs.find((t) => t.id === tabId)
  const say = (message, error = false) => { note = message || ''; noteError = error; drawHint() }
  const fail = (e) => say(e?.message || String(e), true)
  const choiceKey = () => `chat.${tab()?.agentThread}`
  const choice = () => readStore(choiceKey()) || {}
  const setChoice = (patch) => {
    const next = { ...choice(), ...patch }
    for (const [k, v] of Object.entries(next)) if (v === undefined || v === null) delete next[k]
    writeStore(choiceKey(), next)
    drawBar()
  }
  const seenKey = () => `chat.seen.${tabId}`
  const isOpen = (t = tab()) => Boolean(t?.agentThread) && t.agentPanel !== false

  /* ---------- the frame's shape ---------- */

  function render() {
    const t = tab()
    root.hidden = !t?.agent
    if (!t?.agent) {
      if (watching) unwatch()
      return reportHit()
    }
    const open = isOpen(t)
    const insets = agentInsets(t, innerWidth - IN.left - IN.right, state.settings.agentSide)
    left = state.settings.agentSide !== 'right'
    const side = left ? insets.left : insets.right
    root.classList.toggle('left', left)
    root.style.setProperty('--side', `${side}px`)
    $('agent-rail').hidden = open
    $('convo').hidden = !open
    $('convo').style.width = `${side}px`
    if (t.agentThread && !document.hidden && (watching?.thread !== t.agentThread || watching.open !== open)) watch(t.agentThread, open)
    else if (!t.agentThread && watching) unwatch()
    drawRail(t)
    if (open) drawPanel(t)
    reportHit()
  }

  async function watch(thread, open) {
    watching = { thread, open }
    try {
      const snap = await skiff.call('conversation.get', { id: tabId, open })
      if (watching?.thread === thread) receive(snap)
    } catch (e) {
      if (watching?.thread === thread) receive({ thread, error: e.message, items: [] })
    }
  }

  function unwatch() {
    watching = null
    convo = null
    call('conversation.get', { id: tabId })
  }

  // Each read starts several bb processes, so a frame out of sight stops them, keeps what it has, and reads again when it shows.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return render()
    if (!watching) return
    watching = null
    call('conversation.get', { id: tabId, watch: false })
  })

  function receive(snap) {
    if (!snap || snap.thread !== tab()?.agentThread) return
    convo = snap
    const t = tab()
    drawRail(t)
    if (isOpen(t)) {
      drawPanel(t)
      markSeen()
    }
  }

  /* ---------- the rail ---------- */

  const agentState = (t) => (t.agentControl === 'user' ? 'user' : convo?.running || t.agentState === 'working' ? 'working' : t.agentState)
  const stateText = (t) => (t.agentControl === 'user' ? 'paused, you have it' : convo?.running ? 'working' : STATE_TEXT[t.agentState] || t.agentState)
  const avatarColor = () => convo?.provider?.tint || AVATAR

  function avatar(t, small) {
    const el = h('span', { class: `chat-avatar${small ? ' small' : ''}`, 'data-state': agentState(t), 'aria-hidden': 'true' }, (t.agent[0] || '?').toUpperCase())
    el.style.setProperty('--avatar', avatarColor())
    return el
  }

  function unread() {
    const seen = readStore(seenKey()) || 0
    return (convo?.items || []).filter((i) => i.kind === 'agent' && !i.live && i.seq > seen).length
  }

  function markSeen() {
    const last = Math.max(0, ...(convo?.items || []).map((i) => i.seq || 0))
    if (last > (readStore(seenKey()) || 0)) writeStore(seenKey(), last)
  }

  let railKey = ''
  function drawRail(t) {
    if (!t?.agent || isOpen(t)) return
    const count = t.agentThread ? unread() : 0
    const key = JSON.stringify([t.agent, agentState(t), stateText(t), count, Boolean(t.agentThread), avatarColor(), left])
    if (key === railKey) return
    railKey = key
    const face = avatar(t)
    if (count) face.append(h('span', { class: 'chat-badge', 'aria-label': `${count} new` }, String(count)))
    const expand = t.agentThread && h('button', { class: 'rail-btn', id: 'rail-open', type: 'button', title: 'Show the conversation', 'aria-label': `Show ${t.agent}'s conversation`, onclick: () => setOpen(true) }, icon(left ? 'chevron-right' : 'chevron-left'))
    // Its words under the icon: an icon alone did not say what it does.
    const user = t.agentControl === 'user'
    const take = h('button', { class: `rail-take${user ? ' held' : ''}`, id: 'rail-take', type: 'button', title: user ? `Give the tab back: ${t.agent} carries on` : `Take over: ${t.agent} stops, and the page is yours`, 'aria-label': user ? `Give the tab back to ${t.agent}` : 'Take over this tab' }, icon(user ? 'undo' : 'hand'), h('span', { class: 'rail-take-text' }, user ? 'Give back' : 'Take over'))
    take.addEventListener('click', () => takeOver(t))
    const label = h('div', { id: 'rail-label', title: `${t.agent}, ${stateText(t)}` }, t.agent, h('span', {}, ` · ${stateText(t)}`))
    const faceBtn = t.agentThread ? h('button', { class: 'rail-face', type: 'button', title: 'Show the conversation', onclick: () => setOpen(true) }, face) : face
    $('agent-rail').replaceChildren(...[expand, faceBtn, label, take].filter(Boolean))
  }

  const setOpen = (open) => call('tabs.setAgentPanel', { id: tabId, open }).then(() => { if (open) requestAnimationFrame(() => text.focus()) })
  const takeOver = (t) => call(t.agentControl === 'user' ? 'agent.giveBack' : 'agent.takeOver', { id: tabId })

  /* ---------- the open conversation ---------- */

  function drawPanel(t) {
    drawHead(t)
    drawLog(t)
    drawBar()
    drawHint()
  }

  let headKey = ''
  function drawHead(t) {
    const c = convo || {}
    const sub = [c.provider?.name, c.status === 'active' || c.running ? 'working' : c.status, c.environment?.path?.replace(/^\/(?:Users|home)\/[^/]+/, '~')].filter(Boolean).join(' · ')
    const key = JSON.stringify([t.agent, c.title, sub, agentState(t), t.agentControl, avatarColor(), left])
    if (key === headKey) return
    headKey = key
    const user = t.agentControl === 'user'
    $('convo-head').replaceChildren(
      avatar(t, true),
      h('div', { class: 'convo-who' }, h('div', { class: 'convo-title', title: c.title || t.agent }, user ? `${t.agent} is paused` : c.title || t.agent), h('div', { class: 'convo-sub', title: sub }, user ? 'you have this tab' : sub || 'bb thread')),
      h('button', { class: `chat-pill${user ? ' solid' : ''}`, type: 'button', id: 'convo-take', title: user ? `Give the tab back: ${t.agent} carries on (anything typed below goes with it)` : `Take over: ${t.agent} stops, and the page is yours`, onclick: () => (user ? giveBack() : takeOver(t)) }, icon(user ? 'undo' : 'hand'), user ? 'Give back' : 'Take over'),
      h('button', { class: 'rail-btn', type: 'button', id: 'convo-close', title: 'Fold into the rail', 'aria-label': 'Fold the conversation', onclick: () => setOpen(false) }, icon(left ? 'chevron-left' : 'chevron-right'))
    )
  }

  // Giving the tab back with something typed sends it as the note, in the one message that also says the tab was given back.
  function giveBack() {
    if (text.value.trim() || atts.length) send({ giveBack: true })
    else call('agent.giveBack', { id: tabId })
  }

  const here = (item) => item.kind === 'tool' && (item.tabs?.includes(tabId) || (typeof item.detail === 'string' && item.detail.includes(tabId)))
  const time = (at) => (at ? new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '')

  // Rows of the log, each with a key and a signature, so a poll only rebuilds what changed.
  function rows(t) {
    const c = convo
    const out = []
    if (!c) return [{ key: 'loading', sig: '', make: () => h('div', { class: 'convo-note' }, 'Reading the conversation from bb…') }]
    if (c.error && !c.loaded) return [{ key: 'error', sig: c.error, make: () => h('div', { class: 'convo-note error' }, `Could not read the conversation: ${c.error}`) }]
    // A step still running is the status line at the end, not a row.
    const items = (c.items || []).filter((i) => !(i.kind === 'tool' && i.live))
    if (c.dropped) out.push({ key: 'dropped', sig: String(c.dropped), make: () => h('div', { class: 'convo-note' }, `${c.dropped} earlier steps are not shown`) })
    let divider = items.findIndex(here)
    if (divider < 0 && t.createdAt) divider = items.findIndex((i, n) => n > 0 && i.at >= t.createdAt)
    for (let i = 0; i < items.length; i++) {
      if (i === divider) out.push({ key: 'divider', sig: '', make: () => h('div', { class: 'convo-divider' }, `${t.agentHanded ? 'got this tab' : 'opened this tab'}${items[i].at ? ` · ${time(items[i].at)}` : ''}`) })
      const item = items[i]
      if (item.kind !== 'tool') {
        out.push(row(item))
        continue
      }
      // A run of tool steps shows its last two; the rest fold behind one line.
      let end = i
      while (end + 1 < items.length && items[end + 1].kind === 'tool' && end + 1 !== divider) end++
      const run = items.slice(i, end + 1)
      if (run.length > 3 && !openGroups.has(item.id)) {
        const hidden = run.length - 2
        out.push({ key: `more-${item.id}`, sig: String(hidden), make: () => h('button', { class: 'tool-more', type: 'button', onclick: () => { openGroups.add(item.id); drawLog(tab()) } }, `${hidden} more steps`) })
        for (const r of run.slice(-2)) out.push(row(r))
      } else for (const r of run) out.push(row(r))
      i = end
    }
    if (c.running || c.activity) {
      const label = c.activity ? `${c.activity.label}${c.activity.detail ? ` · ${c.activity.detail}` : ''}` : 'Working'
      out.push({ key: 'status', sig: label, make: () => h('div', { class: 'convo-status' }, h('span', { class: 'chat-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), h('span', { class: 'tool-row' }, label)) })
    }
    if (c.error && c.loaded) out.push({ key: 'error', sig: c.error, make: () => h('div', { class: 'convo-note error' }, c.error) })
    for (const x of c.interactions || []) out.push({ key: `int-${x.id}`, sig: JSON.stringify(x), make: () => card(x) })
    for (const q of c.queue || []) out.push({ key: `q-${q.id}`, sig: JSON.stringify(q), make: () => queuedRow(q) })
    if (!items.length && !c.running) out.push({ key: 'empty', sig: '', make: () => h('div', { class: 'convo-note' }, 'Nothing has been said in this thread yet.') })
    return out
  }

  function row(item) {
    const sig = JSON.stringify([item.text, item.label, item.detail, item.status, item.live, item.skiff])
    if (item.kind === 'user') {
      const from = item.from === 'agent' ? 'Another agent' : item.from === 'system' ? 'bb' : `You · ${item.skiff ? 'Skiff' : 'bb'}`
      return { key: item.id, sig, make: () => h('div', { class: `msg-user${item.skiff ? ' skiff' : ''}` }, h('span', { class: 'msg-from' }, `${from}${item.at ? ` · ${time(item.at)}` : ''}`), item.text, item.attachments?.length ? h('div', { class: 'msg-att' }, item.attachments.map((a) => h('span', {}, a.name))) : null) }
    }
    if (item.kind === 'agent') return { key: item.id, sig, make: () => h('div', { class: 'msg-agent' }, markdown(item.text)) }
    if (item.kind === 'error') return { key: item.id, sig, make: () => h('div', { class: 'msg-error' }, item.text) }
    const mine = here(item)
    const failed = item.status === 'failed' || item.status === 'declined'
    return { key: item.id, sig: sig + mine, make: () => h('div', { class: `tool-row${mine ? ' here' : ''}${failed ? ' failed' : ''}`, title: `${item.label}${item.detail ? `: ${item.detail}` : ''}` }, h('span', { class: 'k', 'aria-hidden': 'true' }, failed ? '!' : mine ? '●' : '$'), h('span', { class: 't' }, item.detail || item.label)) }
  }

  function drawLog(t) {
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 48
    const old = new Map([...log.children].map((el) => [el.dataset.key, el]))
    const next = rows(t).map((r) => {
      const keep = old.get(r.key)
      if (keep && keep.dataset.sig === r.sig) return keep
      const el = r.make()
      el.dataset.key = r.key
      el.dataset.sig = r.sig
      return el
    })
    if (next.length !== log.children.length || next.some((el, i) => log.children[i] !== el)) log.replaceChildren(...next)
    if (atBottom) log.scrollTop = log.scrollHeight
  }

  /* ---------- agent text: a small, safe Markdown ---------- */

  function inline(src) {
    const out = []
    const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g
    let last = 0
    for (let m; (m = re.exec(src));) {
      if (m.index > last) out.push(src.slice(last, m.index))
      if (m[1]) out.push(h('code', {}, m[1].slice(1, -1)))
      else if (m[2]) out.push(h('strong', {}, m[2].slice(2, -2)))
      else out.push(link(m[3] || m[5], m[4] || m[5]))
      last = re.lastIndex
    }
    if (last < src.length) out.push(src.slice(last))
    return out
  }
  const link = (label, url) => h('a', { href: url, title: url, onclick: (e) => { e.preventDefault(); call('tabs.create', { url }) } }, label)

  function markdown(src) {
    const frag = document.createDocumentFragment()
    const parts = String(src || '').split(/```[^\n]*\n?/)
    parts.forEach((part, i) => {
      if (i % 2) return frag.append(h('pre', {}, h('code', {}, part.replace(/\n$/, ''))))
      for (const block of part.split(/\n{2,}/)) {
        const lines = block.split('\n').filter((l) => l.trim())
        if (!lines.length) continue
        if (lines.every((l) => /^\s*[-*] /.test(l))) frag.append(h('ul', {}, lines.map((l) => h('li', {}, inline(l.replace(/^\s*[-*] /, ''))))))
        else if (lines.every((l) => /^\s*\d+[.)] /.test(l))) frag.append(h('ol', {}, lines.map((l) => h('li', {}, inline(l.replace(/^\s*\d+[.)] /, ''))))))
        else if (/^#{1,4} /.test(lines[0]) && lines.length === 1) frag.append(h('h4', {}, inline(lines[0].replace(/^#+ /, ''))))
        else frag.append(h('p', {}, lines.flatMap((l, n) => (n ? [h('br'), ...inline(l)] : inline(l)))))
      }
    })
    return frag
  }

  /* ---------- questions, approvals, queued messages ---------- */

  function card(x) {
    const act = (action, extra) => call('conversation.answer', { id: tabId, interaction: x.id, action, ...extra }).catch(fail)
    if (x.kind === 'approval') {
      const grant = x.subject === 'permission_grant'
      return h('div', { class: 'chat-card' },
        h('div', { class: 'q' }, SUBJECT[x.subject] || 'Approve'),
        x.reason && h('div', {}, x.reason),
        x.detail && h('pre', {}, x.detail),
        h('div', { class: 'chat-acts' },
          h('button', { class: 'chat-btn primary', type: 'button', onclick: () => act(grant ? 'grant' : 'approve') }, grant ? 'Grant' : 'Allow'),
          grant && x.decisions.includes('allow_for_session') && h('button', { class: 'chat-btn', type: 'button', onclick: () => act('session') }, 'For this session'),
          h('button', { class: 'chat-btn', type: 'button', onclick: () => act('deny') }, 'Deny')))
    }
    if (x.kind === 'user_question') {
      const picked = {}
      const texts = {}
      const body = x.questions.map((q) => {
        picked[q.id] = []
        const opts = (q.options || []).map((o) => {
          const b = h('button', { class: 'chat-opt', type: 'button', 'aria-pressed': 'false', onclick: () => {
            const list = picked[q.id]
            const at = list.indexOf(o.value)
            if (q.multi) at < 0 ? list.push(o.value) : list.splice(at, 1)
            else picked[q.id] = at < 0 ? [o.value] : []
            for (const el of b.parentNode.querySelectorAll('.chat-opt')) el.setAttribute('aria-pressed', String(picked[q.id].includes(el.dataset.value)))
          } }, h('span', { class: 'rd' }), h('span', {}, o.label, o.description && h('small', {}, o.description)))
          b.dataset.value = o.value
          return b
        })
        const free = q.free && h('input', { type: 'text', placeholder: q.options?.length ? 'Or write an answer' : 'Your answer', oninput: (e) => { texts[q.id] = e.target.value } })
        return h('div', {}, h('div', { class: 'prompt' }, q.prompt), h('div', {}, opts), free)
      })
      return h('div', { class: 'chat-card' }, h('div', { class: 'q' }, `${tab()?.agent || 'The agent'} asks`), body,
        h('div', { class: 'chat-acts' }, h('button', { class: 'chat-btn primary', type: 'button', onclick: () => act('answer', { answers: picked, texts }) }, 'Answer')))
    }
    return h('div', { class: 'chat-card' }, h('div', { class: 'q' }, 'Needs an answer'), h('div', {}, `${x.title}. Answer it in bb.`))
  }

  function queuedRow(q) {
    const when = q.sendAt ? `Scheduled · ${new Date(q.sendAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : 'Queued · sends when this turn ends'
    return h('div', { class: 'queued' },
      h('div', { class: 'body' }, h('span', { class: 'w' }, q.failure ? `Not sent: ${q.failure}` : when), q.text || `${q.attachments} attachments`),
      h('button', { type: 'button', title: 'Send it now', onclick: () => call('conversation.queue', { id: tabId, message: q.id, action: 'send' }) }, 'Send now'),
      h('button', { type: 'button', title: 'Delete it', 'aria-label': 'Delete the queued message', onclick: () => call('conversation.queue', { id: tabId, message: q.id, action: 'delete' }) }, '✕'))
  }

  /* ---------- the composer's choices: what the next message is sent with ---------- */

  const execution = () => convo?.execution || {}
  const current = (key) => choice()[key] ?? execution()[key]
  const modelOf = (mid) => (convo?.models || []).find((m) => m.id === mid || (mid && String(mid).endsWith(`/${m.id}`)))
  const modelName = () => {
    const mid = current('model')
    return modelOf(mid)?.name || (mid ? String(mid).split('/').pop() : 'Model')
  }
  const effortLabel = () => {
    const lv = current('reasoningLevel')
    return (convo?.provider?.reasoningLevels || []).find((r) => r.id === lv)?.label || lv || ''
  }
  const fast = () => { const tier = current('serviceTier'); return tier && tier !== 'default' }
  const access = () => current('permissionMode')
  const accessLabel = () => ACCESS[access()]?.[0] || access() || 'Access'

  let barKey = ''
  function drawBar() {
    const t = tab()
    if (!t || !isOpen(t)) return
    const running = Boolean(convo?.running)
    const key = JSON.stringify([modelName(), effortLabel(), fast(), accessLabel(), choice().plan, running, Boolean(recorder), sending, picking, Boolean(convo), t.agentControl])
    if (key === barKey) return
    barKey = key
    const has = (name) => pop === name
    $('composer-bar').replaceChildren(...[
      h('button', { class: 'tb fixed', type: 'button', id: 'tb-attach', title: 'Attach', 'aria-label': 'Attach', 'aria-expanded': String(has('attach')), onclick: () => toggle('attach') }, icon('plus')),
      h('button', { class: 'tb model', type: 'button', id: 'tb-model', title: 'Model, effort and speed', 'aria-expanded': String(has('model')), onclick: () => toggle('model') }, h('span', { class: 'lbl' }, [modelName(), effortLabel()].filter(Boolean).join(' · ')), fast() ? icon('bolt') : null, icon('chevron-down')),
      (convo?.provider?.permissionModes?.length || access()) && h('button', { class: 'tb access', type: 'button', id: 'tb-access', title: 'What the agent may do on its own', 'aria-expanded': String(has('access')), onclick: () => toggle('access') }, icon('shield'), h('span', { class: 'lbl' }, accessLabel())),
      choice().plan && h('button', { class: 'tb on', type: 'button', id: 'tb-plan', title: 'Plan first: the agent proposes a plan for you to approve. Click to turn off', onclick: () => setChoice({ plan: undefined }) }, icon('map'), h('span', { class: 'lbl' }, 'Plan')),
      h('span', { class: 'sp' }),
      h('button', { class: `tb fixed${recorder ? ' rec' : ''}`, type: 'button', id: 'tb-mic', title: recorder ? 'Stop and write it out' : 'Dictate', 'aria-label': recorder ? 'Stop dictating' : 'Dictate', onclick: dictate }, icon('mic')),
      running && h('button', { class: 'go stop', type: 'button', id: 'composer-stop', title: 'Stop the agent', 'aria-label': 'Stop the agent', onclick: () => call('conversation.stop', { id: tabId }).catch(fail) }, h('i')),
      h('button', { class: 'go main split', type: 'button', id: 'composer-send', title: running ? 'Send now, into the running turn' : 'Send', 'aria-label': 'Send', disabled: sending || picking, onclick: () => send() }, icon('send')),
      h('button', { class: 'go more', type: 'button', id: 'composer-later', title: 'Queue or send later', 'aria-label': 'Queue or send later', 'aria-expanded': String(has('later')), onclick: () => toggle('later') }, icon('chevron-down'))
    ].filter(Boolean))
    $('composer-text').placeholder = t.agentControl === 'user' ? `Tell ${t.agent} what you did, then give it back` : `Message ${t.agent}…`
  }

  function drawHint() {
    const el = $('composer-hint')
    if (picking) {
      el.className = 'composer-hint picking-note'
      return el.replaceChildren('Click an element on the page', h('button', { class: 'chat-btn', type: 'button', onclick: () => call('conversation.cancelPick', { id: tabId }) }, 'Cancel'))
    }
    el.className = `composer-hint${noteError ? ' error' : ''}`
    if (note) return el.replaceChildren(note)
    const running = convo?.running
    el.replaceChildren(...[[running ? '↵' : '↵', running ? 'steer now' : 'send'], [navigator.platform.includes('Mac') ? '⌥↵' : 'Alt+↵', 'queue'], ['/', 'commands'], ['@', 'files']].map(([k, v]) => h('span', {}, h('b', {}, k), ` ${v}`)))
  }

  /* ---------- menus ---------- */

  function toggle(name) {
    pop = pop === name ? null : name
    popSel = 0
    drawPop()
  }

  function close() {
    if (!pop) return
    pop = null
    drawPop()
  }

  const item = (label, sub, { icon: ic, on, onclick, id: itemId, right } = {}) => h('button', { class: 'pop-item', type: 'button', role: 'menuitem', ...(itemId && { id: itemId }), onclick }, ic && icon(ic), h('span', { class: 'l' }, h('b', {}, label), sub && h('span', {}, sub)), on ? h('span', { class: 'ck' }, '✓') : right || null)
  const head = (label) => h('div', { class: 'pop-head' }, label)
  const sep = () => h('div', { class: 'pop-sep' })
  const toggleSwitch = (on) => h('span', { class: `pop-toggle${on ? ' on' : ''}`, 'aria-hidden': 'true' })

  function drawPop() {
    barKey = ''
    drawBar()
    const el = $('chat-pop')
    const t = tab()
    if (!pop || !t) {
      el.hidden = true
      el.replaceChildren()
      return reportHit()
    }
    el.hidden = false
    const p = convo?.provider || {}
    let children = []
    if (pop === 'attach') {
      children = [
        head('From this tab'),
        item('Screenshot', 'The page as it is now', { icon: 'screen', id: 'att-shot', onclick: () => attach('screenshot') }),
        item('Pick an element', 'Its HTML, text and a picture', { icon: 'target', id: 'att-pick', onclick: () => attach('element') }),
        item('Page text', 'Title, address, selection and text', { icon: 'text', id: 'att-page', onclick: () => attach('page') }),
        sep(),
        item('Files…', null, { icon: 'clip', id: 'att-files', onclick: () => { close(); $('chat-files').click() } }),
        item('Photos and images…', null, { icon: 'image', id: 'att-images', onclick: () => { close(); $('chat-images').click() } }),
        h('div', { class: 'pop-note' }, 'You can also paste, or drop files on the frame.')
      ]
    } else if (pop === 'model') {
      const all = convo?.models || []
      const mid = current('model')
      const list = showMore ? all : all.slice(0, 5)
      const sel = modelOf(mid)
      const levels = (p.reasoningLevels || []).filter((r) => !sel?.efforts?.length || sel.efforts.includes(r.id))
      const tiers = (p.serviceTiers || []).filter((x) => x.id !== 'default' && (!sel?.tiers || sel.tiers.includes(x.id)))
      children = [
        head('Model'),
        ...list.map((m) => item(m.name, null, { on: sel?.id === m.id, onclick: () => setChoice({ model: m.id }) })),
        all.length > 5 && !showMore && item('More models…', null, { onclick: () => { showMore = true; drawPop() } }),
        !all.length && h('div', { class: 'pop-note' }, convo ? 'bb lists no models for this agent.' : 'Reading the agent\'s models…'),
        levels.length && sep(),
        levels.length && head('Effort'),
        levels.length && h('div', { class: 'pop-seg', role: 'group', 'aria-label': 'Effort' }, levels.map((r) => h('button', { type: 'button', title: r.description || r.label, 'aria-pressed': String(current('reasoningLevel') === r.id), onclick: () => setChoice({ reasoningLevel: r.id }) }, r.label))),
        tiers.length && sep(),
        ...tiers.map((x) => item(x.label, x.description, { icon: 'bolt', right: toggleSwitch(current('serviceTier') === x.id), onclick: () => setChoice({ serviceTier: current('serviceTier') === x.id ? 'default' : x.id }) })),
        Object.keys(choice()).some((k) => k !== 'plan' && k !== 'permissionMode') && sep(),
        Object.keys(choice()).some((k) => k !== 'plan' && k !== 'permissionMode') && item('Use the thread\'s own settings', `${String(execution().model || '').split('/').pop()} · ${execution().reasoningLevel || ''}`, { onclick: () => setChoice({ model: undefined, reasoningLevel: undefined, serviceTier: undefined }) })
      ]
    } else if (pop === 'access') {
      const modes = p.permissionModes?.length ? p.permissionModes : [access()].filter(Boolean)
      children = [
        head(`What ${t.agent} may do on its own`),
        ...modes.map((m) => item(ACCESS[m]?.[0] || m, ACCESS[m]?.[1], { icon: m === 'full' ? 'bolt' : 'shield', on: access() === m, onclick: () => setChoice({ permissionMode: m }) })),
        p.plan && sep(),
        p.plan && item('Plan first', p.planCopy || `${t.agent} proposes a plan for you to approve`, { icon: 'map', right: toggleSwitch(choice().plan), onclick: () => setChoice({ plan: choice().plan ? undefined : true }) }),
        sep(),
        head('In this browser'),
        item(t.agentControl === 'user' ? 'You have this tab' : `${t.agent} may use this tab`, t.agentControl === 'user' ? 'Give it back when you are done' : 'Take it over at any time', { icon: 'hand', onclick: () => { close(); takeOver(t) } })
      ]
    } else if (pop === 'later') {
      const running = convo?.running
      children = [
        item(running ? 'Steer now' : 'Send now', running ? 'Into the turn that is running' : null, { icon: 'send', onclick: () => { close(); send() } }),
        item('Queue', 'Sends when the agent is free', { icon: 'clock', id: 'later-queue', onclick: () => { close(); send({ mode: 'queue' }) } }),
        sep(),
        head('Send later'),
        ...LATER.map(([label, at]) => item(label, null, { icon: 'clock', onclick: () => { close(); send({ mode: 'queue', sendAt: at }) } })),
        h('form', { class: 'pop-input', onsubmit: (e) => { e.preventDefault(); const v = e.target.elements.at.value.trim(); if (v) { close(); send({ mode: 'queue', sendAt: v }) } } }, h('input', { name: 'at', placeholder: 'Or: 45m, 2h, 2026-12-02T09:00', 'aria-label': 'When to send it' }), h('button', { class: 'chat-btn', type: 'submit' }, 'Schedule'))
      ]
    } else if (pop === 'slash') {
      children = slashItems().map((c, i) => {
        const el = item(`/${c.name}`, c.description, { icon: 'slash', onclick: () => pickSlash(c) })
        if (i === popSel) el.classList.add('sel')
        return el
      })
      if (!children.length) children = [h('div', { class: 'pop-note' }, convo?.commands ? 'No command matches.' : 'Reading the agent\'s commands…')]
      else children.unshift(head('Commands and skills'))
    } else if (pop === 'files') {
      children = fileHits.map((f, i) => {
        const el = item(f.name, f.path, { icon: 'file', onclick: () => pickFile(f) })
        if (i === popSel) el.classList.add('sel')
        return el
      })
      children = children.length ? [head(`Files in ${convo?.environment?.path?.split('/').pop() || 'the thread\'s folder'}`), ...children] : [h('div', { class: 'pop-note' }, fileQuery === null ? 'Looking…' : 'No file matches.')]
    }
    el.replaceChildren(...children.filter(Boolean))
    reportHit()
  }

  // Popover keyboard: up and down move, Enter or Tab picks.
  function popKey(e) {
    if (pop !== 'slash' && pop !== 'files') return false
    const n = pop === 'slash' ? slashItems().length : fileHits.length
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!n) return false
      popSel = (popSel + (e.key === 'ArrowDown' ? 1 : n - 1)) % n
      drawPop()
      return true
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && n && !e.shiftKey) {
      if (pop === 'slash') pickSlash(slashItems()[popSel])
      else pickFile(fileHits[popSel])
      return true
    }
    return false
  }

  /* ---------- / commands and @ files ---------- */

  function slashItems() {
    const m = /^\/(\S*)$/.exec(text.value.slice(0, text.selectionStart))
    if (!m) return []
    const q = m[1].toLowerCase()
    const list = [...(convo?.provider?.plan ? [{ name: 'plan', description: 'Propose a plan to approve before acting' }] : []), ...(convo?.commands || []).filter((c) => c.name !== 'plan')]
    return list.filter((c) => c.name.toLowerCase().includes(q)).sort((a, b) => a.name.toLowerCase().startsWith(q) === b.name.toLowerCase().startsWith(q) ? 0 : a.name.toLowerCase().startsWith(q) ? -1 : 1).slice(0, 30)
  }

  function pickSlash(c) {
    if (!c) return
    const rest = text.value.slice(text.selectionStart)
    if (c.name === 'plan' && convo?.provider?.plan) {
      text.value = rest.trimStart()
      setChoice({ plan: true })
    } else text.value = `/${c.name} ${rest.trimStart()}`
    text.setSelectionRange(text.value.length - rest.trimStart().length, text.value.length - rest.trimStart().length)
    close()
    grow()
    text.focus()
  }

  let fileTimer = 0
  function mentionAt() {
    const m = /(^|\s)@([^\s@]*)$/.exec(text.value.slice(0, text.selectionStart))
    return m ? { start: text.selectionStart - m[2].length - 1, query: m[2] } : null
  }

  function lookForFiles(query) {
    clearTimeout(fileTimer)
    fileTimer = setTimeout(async () => {
      try {
        const hits = await skiff.call('conversation.files', { id: tabId, query })
        if (mentionAt()?.query !== query) return
        fileHits = hits
        fileQuery = query
        popSel = 0
        if (pop === 'files') drawPop()
      } catch (e) {
        fileHits = []
        fileQuery = query
        if (pop === 'files') drawPop()
      }
    }, 140)
  }

  function pickFile(f) {
    const m = mentionAt()
    if (!f || !m) return
    const before = text.value.slice(0, m.start)
    const after = text.value.slice(text.selectionStart)
    text.value = `${before}@${f.path} ${after}`
    const at = before.length + f.path.length + 2
    text.setSelectionRange(at, at)
    close()
    grow()
    text.focus()
  }

  function suggest() {
    if (slashItems().length || /^\/\S*$/.test(text.value.slice(0, text.selectionStart))) {
      if (pop !== 'slash') { pop = 'slash'; popSel = 0 }
      return drawPop()
    }
    const m = mentionAt()
    if (m && convo?.environment) {
      if (pop !== 'files') { pop = 'files'; popSel = 0; fileHits = []; fileQuery = null }
      lookForFiles(m.query)
      return drawPop()
    }
    if (pop === 'slash' || pop === 'files') close()
  }

  /* ---------- attachments ---------- */

  function drawTiles() {
    $('tiles').replaceChildren(...atts.map((a) => h('div', { class: 'tile-att', title: a.name },
      a.thumb ? h('img', { src: a.thumb, alt: '' }) : icon(a.kind === 'image' ? 'image' : 'file'),
      h('span', { class: 'cap' }, a.name),
      h('button', { class: 'x', type: 'button', 'aria-label': `Remove ${a.name}`, onclick: () => { atts = atts.filter((x) => x !== a); call('conversation.forget', { attachments: [a.id] }); drawTiles() } }, '✕'))))
    reportHit()
  }

  async function attach(kind) {
    close()
    if (kind === 'element') { picking = true; drawHint(); drawBar() }
    try {
      const out = await skiff.call('conversation.attach', { id: tabId, kind })
      atts.push(...out.attachments)
      drawTiles()
      say('')
    } catch (e) {
      fail(e)
    } finally {
      if (kind === 'element') { picking = false; drawHint(); drawBar() }
      text.focus()
    }
  }

  const base64 = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })

  async function attachFiles(files) {
    for (const file of files) {
      if (file.size > 25 * 1024 * 1024) { say(`${file.name} is larger than 25 MB`, true); continue }
      try {
        const out = await skiff.call('conversation.attach', { id: tabId, kind: 'file', name: file.name || 'pasted', type: file.type || 'application/octet-stream', data: await base64(file) })
        atts.push(...out.attachments)
        drawTiles()
      } catch (e) { fail(e) }
    }
  }

  /* ---------- sending ---------- */

  async function send(opts = {}) {
    const t = tab()
    const body = text.value
    if (sending || (!body.trim() && !atts.length) || !t) return
    const c = choice()
    const params = { id: tabId, text: body, attachments: atts.map((a) => a.id), mode: opts.mode || 'auto', ...(opts.sendAt && { sendAt: opts.sendAt }), ...(opts.giveBack && { giveBack: true }) }
    for (const key of ['model', 'reasoningLevel', 'serviceTier', 'permissionMode']) if (c[key] !== undefined) params[key] = c[key]
    if (c.plan) params.plan = true
    sending = true
    drawBar()
    try {
      await skiff.call('conversation.send', params)
      text.value = ''
      atts = []
      drawTiles()
      grow()
      if (c.plan) setChoice({ plan: undefined })
      say(opts.sendAt ? `Scheduled for ${opts.sendAt.match(/^\d+[mhd]$/) ? `in ${opts.sendAt}` : opts.sendAt}` : opts.mode === 'queue' ? 'Queued' : '')
      if (opts.sendAt || opts.mode === 'queue') setTimeout(() => say(''), 3000)
    } catch (e) {
      fail(e)
    } finally {
      sending = false
      drawBar()
    }
  }

  /* ---------- dictation: recorded here, written out by the voice service set in bb ---------- */

  async function dictate() {
    if (recorder) return recorder.stop()
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const type = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : ''
      const r = new MediaRecorder(stream, type ? { mimeType: type } : undefined)
      const chunks = []
      r.ondataavailable = (e) => chunks.push(e.data)
      r.onstop = async () => {
        stream.getTracks().forEach((tr) => tr.stop())
        recorder = null
        drawBar()
        say('Writing it out…')
        try {
          const blob = new Blob(chunks, { type: r.mimeType || 'audio/webm' })
          const out = await skiff.call('conversation.transcribe', { id: tabId, type: blob.type, data: await base64(blob) })
          const spoken = out.text.trim()
          if (spoken) text.value = `${text.value}${text.value && !/\s$/.test(text.value) ? ' ' : ''}${spoken}`
          grow()
          say('')
          text.focus()
        } catch (e) { fail(e) }
      }
      r.start()
      recorder = r
      say('Listening… click the microphone again to stop')
      drawBar()
    } catch (e) {
      fail(e?.name === 'NotAllowedError' ? 'Skiff may not use the microphone. Allow it in System Settings, Privacy & Security.' : e)
    }
  }

  /* ---------- the text box ---------- */

  function grow() {
    text.style.height = 'auto'
    text.style.height = `${Math.min(180, text.scrollHeight)}px`
  }

  text.addEventListener('input', () => { grow(); suggest(); if (note && !noteError) say('') })
  text.addEventListener('click', suggest)
  text.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (popKey(e)) return e.preventDefault()
    if (e.key === 'Escape' && pop) { e.preventDefault(); return close() }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      send(e.altKey ? { mode: 'queue' } : {})
    }
  })
  text.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])]
    if (!files.length) return
    e.preventDefault()
    attachFiles(files)
  })
  for (const input of [$('chat-files'), $('chat-images')]) input.addEventListener('change', () => { attachFiles([...input.files]); input.value = '' })

  // Files dropped anywhere on the frame go to the open conversation.
  const dragging = (e) => {
    if (!isOpen() || ![...(e.dataTransfer?.types || [])].includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    $('composer').classList.add('dropping')
  }
  root.addEventListener('dragenter', dragging)
  root.addEventListener('dragover', dragging)
  root.addEventListener('dragleave', (e) => { if (!root.contains(e.relatedTarget)) $('composer').classList.remove('dropping') })
  root.addEventListener('drop', (e) => {
    $('composer').classList.remove('dropping')
    if (!isOpen() || !e.dataTransfer?.files?.length) return
    e.preventDefault()
    attachFiles([...e.dataTransfer.files])
  })
  // A press outside an open menu closes it.
  document.addEventListener('pointerdown', (e) => { if (pop && !e.target.closest('#chat-pop, .composer-bar')) close() })

  new ResizeObserver(() => reportHit()).observe(root)
  addEventListener('resize', render)
  skiff.on('state', (next) => { state = next; render() })
  skiff.on('conversation', receive)
  skiff.call('state.get').then((first) => { state ||= first; render() }).catch(() => {})
})()
