'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')
const { expect } = require('./fixtures')
const { writeArc } = require('./arc-fixture')

// Playwright's debugger connection keeps a hidden page rendering by itself, so a check of background rendering runs a second Skiff with nothing attached
// and drives it over the command API only. `run(rpc)` gets that Skiff's rpc; the Skiff and its profile are gone when it returns. extraEnv is added to its environment.
async function withStandaloneSkiff(skiff, run, extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-visual-'))
  const home = path.join(root, 'home')
  const data = path.join(root, 'data')
  for (const dir of [home, data, path.join(home, 'app-data')]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(root, '.skiff-visual-fixture'), 'owned by this test')
  writeArc(home, skiff.origin)
  const port = new URL(skiff.origin).port
  const env = { ...process.env, HOME: home, USERPROFILE: home, SKIFF_DATA: data, SKIFF_VISUAL_ROOT: root, SKIFF_VISUAL_PORT: port, SKIFF_VISUAL_CONSENT: '0', SKIFF_VISUAL_THEME: 'light', SKIFF_VISUAL_EXTENSIONS: '0', SKIFF_BUILTIN_EXTENSIONS: '[]', XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'), ...extraEnv }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(require('electron'), [path.join(__dirname, 'electron-entry.js'), '--force-device-scale-factor=1'], { env, detached: true, stdio: 'ignore' })
  const exited = new Promise((resolve) => child.once('exit', resolve))
  try {
    const file = path.join(data, 'api.json')
    await expect.poll(() => fs.existsSync(file) && fs.statSync(file).size > 0, { timeout: 20_000 }).toBe(true)
    const api = JSON.parse(fs.readFileSync(file, 'utf8'))
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: api.port, path: '/rpc', method: 'POST', headers: { Authorization: `Bearer ${api.token}` } }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const out = JSON.parse(Buffer.concat(chunks))
          if (out.ok) resolve(out.result)
          else reject(Object.assign(new Error(out.error.message), out.error))
        })
      })
      req.on('error', reject)
      req.end(JSON.stringify({ method, params }))
    })
    await expect.poll(() => rpc('state.get').then((s) => s.spaces.length).catch(() => 0)).toBeGreaterThan(0)
    return await run(rpc)
  } finally {
    try { process.kill(-child.pid, 'SIGTERM') } catch {}
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 5000)
    await exited
    clearTimeout(timer)
    fs.rmSync(root, { recursive: true, force: true })
  }
}

module.exports = { withStandaloneSkiff }
