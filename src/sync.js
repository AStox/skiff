'use strict'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const http = require('node:http')
const https = require('node:https')
const { refreshFolderLabels, background, hiddenDesk } = require('./state')
const log = require('./log').scope('sync')

const VERSION = 1
const MAX_BYTES = 16 * 1024 * 1024
const MAX_RECORDS = 50000
const ID = /^(?!(?:__proto__|constructor|prototype)$)[a-zA-Z0-9._-]{1,160}$/
const DEVICE = /^[a-f0-9]{32}$/
const PREFS = {
  autoArchiveHour: [-1, 23],
  historyRetentionDays: [0, 3650],
  memorySaverMinutes: [1, 10080],
  memorySaver: 'boolean',
  downloadAskWhere: 'boolean',
  tabLayout: ['free', 'full', 'nest', 'dolls'],
  hideEars: 'boolean',
  buoyOrientation: ['horizontal', 'vertical'],
  buoyPerSpace: 'boolean',
  agentAutoArchive: 'boolean',
  agentSide: ['left', 'right'],
  searchUrl: 'searchUrl'
}
const fail = (message, extra = {}) => Object.assign(new Error(message), { code: 'sync_error', ...extra })
// Never log an unknown error's message: a JSON parse error can quote the payload.
const why = (e) => e?.code === 'sync_error' ? { err: e.message } : { err: e?.name, code: e?.code, at: String(e?.stack).split('\n').slice(1, 5).join('\n') }
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const clone = (v) => JSON.parse(JSON.stringify(v))
const keyId = (key) => crypto.createHash('sha256').update(key).digest('hex')
const emptyJournal = () => ({ version: VERSION, counter: 0, serverSeq: 0, records: {}, baseline: {}, partitions: {}, pushed: {}, conflicts: [] })
const recordKey = (kind, id) => `${kind}/${id}`

function stable(value) {
  if (Array.isArray(value)) return `[${value.map((x) => (x === undefined ? 'null' : stable(x))).join(',')}]`
  if (plain(value)) {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function renameWithRetry(from, to) {
  const waits = process.platform === 'win32' ? [0, 10, 30, 60] : [0]
  for (let i = 0; i < waits.length; i++) {
    if (waits[i]) {
      const end = Date.now() + waits[i]
      while (Date.now() < end) {}
    }
    try { fs.renameSync(from, to); return } catch (error) {
      if (i === waits.length - 1 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
    }
  }
}

function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`
  let fd
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.writeFileSync(fd, JSON.stringify(value))
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    renameWithRetry(tmp, file)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    fs.rmSync(tmp, { force: true })
  }
}

function readJSON(file) {
  if (fs.statSync(file).size > MAX_BYTES) throw fail('Sync file exceeds the size limit')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function seal(value, key, purpose, device) {
  const header = { version: VERSION, algorithm: 'AES-256-GCM', purpose, device, keyId: keyId(key) }
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(JSON.stringify(header)))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return { ...header, nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') }
}

function unseal(envelope, key, purpose, device) {
  try {
    if (!plain(envelope) || envelope.version !== VERSION || envelope.algorithm !== 'AES-256-GCM' || envelope.purpose !== purpose || envelope.keyId !== keyId(key) || !DEVICE.test(envelope.device) || (device && envelope.device !== device)) throw Error()
    const { version, algorithm, device: writer, keyId: fingerprint } = envelope
    const header = { version, algorithm, purpose, device: writer, keyId: fingerprint }
    const nonce = Buffer.from(envelope.nonce, 'base64')
    const tag = Buffer.from(envelope.tag, 'base64')
    if (nonce.length !== 12 || tag.length !== 16 || typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length > MAX_BYTES) throw Error()
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAAD(Buffer.from(JSON.stringify(header)))
    decipher.setAuthTag(tag)
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8'))
  } catch { throw fail('Sync authentication failed; pairing key or encrypted data is invalid') }
}

const recordKeyHash = (key, rKey) => crypto.createHmac('sha256', key).update(rKey).digest('hex')

function sealRecord(rKey, record, key, device) {
  const kHash = recordKeyHash(key, rKey)
  const header = {
    version: VERSION,
    algorithm: 'AES-256-GCM',
    purpose: 'record',
    device,
    keyId: keyId(key),
    keyHash: kHash,
    clock: record.clock,
    deleted: record.deleted
  }
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(JSON.stringify(header)))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ key: rKey, value: record.value }), 'utf8'), cipher.final()])
  return { ...header, nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') }
}

function unsealRecord(op, key) {
  try {
    const envelope = op?.envelope
    if (
      !plain(envelope) ||
      envelope.version !== VERSION ||
      envelope.algorithm !== 'AES-256-GCM' ||
      envelope.purpose !== 'record' ||
      envelope.keyId !== keyId(key) ||
      !DEVICE.test(envelope.device) ||
      !Number.isSafeInteger(envelope.clock) ||
      envelope.clock < 1 ||
      typeof envelope.deleted !== 'boolean' ||
      envelope.keyHash !== op.keyHash ||
      envelope.device !== op.device ||
      envelope.clock !== op.clock ||
      envelope.deleted !== op.deleted
    ) throw Error()
    const header = {
      version: envelope.version,
      algorithm: envelope.algorithm,
      purpose: envelope.purpose,
      device: envelope.device,
      keyId: envelope.keyId,
      keyHash: envelope.keyHash,
      clock: envelope.clock,
      deleted: envelope.deleted
    }
    const nonce = Buffer.from(envelope.nonce, 'base64')
    const tag = Buffer.from(envelope.tag, 'base64')
    if (nonce.length !== 12 || tag.length !== 16 || typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length > MAX_BYTES) throw Error()
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAAD(Buffer.from(JSON.stringify(header)))
    decipher.setAuthTag(tag)
    const decrypted = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8'))
    if (!plain(decrypted) || typeof decrypted.key !== 'string') throw Error()
    if (recordKeyHash(key, decrypted.key) !== op.keyHash) throw Error()
    return validateRecords({ version: VERSION, records: { [decrypted.key]: { clock: op.clock, device: op.device, deleted: op.deleted, value: decrypted.value } } })
  } catch (e) {
    if (e?.code === 'sync_error' && e.message !== 'Sync authentication failed; pairing key or encrypted data is invalid') throw e
    throw fail('Sync authentication failed; pairing key or encrypted data is invalid')
  }
}

function deriveKeys(password, salt) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 1000) {
    throw fail('Password must be 8 to 1000 characters')
  }
  const dk = crypto.scryptSync(password, Buffer.from(salt, 'base64url'), 64, { N: 16384, r: 8, p: 1 })
  try {
    const authKey = crypto.createHash('sha256').update(dk.subarray(0, 32)).digest('base64url')
    const encKey = Buffer.from(dk.subarray(32, 64))
    return { authKey, encKey }
  } finally {
    dk.fill(0)
  }
}

function portableURL(value) {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    // Local services and authentication callback URLs are not portable browser data.
    if (/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]|\[f[cd]|\[fe80)/i.test(url.hostname) || !url.hostname.includes('.')) return null
    const sensitive = (params) => [...params.keys()].some((key) => /^(access_token|refresh_token|id_token|token|password|secret|api_?key|code|credential|authorization)$/i.test(key))
    const fragment = url.hash.slice(1)
    if (sensitive(url.searchParams) || sensitive(new URLSearchParams(fragment)) || (fragment.includes('?') && sensitive(new URLSearchParams(fragment.slice(fragment.indexOf('?') + 1))))) return null
    return url.href
  } catch { return null }
}

function pick(kind, item) {
  if (!plain(item) || !ID.test(item.id)) return null
  if (['profiles', 'spaces', 'folders'].includes(kind) && (typeof item.name !== 'string' || !item.name.trim())) return null
  if (['tabs', 'folders'].includes(kind) && (typeof item.spaceId !== 'string' || !ID.test(item.spaceId))) return null
  const value = { id: item.id }
  const text = (name, limit = 500) => { if (typeof item[name] === 'string') value[name] = item[name].slice(0, limit) }
  const ref = (name) => { if (typeof item[name] === 'string' && ID.test(item[name])) value[name] = item[name] }
  const bool = (name) => { if (typeof item[name] === 'boolean') value[name] = item[name] }
  const num = (name) => { if (typeof item[name] === 'number' && Number.isFinite(item[name])) value[name] = item[name] }
  if (kind === 'profiles') text('name', 80)
  else if (kind === 'spaces') {
    text('name', 80)
    if (/^#[\da-f]{6}$/i.test(item.color)) value.color = item.color
    ref('profileId')
    if (item.background === null) value.background = null
    else if (item.background !== undefined) {
      const bg = background(item.background)
      if (bg) value.background = bg
    }
    num('order')
  } else if (kind === 'folders') {
    text('name', 80); ref('spaceId'); ref('parentId'); bool('collapsed'); bool('favorite'); num('order')
  } else if (kind === 'tabs') {
    const url = portableURL(item.url)
    if (!url) return null
    value.url = url
    text('title'); ref('spaceId'); ref('profileId'); ref('folderId'); ref('parentId'); ref('deskParentId')
    bool('favorite'); bool('pinned'); bool('trailCollapsed'); bool('archived')
    num('order')
    if (!item.favorite && !item.pinned && !item.archived) {
      const status = item.status === 'progress' ? 'active' : item.status
      if (['unread', 'active', 'done'].includes(status)) value.status = status
      if (status === 'done' && Number.isSafeInteger(item.doneAt) && item.doneAt >= 0) value.doneAt = item.doneAt
    }
    if (item.archived && Number.isSafeInteger(item.archivedAt) && item.archivedAt >= 0) value.archivedAt = item.archivedAt
  } else if (kind === 'splits') {
    if (!Array.isArray(item.ids) || item.ids.length !== 2 || !item.ids.every((id) => typeof id === 'string' && ID.test(id)) || item.ids[0] === item.ids[1]) return null
    if (typeof item.ratio !== 'number' || !Number.isFinite(item.ratio) || item.ratio < 0.15 || item.ratio > 0.85) return null
    value.ids = [item.ids[0], item.ids[1]]
    value.ratio = Math.round(item.ratio * 10000) / 10000
    ref('activeId')
  } else if (kind === 'preferences') {
    const rule = PREFS[item.id]
    if (!rule) return null
    if (rule === 'boolean') {
      if (typeof item.value !== 'boolean') return null
    } else if (rule === 'searchUrl') {
      if (typeof item.value !== 'string' || item.value.length > 500 || !item.value.includes('%s')) return null
      try { if (!['http:', 'https:'].includes(new URL(item.value).protocol)) return null } catch { return null }
    } else if (typeof rule[0] === 'string') {
      if (!rule.includes(item.value)) return null
    } else if (!Array.isArray(rule) || typeof item.value !== 'number' || !Number.isFinite(item.value) || item.value < rule[0] || item.value > rule[1]) {
      return null
    }
    value.value = item.value
  } else return null
  return value
}

function project(s, partitions) {
  const result = {}
  const add = (kind, item) => { const value = pick(kind, item); if (value) result[recordKey(kind, value.id)] = value }
  const spaces = (s.spaces || []).filter((space) => !space.incognito)
  const spaceIds = new Set(spaces.map((space) => space.id))
  const profiles = (s.profiles || []).filter((profile) => /^persist:/.test(profile.partition))
  const byPartition = new Map(profiles.map((profile) => [profile.partition, profile.id]))
  for (const profile of profiles) { partitions[profile.id] = profile.partition; add('profiles', profile) }
  // Imported profiles may predate the profile catalog. Give each a portable ID without revealing its local partition.
  const profileFor = (partition) => {
    if (!partition || !partition.startsWith('persist:')) return undefined
    let id = byPartition.get(partition) || Object.keys(partitions).find((id) => partitions[id] === partition)
    if (!id) { id = `p${crypto.randomBytes(12).toString('hex')}`; partitions[id] = partition }
    byPartition.set(partition, id)
    if (!result[recordKey('profiles', id)]) add('profiles', { id, name: 'Browser profile' })
    return id
  }
  for (const space of spaces) add('spaces', { ...space, profileId: profileFor(space.sessionPartition || 'persist:main') })
  for (const folder of s.folders || []) if (spaceIds.has(folder.spaceId)) add('folders', folder)
  const privateSpaces = new Set((s.spaces || []).filter((space) => space.incognito).map((space) => space.id))
  for (const [items, archived] of [[s.tabs || [], false], [s.archive || [], true]]) for (const tab of items) {
    if ((!archived && !spaceIds.has(tab.spaceId)) || privateSpaces.has(tab.spaceId) || tab.agent || tab.incognito || tab.private || tab.userPeek || tab.needsSpace || tab.chat || (tab.sessionPartition && !tab.sessionPartition.startsWith('persist:'))) continue
    add('tabs', { ...tab, archived, profileId: profileFor(tab.sessionPartition || 'persist:main') })
  }
  for (const [spaceId, split] of Object.entries(s.splitBySpace || {})) {
    if (!spaceIds.has(spaceId) || !split || !Array.isArray(split.ids)) continue
    if (split.ids.every((id) => { const t = result[recordKey('tabs', id)]; return t && !t.archived && t.spaceId === spaceId })) {
      add('splits', { id: spaceId, ...split })
    }
  }
  for (const name of Object.keys(PREFS)) if (s.settings?.[name] !== undefined) add('preferences', { id: name, value: s.settings[name] })
  return result
}

function validateRecords(payload) {
  if (!plain(payload) || payload.version !== VERSION || !plain(payload.records) || Object.keys(payload.records).length > MAX_RECORDS) throw fail('Unsupported sync records')
  const records = {}
  for (const [key, record] of Object.entries(payload.records)) {
    const [kind, id, extra] = key.split('/')
    if (extra || !ID.test(id) || !['profiles', 'spaces', 'folders', 'tabs', 'splits', 'preferences'].includes(kind) || !plain(record) || !Number.isSafeInteger(record.clock) || record.clock < 1 || !DEVICE.test(record.device) || typeof record.deleted !== 'boolean') throw fail('Invalid sync record')
    let value = null
    if (!record.deleted) {
      value = pick(kind, record.value)
      if (!value || value.id !== id || stable(value) !== stable(record.value)) throw fail('Non-portable sync record rejected')
    }
    records[key] = { clock: record.clock, device: record.device, deleted: record.deleted, value }
  }
  return records
}

function merge(target, incoming, conflicts) {
  const winners = new Set()
  for (const [key, next] of Object.entries(incoming)) {
    const current = target[key]
    if (!current) { target[key] = next; winners.add(key); continue }
    const different = stable(current.value || {}) !== stable(next.value || {}) || current.deleted !== next.deleted
    if (current.clock === next.clock && current.device === next.device && different) throw fail('Conflicting versions from one sync device')
    // IDs are never resurrected: a concurrent/offline edit cannot undo a deletion.
    const wins = current.deleted !== next.deleted ? next.deleted : next.clock > current.clock || (next.clock === current.clock && next.device > current.device)
    if (different && current.device !== next.device) conflicts.push({ record: key, winner: wins ? next.device : current.device, deleted: current.deleted || next.deleted })
    if (wins) { target[key] = next; winners.add(key) }
  }
  return winners
}

function observe(journal, s, device) {
  const current = project(s, journal.partitions)
  for (const key of new Set([...Object.keys(current), ...Object.keys(journal.baseline)])) {
    const value = current[key]
    if (stable(value || {}) === stable(journal.baseline[key] || {})) continue
    // Permanent deletion wins over stale live or archived copies; ordinary restore is an update.
    if (journal.records[key]?.deleted) continue
    if (!Number.isSafeInteger(journal.counter + 1)) throw fail('Sync version counter exceeds the supported range')
    journal.records[key] = { clock: ++journal.counter, device, deleted: !value, value: value || null }
  }
  journal.baseline = current
}

function sortByOrder(items) {
  if (!items.some((x) => Number.isFinite(x.order))) return
  const indexed = items.map((item, idx) => ({ item, idx }))
  indexed.sort((a, b) => {
    const ao = Number.isFinite(a.item.order) ? a.item.order : Infinity
    const bo = Number.isFinite(b.item.order) ? b.item.order : Infinity
    return ao - bo || a.idx - b.idx
  })
  items.splice(0, items.length, ...indexed.map((x) => x.item))
}

function apply(journal, s) {
  const live = (kind) => Object.entries(journal.records).filter(([key, r]) => key.startsWith(`${kind}/`) && !r.deleted).map(([, r]) => r.value)
  const tombstoned = (kind, id) => journal.records[recordKey(kind, id)]?.deleted
  const privateSpaces = new Set((s.spaces || []).filter((space) => space.incognito).map((space) => space.id))
  const localOnly = (kind, item) => item && (item.incognito || item.private || item.agent || item.userPeek || item.needsSpace || item.chat || privateSpaces.has(item.spaceId) || (kind === 'tabs' && (!portableURL(item.url) || (item.sessionPartition && !item.sessionPartition.startsWith('persist:')))))
  const partitionFor = (id) => {
    const reference = id || 'unassigned'
    return journal.partitions[reference] ||= `persist:sync-${crypto.randomBytes(12).toString('hex')}`
  }
  const upsert = (kind, prepare) => {
    s[kind] ||= []
    for (let i = s[kind].length - 1; i >= 0; i--) {
      const item = s[kind][i]
      if (tombstoned(kind, item.id) && !localOnly(kind, item)) s[kind].splice(i, 1)
    }
    for (const value of live(kind)) {
      const existing = s[kind].find((item) => item.id === value.id)
      if (localOnly(kind, existing)) continue
      const next = prepare(value, existing)
      if (!next) continue
      if (existing) {
        for (const key of Object.keys(pick(kind, existing) || {})) if (!(key in next) && key !== 'id') delete existing[key]
        Object.assign(existing, next)
      } else s[kind].push(next)
    }
  }
  upsert('profiles', (value, existing) => {
    const partition = existing?.partition || partitionFor(value.id)
    journal.partitions[value.id] = partition
    return { ...value, partition }
  })
  upsert('spaces', (value, existing) => ({ ...value, sessionPartition: value.profileId ? partitionFor(value.profileId) : existing?.sessionPartition || partitionFor(value.id) }))
  const normalSpaces = s.spaces.filter((x) => !x.incognito)
  const privSpaces = s.spaces.filter((x) => x.incognito)
  sortByOrder(normalSpaces)
  s.spaces.splice(0, s.spaces.length, ...normalSpaces, ...privSpaces)

  const spaceExists = (id) => s.spaces.some((space) => space.id === id && !space.incognito)
  upsert('folders', (value) => spaceExists(value.spaceId) ? { ...value, parentId: value.parentId || null, collapsed: value.collapsed || false } : null)
  sortByOrder(s.folders)

  s.tabs ||= []
  s.archive ||= []
  for (const [key, record] of Object.entries(journal.records)) {
    if (!key.startsWith('tabs/')) continue
    const id = key.slice(5)
    const opened = s.tabs.find((item) => item.id === id)
    const archived = s.archive.find((item) => item.id === id)
    if (localOnly('tabs', opened) || localOnly('tabs', archived)) continue
    const existing = opened || archived
    if (record.deleted) {
      for (const items of [s.tabs, s.archive]) {
        const index = items.findIndex((item) => item.id === id)
        if (index !== -1) items.splice(index, 1)
      }
      continue
    }
    const { archived: isArchived, archivedAt, ...value } = record.value
    // Missing-space tabs stay recoverable in the archive; restore chooses a normal fallback.
    const destination = isArchived || !spaceExists(value.spaceId) ? s.archive : s.tabs
    const source = destination === s.archive ? s.tabs : s.archive
    const index = source.findIndex((item) => item.id === id)
    if (index !== -1) source.splice(index, 1)
    const next = {
      favicon: existing?.favicon || '', ...value,
      sessionPartition: existing?.sessionPartition || partitionFor(value.profileId),
      ...(existing?.browserIdentity !== undefined && { browserIdentity: existing.browserIdentity }),
      ...(existing?.arcSourceId !== undefined && { arcSourceId: existing.arcSourceId }),
      ...(existing?.arcSourceKind !== undefined && { arcSourceKind: existing.arcSourceKind }),
      ...(opened?.status === 'progress' && value.status === 'active' && { status: 'progress' }),
      ...(opened?.desk ? { desk: opened.desk } : !opened && destination === s.tabs && s.deskSize && !value.favorite && !value.pinned ? { desk: hiddenDesk(s, { ...value, id }) } : {}),
      ...(destination === s.archive ? { archivedAt: archivedAt ?? archived?.archivedAt ?? Date.now() } : { createdAt: opened?.createdAt ?? Date.now(), lastActiveAt: opened?.lastActiveAt ?? Date.now(), favorite: value.favorite ?? false })
    }
    const current = destination.find((item) => item.id === id)
    if (current) {
      if (current.folderId && !next.folderId) delete current.folder
      for (const field of Object.keys(pick('tabs', current) || {})) if (!(field in next) && field !== 'id') delete current[field]
      Object.assign(current, next)
    } else destination.push(next)
  }
  sortByOrder(s.tabs)
  s.archive.sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (let i = s.folders.length - 1; i >= 0; i--) {
    const item = s.folders[i]
    if (tombstoned('spaces', item.spaceId) && !localOnly('folders', item)) s.folders.splice(i, 1)
  }
  // Repair cross-record references after independent concurrent moves/deletes.
  for (const kind of ['folders', 'tabs']) for (const item of [...(s[kind] || [])].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    if (localOnly(kind, item)) continue
    if (item.folderId && !s.folders.some((f) => f.id === item.folderId && f.spaceId === item.spaceId)) { delete item.folderId; delete item.folder }
    const seen = new Set([item.id])
    let parentId = item.parentId
    while (parentId) {
      const parent = s[kind].find((p) => p.id === parentId && p.spaceId === item.spaceId)
      if (!parent || seen.has(parentId)) { delete item.parentId; break }
      seen.add(parentId); parentId = parent.parentId
    }
    if (kind === 'tabs' && item.deskParentId) {
      const seenDesk = new Set([item.id])
      let dp = item.deskParentId
      while (dp) {
        const parent = s.tabs.find((p) => p.id === dp && !privateSpaces.has(p.spaceId))
        if (!parent || seenDesk.has(dp)) { delete item.deskParentId; break }
        seenDesk.add(dp); dp = parent.deskParentId
      }
    }
  }
  refreshFolderLabels(s)
  s.settings ||= {}
  for (const value of live('preferences')) s.settings[value.id] = value.value
  // Keep a usable normal space even if two devices concurrently delete different last spaces.
  if (!s.spaces.some((space) => !space.incognito)) {
    const id = `s${crypto.createHash('sha256').update(Object.keys(journal.records).sort().join('\n')).digest('hex').slice(0, 16)}`
    s.spaces.push({ id, name: 'Home', color: '#4f6bed' })
  }
  if (!s.spaces.some((space) => space.id === s.activeSpaceId)) s.activeSpaceId = s.spaces.find((space) => !space.incognito).id
  s.activeTabBySpace ||= {}
  for (const [spaceId, id] of Object.entries(s.activeTabBySpace)) if (!s.tabs.some((tab) => tab.id === id && tab.spaceId === spaceId)) delete s.activeTabBySpace[spaceId]
  if (s.activeTabId && !s.tabs.some((tab) => tab.id === s.activeTabId)) s.activeTabId = s.activeTabBySpace[s.activeSpaceId] || null
  s.splitBySpace ||= {}
  for (const [key, record] of Object.entries(journal.records)) {
    if (!key.startsWith('splits/')) continue
    const spaceId = key.slice(7)
    if (privateSpaces.has(spaceId)) continue
    if (record.deleted) delete s.splitBySpace[spaceId]
    else {
      const v = record.value
      if (spaceExists(spaceId) && v.ids.every((id) => s.tabs.some((tab) => tab.id === id && tab.spaceId === spaceId))) {
        s.splitBySpace[spaceId] = { ids: [...v.ids], ratio: v.ratio, activeId: v.ids.includes(v.activeId) ? v.activeId : v.ids[0] }
      }
    }
  }
  for (const [spaceId, split] of Object.entries(s.splitBySpace)) if (!split.ids.every((id) => s.tabs.some((tab) => tab.id === id && tab.spaceId === spaceId))) delete s.splitBySpace[spaceId]
}

function endpointURL(endpoint) {
  let url
  try { url = new URL(endpoint) } catch { throw fail('A valid WebDAV endpoint is required') }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw fail('WebDAV requires HTTPS (HTTP is allowed only on loopback)')
  if (url.username || url.password || url.search || url.hash) throw fail('Put WebDAV credentials in the credential fields, not the endpoint URL')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return new URL('skiff-sync-v1.json', url)
}

function isPrivateOrTailscaleHost(hostname) {
  const h = hostname.toLowerCase()
  if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(h)) return true
  if (h.endsWith('.local') || h.endsWith('.ts.net')) return true
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true
  if (/^100\.(\d+)\.\d+\.\d+$/.test(h)) {
    const second = Number(h.split('.')[1])
    return second >= 64 && second <= 127
  }
  return false
}

function serverURL(endpoint) {
  let url
  try { url = new URL(String(endpoint || '').trim()) } catch { throw fail('A valid sync host URL is required') }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateOrTailscaleHost(url.hostname))) {
    throw fail('Remote sync host requires HTTPS (HTTP is allowed on localhost, LAN or Tailscale)')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw fail('Do not include credentials or query strings in the sync host URL')
  }
  return url.href.replace(/\/+$/, '')
}

function request(url, method, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, { method, headers, signal }, (res) => {
      res.once('close', () => clearTimeout(deadline))
      const chunks = []; let size = 0
      res.on('data', (chunk) => { size += chunk.length; if (size > MAX_BYTES) res.destroy(fail('Sync response exceeds the size limit')); else chunks.push(chunk) })
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, etag: res.headers.etag, body: Buffer.concat(chunks).toString('utf8') }))
    })
    const deadline = setTimeout(() => req.destroy(fail('Sync request timed out')), 15000)
    req.once('close', () => clearTimeout(deadline))
    req.on('error', reject)
    req.end(body)
  })
}

async function apiJson(base, pathname, method, headers = {}, payload, signal) {
  const url = new URL(pathname, `${base}/`)
  const body = payload === undefined ? undefined : JSON.stringify(payload)
  const reqHeaders = {
    ...headers,
    ...(body !== undefined && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
  }
  const res = await request(url, method, reqHeaders, body, signal)
  let parsed = null
  try { parsed = res.body ? JSON.parse(res.body) : {} } catch {}
  if (res.status < 200 || res.status >= 300) {
    throw fail(parsed?.error || `Sync server request failed (${res.status})`, { status: res.status })
  }
  if (parsed === null) throw fail('Sync server returned invalid JSON')
  return parsed
}

function createSync({ dir, state, changed = () => {}, safeStorage, emit = () => {}, debounceMs = 300, reconnectMs = 1000 }) {
  const root = path.join(dir, 'sync')
  const configFile = path.join(root, 'config.json')
  const journalFile = path.join(root, 'journal.enc.json')
  let config = { version: VERSION, enabled: false, device: crypto.randomBytes(16).toString('hex') }
  let key = null, credentials = null, token = null, journal = emptyJournal(), busy = false, controller = null, error = null, lastSync = null, started = false
  let connected = false, applyingRemote = false
  let sseReq = null, reconnectTimer = null, pushTimer = null, reconnectAttempt = 0
  let syncQueue = Promise.resolve()

  const s = () => typeof state === 'function' ? state() : state
  const protectedStorage = () => {
    try { return safeStorage?.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text' } catch { return false }
  }
  const persistConfig = () => atomic(configFile, config)
  const pendingCount = () => {
    if (config.transport !== 'server') return 0
    let count = 0
    for (const [k, rec] of Object.entries(journal.records)) {
      if (rec.device !== config.device) continue
      const sent = journal.pushed?.[k]
      if (!sent || sent.clock !== rec.clock || sent.device !== rec.device) count++
    }
    return count
  }
  const snapshot = () => ({
    enabled: config.enabled,
    transport: config.transport || null,
    endpoint: config.endpoint || null,
    directory: config.directory || null,
    username: config.username || null,
    locked: !key,
    connected,
    keyId: config.keyId || null,
    busy,
    lastSync,
    error,
    serverSeq: journal.serverSeq || 0,
    pendingCount: pendingCount(),
    requiresUnlock: !config.sealedKey,
    credentialsRequired: (config.transport === 'webdav' && !!config.hasCredentials && !credentials) || (config.transport === 'server' && !token),
    conflicts: journal.conflicts.slice(-50)
  })
  const notify = () => emit('sync-changed', snapshot())
  const available = () => { if (!started) throw fail('Sync has not started'); if (busy) throw fail('Sync is already running') }
  const persistJournal = (value = journal) => { if (key) atomic(journalFile, seal(value, key, 'journal', config.device)) }
  const loadJournal = (candidate) => {
    if (!fs.existsSync(journalFile)) return emptyJournal()
    const loaded = unseal(readJSON(journalFile), candidate, 'journal', config.device)
    loaded.records = validateRecords(loaded)
    if (!Number.isSafeInteger(loaded.counter) || !plain(loaded.baseline) || !plain(loaded.partitions) || !Array.isArray(loaded.conflicts)) throw fail('Invalid local sync journal')
    if (!Number.isSafeInteger(loaded.serverSeq) || loaded.serverSeq < 0) loaded.serverSeq = 0
    if (!plain(loaded.pushed)) loaded.pushed = {}
    return loaded
  }
  const storeSecrets = () => {
    delete config.sealedKey; delete config.sealedCredentials; delete config.sealedToken
    if (protectedStorage()) {
      if (key) config.sealedKey = safeStorage.encryptString(key.toString('base64url')).toString('base64')
      if (credentials) config.sealedCredentials = safeStorage.encryptString(JSON.stringify(credentials)).toString('base64')
      if (token) config.sealedToken = safeStorage.encryptString(token).toString('base64')
    }
  }

  const enqueue = (fn) => {
    const next = syncQueue.then(fn, fn)
    syncQueue = next.catch(() => {})
    return next
  }

  function disconnectLive() {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
    clearTimeout(pushTimer)
    pushTimer = null
    if (sseReq) {
      const req = sseReq
      sseReq = null
      req.destroy()
    }
    connected = false
  }

  function schedulePush() {
    if (!started || applyingRemote || !config.enabled || config.transport !== 'server' || !key || !token) return
    clearTimeout(pushTimer)
    pushTimer = setTimeout(() => {
      pushTimer = null
      enqueue(() => serverSync({ pull: false, push: true })).catch((failure) => {
        if (failure?.code !== 'sync_error' || failure.message !== 'Sync cancelled') {
          log.error('live sync push failed', why(failure))
        }
      })
    }, debounceMs)
    pushTimer.unref?.()
  }

  function notifyLocalChange() {
    schedulePush()
  }

  function scheduleReconnect() {
    if (!started || !config.enabled || config.transport !== 'server' || !key || !token) return
    if (reconnectTimer) return
    const delay = Math.min(30000, reconnectMs * Math.pow(2, reconnectAttempt++))
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connectLive()
    }, delay)
    reconnectTimer.unref?.()
  }

  function absorbServerOps(working, ops, conflicts) {
    let absorbed = 0
    for (const op of ops) {
      const incoming = unsealRecord(op, key)
      const winners = merge(working.records, incoming, conflicts)
      for (const [rKey, rec] of Object.entries(incoming)) {
        working.counter = Math.max(working.counter, rec.clock)
        if (winners.has(rKey)) working.pushed[rKey] = { clock: rec.clock, device: rec.device }
      }
      if (Number.isSafeInteger(op.seq)) working.serverSeq = Math.max(working.serverSeq, op.seq)
      absorbed += Object.keys(incoming).length
    }
    if (Object.keys(working.records).length > MAX_RECORDS) throw fail('Sync record count exceeds the limit')
    return absorbed
  }

  function applyRemoteState(working, conflicts) {
    working.conflicts = [...working.conflicts, ...conflicts].slice(-100)
    const next = clone(s())
    apply(working, next)
    working.baseline = project(next, working.partitions)
    persistJournal(working)
    apply(working, s())
    journal = working
    lastSync = new Date().toISOString()
    applyingRemote = true
    try { changed() } catch { throw fail('Sync was applied, but the browser refresh failed') } finally { applyingRemote = false }
  }

  async function handleRemoteOps(payload) {
    if (!started || !config.enabled || config.transport !== 'server' || !key) return
    const ops = Array.isArray(payload?.ops) ? payload.ops : []
    const seq = Number.isSafeInteger(payload?.seq) ? payload.seq : 0
    if (!ops.length && seq <= journal.serverSeq) return
    const t = Date.now()
    try {
      const working = clone(journal)
      observe(working, s(), config.device)
      const conflicts = []
      const absorbed = absorbServerOps(working, ops, conflicts)
      if (seq > working.serverSeq) working.serverSeq = seq
      if (absorbed > 0) {
        applyRemoteState(working, conflicts)
        log.info('live sync received ops', { count: ops.length, seq: journal.serverSeq, ms: Date.now() - t })
      } else {
        persistJournal(working)
        journal = working
      }
      error = null
      notify()
      if (pendingCount() > 0) schedulePush()
    } catch (failure) {
      log.error('live sync ops failed', why(failure))
      error = failure.code === 'sync_error' ? failure.message : 'Sync failed; local browser data was not changed'
      notify()
    }
  }

  function connectLive() {
    if (!started || !config.enabled || config.transport !== 'server' || !key || !token) return
    if (sseReq) return
    clearTimeout(reconnectTimer)
    reconnectTimer = null
    let base
    try { base = serverURL(config.endpoint) } catch (e) { error = e.message; notify(); return }
    const url = new URL(`/v1/sync/events?since=${journal.serverSeq || 0}`, `${base}/`)
    const mod = url.protocol === 'https:' ? https : http
    let buffer = ''
    const req = mod.request(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' }
    }, (res) => {
      if (res.statusCode === 401) {
        res.resume()
        if (sseReq === req) sseReq = null
        token = null
        connected = false
        error = 'Sync session expired; sign in again'
        notify()
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        if (sseReq === req) sseReq = null
        connected = false
        notify()
        scheduleReconnect()
        return
      }
      connected = true
      reconnectAttempt = 0
      error = null
      notify()
      res.setEncoding('utf8')
      const dispatch = (rawFrame) => {
        let event = 'message'
        const dataLines = []
        for (const line of rawFrame.split('\n')) {
          if (!line || line.startsWith(':')) continue
          const colon = line.indexOf(':')
          const field = colon === -1 ? line : line.slice(0, colon)
          const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
          if (field === 'event') event = value
          else if (field === 'data') dataLines.push(value)
        }
        if (!dataLines.length) return
        let parsed
        try { parsed = JSON.parse(dataLines.join('\n')) } catch { return }
        if (event === 'ready') {
          enqueue(() => serverSync({ pull: true, push: true })).catch(() => {})
        } else if (event === 'ops') {
          enqueue(() => handleRemoteOps(parsed)).catch(() => {})
        }
      }
      res.on('data', (chunk) => {
        buffer += chunk.replace(/\r\n/g, '\n')
        let boundary
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          dispatch(frame)
        }
      })
      const closed = () => {
        if (sseReq !== req) return
        sseReq = null
        connected = false
        notify()
        scheduleReconnect()
      }
      res.on('end', closed)
      res.on('error', closed)
    })
    req.on('error', () => {
      if (sseReq !== req) return
      sseReq = null
      connected = false
      notify()
      scheduleReconnect()
    })
    req.end()
    sseReq = req
  }

  function reconnect() {
    if (!started || !config.enabled || config.transport !== 'server' || !key || !token) return
    disconnectLive()
    reconnectAttempt = 0
    connectLive()
  }

  async function serverSync({ pull = true, push = true } = {}) {
    if (!started || !config.enabled || config.transport !== 'server') throw fail('Configure and enable sync first')
    if (!key) throw fail('Unlock sync first')
    if (!token) throw fail('Sign in to sync host first')
    busy = true; error = null; controller = new AbortController(); notify()
    const signal = controller.signal
    const t = Date.now()
    let remote = 0, pushedCount = 0
    try {
      const base = serverURL(config.endpoint)
      const auth = { Authorization: `Bearer ${token}` }
      const pending = clone(journal)
      pending.pushed ||= {}
      observe(pending, s(), config.device)
      const unsent = push ? Object.entries(pending.records).filter(([rKey, rec]) => {
        if (rec.device !== config.device) return false
        const sent = pending.pushed[rKey]
        return !sent || sent.clock !== rec.clock || sent.device !== rec.device
      }) : []
      if (JSON.stringify(pending) !== JSON.stringify(journal)) {
        persistJournal(pending)
        journal = clone(pending)
      }
      const working = clone(pending)
      const conflicts = []
      if (unsent.length) {
        const ops = unsent.map(([rKey, rec]) => ({
          keyHash: recordKeyHash(key, rKey),
          clock: rec.clock,
          device: rec.device,
          deleted: rec.deleted,
          envelope: sealRecord(rKey, rec, key, config.device)
        }))
        const res = await apiJson(base, '/v1/sync/push', 'POST', auth, { ops, ...(pull && { since: working.serverSeq || 0 }) }, signal)
        pushedCount = ops.length
        for (const [rKey, rec] of unsent) working.pushed[rKey] = { clock: rec.clock, device: rec.device }
        if (Number.isSafeInteger(res.seq)) working.serverSeq = Math.max(working.serverSeq, res.seq)
        if (Array.isArray(res.ops) && res.ops.length) remote = absorbServerOps(working, res.ops, conflicts)
      } else if (pull) {
        const res = await apiJson(base, `/v1/sync/pull?since=${working.serverSeq || 0}`, 'GET', auth, undefined, signal)
        if (Number.isSafeInteger(res.seq)) working.serverSeq = Math.max(working.serverSeq, res.seq)
        if (Array.isArray(res.ops) && res.ops.length) remote = absorbServerOps(working, res.ops, conflicts)
      }
      if (signal.aborted || !config.enabled) throw fail('Sync cancelled')
      observe(working, s(), config.device)
      if (remote > 0 || conflicts.length) {
        applyRemoteState(working, conflicts)
      } else {
        persistJournal(working)
        journal = working
        lastSync = new Date().toISOString()
      }
      log.info('sync cycle done', { transport: 'server', local: pushedCount, remote, seq: journal.serverSeq, ms: Date.now() - t })
      if (pendingCount() > 0) schedulePush()
      return { ...snapshot(), busy: false }
    } catch (failure) {
      if (failure?.status === 401) {
        token = null
        disconnectLive()
        error = 'Sync session expired; sign in again'
      } else {
        error = failure.code === 'sync_error' ? failure.message : 'Sync failed; local browser data was not changed'
      }
      log.error('sync cycle failed', { transport: 'server', ms: Date.now() - t, ...why(failure) })
      throw fail(error)
    } finally {
      busy = false
      controller = null
      notify()
    }
  }

  function start() {
    if (started) return snapshot()
    if (fs.existsSync(configFile)) {
      const saved = readJSON(configFile)
      if (saved.version !== VERSION || !DEVICE.test(saved.device)) throw fail('Unsupported sync configuration')
      config = saved
    }
    started = true
    if (config.sealedKey && protectedStorage()) {
      try {
        const candidate = Buffer.from(safeStorage.decryptString(Buffer.from(config.sealedKey, 'base64')), 'base64url')
        if (candidate.length !== 32 || keyId(candidate) !== config.keyId) throw Error()
        journal = loadJournal(candidate); key = candidate
        if (config.sealedCredentials) {
          const restored = JSON.parse(safeStorage.decryptString(Buffer.from(config.sealedCredentials, 'base64')))
          if (config.transport === 'webdav' && restored.origin === endpointURL(config.endpoint).origin) credentials = restored
        }
        if (config.sealedToken && config.transport === 'server') {
          token = safeStorage.decryptString(Buffer.from(config.sealedToken, 'base64'))
        }
      } catch (e) { key = null; token = null; error = 'Unlock sync with your pairing key'; log.warn('sync key unlock failed', why(e)) }
    }
    log.info('sync start', { enabled: config.enabled, transport: config.transport || null, locked: !key })
    if (config.enabled && config.transport === 'server' && key && token) connectLive()
    return snapshot()
  }

  function configure(params) {
    available()
    const next = { ...config }
    if (params.transport === 'folder') {
      if (typeof params.directory !== 'string' || !path.isAbsolute(params.directory)) throw fail('An absolute shared directory is required')
      const directory = path.resolve(params.directory)
      if (directory === path.resolve(root)) throw fail('The shared folder must not be the local sync configuration directory')
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      next.directory = directory; delete next.endpoint; delete next.username
    } else if (params.transport === 'webdav') {
      endpointURL(params.endpoint)
      next.endpoint = params.endpoint; delete next.directory; delete next.username
    } else throw fail('Choose folder or webdav transport')
    disconnectLive()
    token = null
    if (config.transport !== 'webdav' || params.transport !== 'webdav' || endpointURL(config.endpoint).origin !== endpointURL(next.endpoint).origin) {
      credentials = null
      next.hasCredentials = false
      delete next.sealedCredentials
    }
    next.transport = params.transport; next.enabled = true
    config = next
    if (config.transport === 'webdav' && (params.username !== undefined || params.password !== undefined)) setCredentials(params)
    storeSecrets(); persistConfig(); error = null; notify()
    log.info('sync configured', { transport: config.transport })
    return snapshot()
  }

  function setCredentials(params) {
    if (config.transport !== 'webdav') throw fail('Configure WebDAV before supplying credentials')
    if (typeof (params.username ?? '') !== 'string' || typeof (params.password ?? '') !== 'string' || /[\r\n:]/.test(params.username || '') || (params.username || '').length > 2000 || (params.password || '').length > 8000) throw fail('Invalid WebDAV credentials')
    credentials = { origin: endpointURL(config.endpoint).origin, username: params.username || '', password: params.password || '' }
    config.hasCredentials = !!(credentials.username || credentials.password)
  }

  function importKey({ key: value }) {
    available()
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw fail('Pairing key must be a 32-byte base64url key')
    const candidate = Buffer.from(value, 'base64url')
    if (candidate.length !== 32 || candidate.toString('base64url') !== value) throw fail('Invalid pairing key')
    if (config.keyId && config.keyId !== keyId(candidate) && fs.existsSync(journalFile)) throw fail('Pairing key does not match this sync configuration')
    const loaded = loadJournal(candidate)
    if (key) key.fill(0)
    key = candidate; journal = loaded; config.keyId = keyId(key)
    storeSecrets(); persistConfig(); error = null; notify()
    log.info('sync key set')
    return snapshot()
  }

  function createKey() {
    available()
    if (config.keyId) throw fail('A pairing key already exists; unlock or export it instead')
    return importKey({ key: crypto.randomBytes(32).toString('base64url') })
  }

  function exportKey() {
    available()
    if (!key) throw fail('Unlock sync before exporting its pairing key')
    return { key: key.toString('base64url') }
  }

  async function accountAuth(mode, { endpoint, username, password }) {
    if (!started) throw fail('Sync has not started')
    const base = serverURL(endpoint)
    if (typeof username !== 'string' || !username.trim()) throw fail('Username is required')
    const user = username.trim().toLowerCase()
    const salt = mode === 'register'
      ? crypto.randomBytes(16).toString('base64url')
      : (await apiJson(base, `/v1/auth/salt?username=${encodeURIComponent(user)}`, 'GET')).salt
    const { authKey, encKey } = deriveKeys(password, salt)
    try {
      const res = await apiJson(base, mode === 'register' ? '/v1/auth/register' : '/v1/auth/login', 'POST', {}, {
        username: user,
        ...(mode === 'register' && { salt }),
        authKey,
        device: config.device
      })
      disconnectLive()
      await syncQueue.catch(() => {})
      const newKeyId = keyId(encKey)
      let nextJournal
      if (config.keyId === newKeyId && fs.existsSync(journalFile)) {
        nextJournal = loadJournal(encKey)
      } else {
        nextJournal = emptyJournal()
        fs.rmSync(journalFile, { force: true })
      }
      if (key) key.fill(0)
      key = Buffer.from(encKey)
      token = res.token
      credentials = null
      journal = nextJournal
      config = {
        version: VERSION,
        enabled: true,
        device: config.device,
        transport: 'server',
        endpoint: base,
        username: res.username || user,
        keyId: newKeyId
      }
      storeSecrets()
      persistConfig()
      persistJournal(journal)
      error = null
      notify()
      await enqueue(() => serverSync({ pull: true, push: true }))
      connectLive()
      return snapshot()
    } finally {
      encKey.fill(0)
    }
  }

  const registerAccount = (params) => accountAuth('register', params)
  const loginAccount = (params) => accountAuth('login', params)

  async function logoutAccount() {
    if (!started) start()
    disconnectLive()
    await syncQueue.catch(() => {})
    if (config.transport === 'server' && config.endpoint && token) {
      try {
        await apiJson(serverURL(config.endpoint), '/v1/auth/logout', 'POST', { Authorization: `Bearer ${token}` }, {})
      } catch {}
    }
    if (key) key.fill(0)
    key = null
    token = null
    journal = emptyJournal()
    fs.rmSync(journalFile, { force: true })
    config = { version: VERSION, enabled: false, device: config.device }
    persistConfig()
    error = null
    notify()
    return snapshot()
  }

  async function unlock(params = {}) {
    available()
    log.info('sync unlock', { key: params.key !== undefined, credentials: params.username !== undefined || params.password !== undefined, password: params.password !== undefined })
    if (config.transport === 'server' && params.password !== undefined && params.key === undefined) {
      return loginAccount({ endpoint: config.endpoint, username: params.username || config.username, password: params.password })
    }
    if (params.key !== undefined) importKey(params)
    if (params.username !== undefined || params.password !== undefined) { setCredentials(params); storeSecrets(); persistConfig() }
    if (!key) throw fail('A pairing key is required to unlock sync')
    if (config.enabled && config.transport === 'server' && token) connectLive()
    notify(); return snapshot()
  }

  function disable() {
    if (!started) start()
    controller?.abort()
    disconnectLive()
    config.enabled = false; persistConfig(); notify()
    log.info('sync disabled')
    return snapshot()
  }

  async function now() {
    available()
    if (!config.enabled || !config.transport) throw fail('Configure and enable sync first')
    if (config.transport === 'server') {
      const out = await enqueue(() => serverSync({ pull: true, push: true }))
      if (config.enabled && !sseReq) connectLive()
      return out
    }
    if (!key) throw fail('Unlock sync first')
    if (config.hasCredentials && (!credentials || config.transport !== 'webdav' || credentials.origin !== endpointURL(config.endpoint).origin)) throw fail('Unlock WebDAV credentials first')
    busy = true; error = null; controller = new AbortController(); notify()
    const signal = controller.signal
    const t = Date.now()
    let remote = 0
    log.info('sync cycle start', { transport: config.transport })
    try {
      const pending = clone(journal)
      observe(pending, s(), config.device)
      const local = pending.counter - journal.counter
      const working = clone(pending)
      // Reserve locally observed versions durably before publishing. An accepted PUT
      // can lose its response; reusing its clock for a later edit would fork this device.
      const checkpoint = () => {
        pending.counter = Math.max(pending.counter, working.counter)
        if (JSON.stringify(pending) !== JSON.stringify(journal)) {
          persistJournal(pending)
          journal = clone(pending)
        }
      }
      const conflicts = []
      const absorb = (envelope, device) => {
        const incoming = validateRecords(unseal(envelope, key, 'records', device))
        merge(working.records, incoming, conflicts)
        remote += Object.keys(incoming).length
        for (const record of Object.values(incoming)) working.counter = Math.max(working.counter, record.clock)
        if (Object.keys(working.records).length > MAX_RECORDS) throw fail('Sync record count exceeds the limit')
      }
      if (config.transport === 'folder') {
        for (const file of fs.readdirSync(config.directory).sort()) {
          if (!/^[a-f0-9]{32}\.skiff-sync$/.test(file)) continue
          const target = path.join(config.directory, file)
          if (!fs.lstatSync(target).isFile()) throw fail('Sync records must be regular files')
          absorb(readJSON(target), file.slice(0, 32))
        }
        if (signal.aborted) throw fail('Sync cancelled')
        checkpoint()
        atomic(path.join(config.directory, `${config.device}.skiff-sync`), seal({ version: VERSION, records: working.records }, key, 'records', config.device))
      } else {
        const url = endpointURL(config.endpoint)
        const auth = credentials && config.hasCredentials ? { Authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}` } : {}
        let written = false
        for (let attempt = 0; attempt < 4; attempt++) {
          const response = await request(url, 'GET', auth, undefined, signal)
          if (response.status !== 200 && response.status !== 404) throw fail(`WebDAV read failed (${response.status})`)
          if (response.status === 200) {
            if (!response.etag || response.etag.startsWith('W/')) throw fail('WebDAV must support strong ETags for safe concurrent writes')
            absorb(JSON.parse(response.body))
          }
          checkpoint()
          const body = JSON.stringify(seal({ version: VERSION, records: working.records }, key, 'records', config.device))
          const put = await request(url, 'PUT', { ...auth, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...(response.status === 404 ? { 'If-None-Match': '*' } : { 'If-Match': response.etag }) }, body, signal)
          if ([409, 412].includes(put.status)) { log.debug('webdav write conflict, retrying', { attempt, status: put.status }); continue }
          if (![200, 201, 204].includes(put.status)) throw fail(`WebDAV write failed (${put.status})`)
          written = true; break
        }
        if (!written) throw fail('WebDAV changed repeatedly; retry manual sync')
      }
      if (signal.aborted || !config.enabled) throw fail('Sync cancelled')
      // Edits made while WebDAV was in flight win locally and are journaled for the next push.
      observe(working, s(), config.device)
      working.conflicts = [...working.conflicts, ...conflicts].slice(-100)
      // Build on a copy before committing: authentication/network/validation errors never partially mutate the browser.
      const next = clone(s())
      apply(working, next)
      working.baseline = project(next, working.partitions)
      persistJournal(working)
      apply(working, s())
      journal = working; lastSync = new Date().toISOString()
      applyingRemote = true
      try { changed() } catch { throw fail('Sync was applied, but the browser refresh failed') } finally { applyingRemote = false }
      log.info('sync cycle done', { transport: config.transport, local, remote, records: Object.keys(journal.records).length, conflicts: conflicts.length, ms: Date.now() - t })
      return { ...snapshot(), busy: false }
    } catch (failure) {
      log.error('sync cycle failed', { transport: config.transport, ms: Date.now() - t, ...why(failure) })
      error = failure.code === 'sync_error' ? failure.message : 'Sync failed; local browser data was not changed'
      throw fail(error)
    } finally { busy = false; controller = null; notify() }
  }

  function stop() {
    log.info('sync stop')
    controller?.abort()
    disconnectLive()
    if (key) key.fill(0)
    key = null; credentials = null; token = null; started = false
  }

  function register(registry) {
    const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
    const string = { type: 'string' }
    const definitions = [
      ['sync.status', 'Show encrypted sync status', schema(), snapshot],
      ['sync.configure', 'Opt in to encrypted folder or WebDAV sync', schema({ transport: { enum: ['folder', 'webdav'] }, directory: string, endpoint: string, username: string, password: string }, ['transport']), configure],
      ['sync.key.create', 'Create a new high-entropy pairing key', schema(), createKey],
      ['sync.key.import', 'Pair using an existing encryption key', schema({ key: string }, ['key']), importKey],
      ['sync.key.export', 'Reveal the pairing key for deliberate device pairing', schema(), exportKey],
      ['sync.unlock', 'Unlock encrypted sync for this run', schema({ key: string, username: string, password: string }), unlock],
      ['sync.account.register', 'Create a sync account on a host and pair this device', schema({ endpoint: string, username: string, password: string }, ['endpoint', 'username', 'password']), registerAccount],
      ['sync.account.login', 'Sign in to an existing sync account on a host', schema({ endpoint: string, username: string, password: string }, ['endpoint', 'username', 'password']), loginAccount],
      ['sync.account.logout', 'Sign out of the sync host on this device', schema(), logoutAccount],
      ['sync.now', 'Synchronize portable browser records now', schema(), now],
      ['sync.disable', 'Disable sync without deleting browser data', schema(), disable]
    ]
    const disposers = definitions.map(([name, description, inputSchema, run]) => registry.register('stock.sync', { name, description, inputSchema, tool: false, run }))
    return () => { for (const dispose of disposers) dispose() }
  }

  return {
    start, stop, snapshot, register, configure, createKey, importKey, exportKey,
    unlock, now, disable, notifyLocalChange, reconnect,
    registerAccount, loginAccount, logoutAccount
  }
}

module.exports = { createSync, serverURL }
