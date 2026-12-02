'use strict'

const log = require('./log').scope('updates')

const TOPIC_URL = 'https://ntfy.sh/skiff-releases-f76bfa9498d438db/json'

// Holds a streaming subscription to the release topic. A message only triggers check(); it carries no trust.
// check() resolves true when it found a newer version (false triggers one retry, since GitHub may lag the publish).
function createReleaseWatch({
  check, url = TOPIC_URL, fetch = globalThis.fetch, timers = { setTimeout, clearTimeout }, now = Date.now, logger = log,
  settle = 5e3, retry = 60e3, gap = 30e3, silence = 120e3, backoff = { min: 2e3, max: 5 * 60e3 }
}) {
  const t = timers
  let stopped = false, started = false
  let timer = null, running = false, rerun = false, retries = 0, lastRun = -Infinity
  let current = null, wake = null, dropped = false, failures = 0

  const schedule = (delay) => {
    if (timer) return
    timer = t.setTimeout(run, Math.max(delay, lastRun + gap - now()))
  }
  // Bursts coalesce into the pending check; a check never starts less than `gap` after the last one.
  const trigger = () => {
    if (stopped || timer) return
    if (running) { rerun = true; return }
    retries = 1
    schedule(settle)
  }
  async function run() {
    timer = null
    if (stopped) return
    running = true
    lastRun = now()
    let found = false
    try { found = await check() } catch (error) { logger.error('release check failed', { err: error?.stack || String(error) }) }
    running = false
    if (stopped) return
    if (rerun) { rerun = false; retries = 1; schedule(settle) }
    else if (!found && retries > 0) { retries--; logger.info('release not visible yet, retrying', { inMs: retry }); schedule(retry) }
  }

  function handle(line) {
    let event
    try { event = JSON.parse(line) } catch { return }
    if (event?.event === 'open') {
      failures = 0
      logger.info('release stream connected')
      if (dropped) { dropped = false; trigger() }
    } else if (event?.event === 'message') {
      logger.info('release message received', { message: String(event.message ?? '').slice(0, 80) })
      trigger()
    }
  }

  async function connect() {
    const ctl = current = new AbortController()
    let dog = null
    const arm = () => { t.clearTimeout(dog); dog = t.setTimeout(() => { logger.warn('release stream silent, reconnecting'); ctl.abort() }, silence) }
    try {
      arm()
      const res = await fetch(url, { signal: ctl.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        arm()
        buffer += decoder.decode(value, { stream: true })
        for (let i; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) handle(buffer.slice(0, i))
      }
      if (!stopped) logger.warn('release stream ended')
    } catch (error) {
      if (!stopped) logger.warn('release stream dropped', { err: error?.message || String(error) })
    } finally {
      t.clearTimeout(dog)
    }
  }

  const sleep = (ms) => new Promise((resolve) => { wake = () => { t.clearTimeout(id); wake = null; resolve() }; const id = t.setTimeout(wake, ms) })

  async function loop() {
    while (!stopped) {
      await connect()
      if (stopped) return
      dropped = true
      const wait = Math.min(backoff.max, backoff.min * 2 ** failures++)
      logger.info('release stream reconnecting', { inMs: wait })
      await sleep(wait)
    }
  }

  return {
    start() {
      if (started) return
      started = true
      loop()
    },
    stop() {
      stopped = true
      t.clearTimeout(timer)
      timer = null
      current?.abort()
      wake?.()
    }
  }
}

module.exports = { createReleaseWatch, TOPIC_URL }
