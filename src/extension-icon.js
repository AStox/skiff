'use strict'
const fs = require('node:fs')
const path = require('node:path')

const TYPES = { png: 'image/png', svg: 'image/svg+xml', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
const MAX_BYTES = 512 * 1024
const cache = new Map()

// A string is the file; a {size: file} map gives the smallest size of at least 32, else the largest.
function pick(icons) {
  if (typeof icons === 'string') return icons
  const sizes = Object.entries(icons || {}).map(([size, file]) => [Number(size), file]).filter(([size, file]) => size > 0 && typeof file === 'string').sort((a, b) => a[0] - b[0])
  return (sizes.find(([size]) => size >= 32) || sizes.at(-1))?.[1] || ''
}

// The file's mtime and size are part of the key, so a folder replaced in place shows its new icon.
function read(root, file) {
  const type = TYPES[path.extname(file).slice(1).toLowerCase()]
  if (!type) return ''
  try {
    const real = fs.realpathSync(path.resolve(root, `.${path.sep}${file}`))
    const base = fs.realpathSync(root)
    const nReal = process.platform === 'win32' ? real.toLowerCase() : real
    const nBase = process.platform === 'win32' ? base.toLowerCase() : base
    if (!nReal.startsWith(nBase + path.sep)) return ''
    const stat = fs.statSync(real)
    if (!stat.isFile() || stat.size > MAX_BYTES) return ''
    const stamp = `${stat.mtimeMs}:${stat.size}`
    const hit = cache.get(real)
    if (hit?.stamp === stamp) return hit.url
    const url = `data:${type};base64,${fs.readFileSync(real).toString('base64')}`
    cache.set(real, { stamp, url })
    return url
  } catch { return '' }
}

// The toolbar icon as a data: URL: the action's, else the manifest's own; '' when there is none.
function iconOf(root, manifest) {
  const action = manifest.browser_action || manifest.action || {}
  for (const icons of [action.default_icon, manifest.icons]) {
    const file = pick(icons)
    const url = file && read(root, file)
    if (url) return url
  }
  return ''
}

module.exports = { iconOf, pick }
