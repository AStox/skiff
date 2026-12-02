'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createReleaseWatch } = require('../src/release-watch')

const flush = () => new Promise((resolve) => setImmediate(resolve))

function fakeTimers() {
  let time = 0, seq = 0
  const pending = new Map()
  return {
    now: () => time,
    timers: {
      setTimeout: (fn, ms) => { const id = ++seq; pending.set(id, { at: time + ms, fn }); return id },
      clearTimeout: (id) => { pending.delete(id) }
    },
    async advance(ms) {
      const end = time + ms
      for (;;) {
        await flush()
        const due = [...pending].filter(([, p]) => p.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        pending.delete(due[0])
        time = Math.max(time, due[1].at)
        due[1].fn()
      }
      time = end
      await flush()
    }
  }
}

// Each fetch call yields the next scripted stream; push() sends a chunk, end() closes it, fail() errors it.
function fakeNtfy() {
  const streams = []
  const fetch = async (url, { signal }) => {
    const queue = [], waiters = []
    let closed = null
    const s = { url, push: (text) => { const chunk = new TextEncoder().encode(text); const w = waiters.shift(); w ? w.resolve({ done: false, value: chunk }) : queue.push(chunk) }, end: () => { closed = { done: true }; waiters.splice(0).forEach((w) => w.resolve(closed)) }, fail: (error) => { closed = { error }; waiters.splice(0).forEach((w) => w.reject(error)) }, signal }
    streams.push(s)
    signal.addEventListener('abort', () => s.fail(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: () => {
            if (queue.length) return Promise.resolve({ done: false, value: queue.shift() })
            if (closed) return closed.error ? Promise.reject(closed.error) : Promise.resolve(closed)
            return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
          }
        })
      }
    }
  }
  return { fetch, streams }
}

const open = '{"id":"a","event":"open","topic":"t"}\n'
const message = (m = 'v1') => `{"id":"b","event":"message","topic":"t","message":"${m}"}\n`
const silent = { info() {}, warn() {}, error() {} }

function setup({ found = [true], ...options } = {}) {
  const clock = fakeTimers()
  const ntfy = fakeNtfy()
  const checks = []
  const results = [...found]
  const watch = createReleaseWatch({
    check: async () => { checks.push(clock.now()); return results.length > 1 ? results.shift() : results[0] },
    fetch: ntfy.fetch, timers: clock.timers, now: clock.now, logger: silent, ...options
  })
  return { clock, ntfy, checks, watch }
}

test('a message runs one check after the settle delay', async () => {
  const t = setup()
  t.watch.start()
  await t.clock.advance(0)
  t.ntfy.streams[0].push(open)
  await t.clock.advance(0)
  t.ntfy.streams[0].push('{"event":"keepalive"}\n')
  await t.clock.advance(1000)
  assert.deepEqual(t.checks, [])
  t.ntfy.streams[0].push(message())
  await t.clock.advance(4999)
  assert.deepEqual(t.checks, [])
  await t.clock.advance(1)
  assert.equal(t.checks.length, 1)
  await t.clock.advance(10 * 60e3)
  assert.equal(t.checks.length, 1, 'a found update needs no retry')
  t.watch.stop()
})

test('a message split across chunks and junk lines are handled', async () => {
  const t = setup()
  t.watch.start()
  await t.clock.advance(0)
  const m = message()
  t.ntfy.streams[0].push('not json\n' + m.slice(0, 20))
  await t.clock.advance(0)
  t.ntfy.streams[0].push(m.slice(20))
  await t.clock.advance(5000)
  assert.equal(t.checks.length, 1)
  t.watch.stop()
})

test('a burst of messages coalesces into one check', async () => {
  const t = setup()
  t.watch.start()
  await t.clock.advance(0)
  for (let i = 0; i < 50; i++) t.ntfy.streams[0].push(message(`m${i}`))
  await t.clock.advance(2000)
  for (let i = 0; i < 50; i++) t.ntfy.streams[0].push(message(`n${i}`))
  await t.clock.advance(60e3)
  assert.equal(t.checks.length, 1)
  t.watch.stop()
})

test('a flood across time starts checks at least one gap apart', async () => {
  const t = setup({ gap: 30e3 })
  t.watch.start()
  await t.clock.advance(0)
  for (let s = 0; s < 120; s++) { t.ntfy.streams[0].push(message()); await t.clock.advance(1000) }
  assert.ok(t.checks.length <= 4, `checks: ${t.checks}`)
  for (let i = 1; i < t.checks.length; i++) assert.ok(t.checks[i] - t.checks[i - 1] >= 30e3)
  t.watch.stop()
})

test('a check that finds nothing is retried once', async () => {
  const t = setup({ found: [false] })
  t.watch.start()
  await t.clock.advance(0)
  t.ntfy.streams[0].push(message())
  await t.clock.advance(5000)
  assert.equal(t.checks.length, 1)
  await t.clock.advance(59e3)
  assert.equal(t.checks.length, 1)
  await t.clock.advance(1000)
  assert.equal(t.checks.length, 2)
  await t.clock.advance(10 * 60e3)
  assert.equal(t.checks.length, 2)
  t.watch.stop()
})

test('a failing check does not stop the watcher', async () => {
  const clock = fakeTimers(), ntfy = fakeNtfy()
  let calls = 0
  const watch = createReleaseWatch({ check: async () => { calls++; throw new Error('boom') }, fetch: ntfy.fetch, timers: clock.timers, now: clock.now, logger: silent })
  watch.start()
  await clock.advance(0)
  ntfy.streams[0].push(message())
  await clock.advance(5000 + 60e3)
  assert.equal(calls, 2)
  ntfy.streams[0].push(message())
  await clock.advance(60e3)
  assert.equal(calls, 3)
  watch.stop()
})

test('a dropped stream reconnects with growing backoff and runs a catch-up check', async () => {
  const t = setup()
  t.watch.start()
  await t.clock.advance(0)
  t.ntfy.streams[0].push(open)
  await t.clock.advance(0)
  t.ntfy.streams[0].end()
  await t.clock.advance(1999)
  assert.equal(t.ntfy.streams.length, 1)
  await t.clock.advance(1)
  assert.equal(t.ntfy.streams.length, 2)
  assert.deepEqual(t.checks, [], 'no check until the new stream is open')
  t.ntfy.streams[1].fail(new Error('reset'))
  await t.clock.advance(3999)
  assert.equal(t.ntfy.streams.length, 2)
  await t.clock.advance(1)
  assert.equal(t.ntfy.streams.length, 3)
  t.ntfy.streams[2].push(open)
  await t.clock.advance(5000)
  assert.equal(t.checks.length, 1, 'one catch-up check after the reconnect')
  t.ntfy.streams[2].end()
  await t.clock.advance(2000)
  assert.equal(t.ntfy.streams.length, 4, 'backoff restarts after an open stream')
  t.watch.stop()
})

test('backoff stops growing at the maximum', async () => {
  const t = setup({ backoff: { min: 1000, max: 4000 } })
  t.watch.start()
  await t.clock.advance(0)
  const waits = []
  for (let i = 0; i < 5; i++) {
    const n = t.ntfy.streams.length
    t.ntfy.streams[n - 1].end()
    let waited = 0
    while (t.ntfy.streams.length === n) { await t.clock.advance(500); waited += 500 }
    waits.push(waited)
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 4000, 4000])
  t.watch.stop()
})

test('silence aborts the stream and reconnects with a catch-up check', async () => {
  const t = setup()
  t.watch.start()
  await t.clock.advance(0)
  t.ntfy.streams[0].push(open)
  await t.clock.advance(0)
  for (let i = 0; i < 4; i++) { await t.clock.advance(45e3); t.ntfy.streams[0].push('{"event":"keepalive"}\n') }
  assert.equal(t.ntfy.streams.length, 1, 'keepalives hold the watchdog off')
  assert.equal(t.ntfy.streams[0].signal.aborted, false)
  await t.clock.advance(119e3)
  assert.equal(t.ntfy.streams[0].signal.aborted, false)
  await t.clock.advance(1000)
  assert.equal(t.ntfy.streams[0].signal.aborted, true)
  await t.clock.advance(2000)
  assert.equal(t.ntfy.streams.length, 2)
  t.ntfy.streams[1].push(open)
  await t.clock.advance(5000)
  assert.equal(t.checks.length, 1)
  t.watch.stop()
})

test('a failed connect is retried and stop ends everything', async () => {
  const clock = fakeTimers()
  let attempts = 0
  const watch = createReleaseWatch({ check: async () => true, fetch: async () => { attempts++; return { ok: false, status: 503 } }, timers: clock.timers, now: clock.now, logger: silent })
  watch.start()
  await clock.advance(2000)
  assert.equal(attempts, 2)
  watch.stop()
  await clock.advance(10 * 60e3)
  assert.equal(attempts, 2)
})
