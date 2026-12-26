'use strict'

// What a tab shows while the link another app opened in it waits for its space. tabs.move with a space is the answer: the core drops this page and loads the link there.
const $ = (id) => document.getElementById(id)
const tabId = new URLSearchParams(location.search).get('id')
let drawn = ''
let hostname = ''
let rules = []
let picking = false

const choices = () => [...$('spaces').querySelectorAll('.choice')]
const decline = () => skiff.call('tabs.close', { id: tabId })

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}

function choice(space, i) {
  const key = i < 9 ? String(i + 1) : ''
  const pick = async () => {
    if (picking) return
    picking = true
    button.classList.add('picked')
    try {
      if ($('always').checked && hostname) {
        const existing = rules.find((r) => r.host === hostname)
        await skiff.call('links.setRule', { ...(existing && { id: existing.id }), host: hostname, spaceId: space.id })
      }
      await skiff.call('tabs.move', { id: tabId, spaceId: space.id })
    } catch (error) {
      picking = false
      button.classList.remove('picked')
      throw error
    }
  }
  const button = el('button', { className: 'choice', type: 'button', onclick: pick },
    el('span', { className: 'dot' }), el('span', { className: 'name', textContent: space.name }), el('kbd', { textContent: key, ariaHidden: 'true' }))
  if (key) button.ariaKeyShortcuts = key
  button.dataset.spaceId = space.id
  button.style.setProperty('--space', space.color)
  return el('li', {}, button)
}

function draw({ tabs, spaces, linkRules = [] }) {
  rules = linkRules
  const url = tabs.find((t) => t.id === tabId)?.url
  const open = spaces.filter((s) => !s.incognito)
  const key = JSON.stringify([url, open.map((s) => [s.id, s.name, s.color])])
  if (!url || key === drawn) return
  drawn = key
  const { host, hostname: nextHost, pathname, search, hash } = new URL(url)
  if (nextHost !== hostname) $('always').checked = false
  hostname = nextHost
  const rest = pathname + search + hash
  $('host').textContent = host
  $('rest').textContent = rest === '/' ? '' : rest
  $('link').title = url
  $('remember-host').textContent = hostname
  $('remember').title = `Remember space for ${hostname}`
  const focused = document.activeElement?.dataset.spaceId
  $('spaces').replaceChildren(...open.map(choice))
  choices().find((button) => button.dataset.spaceId === focused)?.focus()
  $('question').hidden = false
}

// Nothing is picked beforehand, so Enter opens nothing until an arrow or Tab has chosen a space.
document.addEventListener('keydown', (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const buttons = choices()
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
  if (step) {
    event.preventDefault()
    const at = buttons.indexOf(document.activeElement)
    buttons.at(at < 0 ? (step > 0 ? 0 : -1) : (at + step) % buttons.length)?.focus()
  } else if (event.repeat) return
  else if (event.key === 'Escape') decline()
  else if (event.key.toLowerCase() === 'r') $('always').checked = !$('always').checked
  else if (/^[1-9]$/.test(event.key)) buttons[event.key - 1]?.click()
})
$('decline').addEventListener('click', decline)

skiff.on('state', draw)
skiff.call('state.get').then(draw)
