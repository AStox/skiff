'use strict'
const { test, expect, openImport, next, wheel, settleGesture, dragTo, barReady, openInBar } = require('./fixtures')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

const ids = (state) => state.spaces.map((space) => space.id)
const nativeUa = /^(?!.*Electron\/).* Skiff\/\S+/
const dot = (card, id) => card.locator(`.dot[data-space-id="${id}"]`)
async function seedSpaces(skiff) {
  const first = (await skiff.state()).spaces[0]
  const second = await skiff.rpc('spaces.create', { name: 'Work', color: '#2f9e5b' })
  const third = await skiff.rpc('spaces.create', { name: 'Reading', color: '#7c5ce0' })
  return [first.id, second.id, third.id]
}
// A file can load and report a size and still draw nothing, so read the pixels.
const rendered = (image) => expect.poll(() => image.evaluate(async (img) => {
  await img.decode()
  const context = document.createElement('canvas').getContext('2d')
  context.drawImage(img, 0, 0)
  return context.getImageData(0, 0, 300, 150).data.some(Boolean)
}).catch(() => false)).toBe(true)
// One trackpad flick: finger travel, then momentum that only decays. Real elapsed time between events is intentional.
const FLICK = [14, 34, 40, 34, 28, 22, 17, 13, 10, 8, 6, 4, 3, 2]
async function flick(card, deltas = FLICK) {
  for (const delta of deltas) {
    await card.mouse.wheel(delta, 0)
    await card.waitForTimeout(16)
  }
}

test('a profile is native unless opted out, and the opt-out applies only after restart', async ({ skiff }) => {
  test.setTimeout(90_000)
  const identify = async (tab) => {
    await skiff.rpc('tabs.activate', { id: tab.id })
    const route = new URL(tab.url).pathname
    const page = await skiff.page(route)
    await expect(page.getByRole('heading', { name: 'Local fixture page' })).toBeVisible()
    const observed = await page.evaluate(() => ({ userAgent: navigator.userAgent, hints: navigator.userAgentData?.toJSON(), cookie: document.cookie }))
    await expect.poll(() => skiff.identities.get(route)?.userAgent).toBe(observed.userAgent)
    const preferences = await skiff.app.evaluate(({ webContents }, url) => {
      const wc = webContents.getAllWebContents().find((item) => item.getURL() === url)
      const { sandbox, contextIsolation, nodeIntegration } = wc.getLastWebPreferences()
      return { sandbox, contextIsolation, nodeIntegration, userAgent: wc.getUserAgent() }
    }, tab.url)
    expect(preferences).toEqual({ sandbox: true, contextIsolation: true, nodeIntegration: false, userAgent: observed.userAgent })
    return { ...observed, wire: skiff.identities.get(route), page }
  }
  const home = (await skiff.state()).spaces[0]
  const normal = await skiff.rpc('tabs.create', { url: skiff.origin + '/identity/default', spaceId: home.id })
  const baseline = await identify(normal)
  expect(baseline.userAgent).toMatch(nativeUa)
  const compatibleUA = baseline.userAgent.replace(/ Skiff\/\S+/, '')
  await baseline.page.evaluate(() => { document.cookie = 'identity=default-profile; Max-Age=3600; Path=/' })
  const preview = await skiff.rpc('import.arc.preview')
  await skiff.rpc('import.arc', { profileIds: preview.profiles.map((profile) => profile.id), categories: { tabs: true, openTabs: false, passwords: false, logins: false }, keepSpaces: false })
  const profiles = (await skiff.state()).spaces.filter((space) => space.sessionPartition?.startsWith('persist:arc-'))
  expect(profiles.length).toBeGreaterThanOrEqual(2)
  const [first, second] = profiles
  await skiff.rpc('settings.set', { browserIdentity: { [first.sessionPartition]: 'compatible' } })
  // Even a session first opened after the setting change uses the startup map.
  const opted = await skiff.rpc('tabs.create', { url: skiff.origin + '/identity/opted', spaceId: first.id })
  const pending = await identify(opted)
  expect(pending.userAgent).toBe(baseline.userAgent)
  expect(pending.cookie).toBe('')
  await pending.page.evaluate(() => { document.cookie = 'identity=opted-profile; Max-Age=3600; Path=/' })
  expect((await identify(normal)).userAgent).toBe(baseline.userAgent)

  await skiff.restart()
  const compatible = await identify(opted)
  expect(compatible.userAgent).toBe(compatibleUA)
  expect(compatible.hints).toEqual(baseline.hints)
  expect(compatible.wire.clientHints).toBe(baseline.wire.clientHints)
  expect(compatible.wire.platform).toBe(baseline.wire.platform)
  expect(compatible.cookie).toBe('identity=opted-profile')
  const unchanged = await identify(normal)
  expect(unchanged.userAgent).toBe(baseline.userAgent)
  expect(unchanged.cookie).toBe('identity=default-profile')
  expect((await skiff.state()).settings.browserIdentity[first.sessionPartition]).toBe('compatible')

  // A popup keeps its opener's session; a move joins the new space's profile (and its identity), and archive/restore then keep that session.
  await skiff.rpc('tabs.activate', { id: opted.id })
  await compatible.page.getByRole('link', { name: 'Open in new tab' }).click()
  let child
  await expect.poll(async () => Boolean(child = (await skiff.state()).tabs.find((tab) => tab.url === skiff.origin + '/next/identity/opted'))).toBe(true)
  expect(child.sessionPartition).toBe(first.sessionPartition)
  expect((await identify(child)).userAgent).toBe(compatibleUA)
  await skiff.rpc('tabs.move', { id: child.id, spaceId: home.id })
  await skiff.rpc('tabs.close', { id: child.id })
  const restored = await skiff.rpc('archive.restore', { id: child.id })
  expect(restored.sessionPartition).toBe(home.sessionPartition)
  expect((await identify(restored)).userAgent).toBe(baseline.userAgent)

  await skiff.rpc('settings.set', { browserIdentity: { [first.sessionPartition]: 'native', [second.sessionPartition]: 'compatible' } })
  expect((await identify(opted)).userAgent).toBe(compatibleUA)
  const sameSession = await skiff.rpc('tabs.create', { url: skiff.origin + '/identity/same-session', spaceId: first.id })
  expect((await identify(sameSession)).userAgent).toBe(compatibleUA)
  const laterSession = await skiff.rpc('tabs.create', { url: skiff.origin + '/identity/later-session', spaceId: second.id })
  const later = await identify(laterSession)
  expect(later.userAgent).toBe(baseline.userAgent)
  expect(later.cookie).toBe('')
  expect((await identify(normal)).userAgent).toBe(baseline.userAgent)

  await skiff.restart()
  const reverted = await identify(opted)
  expect(reverted.userAgent).toBe(baseline.userAgent)
  expect(reverted.cookie).toBe('identity=opted-profile')
  expect((await identify(laterSession)).userAgent).toBe(compatibleUA)
  expect((await identify(normal)).userAgent).toBe(baseline.userAgent)
})

test.describe('client hints, permissions and service worker identity', () => {
  test.use({ fixtureOptions: { extensions: true } })
  test('client hints, Accept-CH, default permission states and service worker user agent match a normal Chromium browser', async ({ skiff }) => {
    test.setTimeout(90_000)
    const home = (await skiff.state()).spaces[0]
    expect(await skiff.rpc('extensions.list')).toEqual([])
    const tab = await skiff.rpc('tabs.create', { url: skiff.origin + '/identity/accept-ch', spaceId: home.id })
    await skiff.rpc('tabs.activate', { id: tab.id })
    const page = await skiff.page('/identity/accept-ch')
    await expect(page.getByRole('heading', { name: 'Local fixture page' })).toBeVisible()
    const hints = await page.evaluate(() => navigator.userAgentData?.toJSON())
    expect(hints.brands.map((b) => b.brand)).toContain('Google Chrome')
    await expect.poll(() => skiff.identities.get('/identity/accept-ch')?.clientHints).toContain('"Chromium"')
    expect(skiff.identities.get('/identity/accept-ch')?.clientHints).toContain('"Google Chrome"')
    expect(skiff.identities.get('/identity/accept-ch')?.mobile).toBe('?0')
    expect(skiff.identities.get('/identity/accept-ch')?.platform).toBe(`"${hints.platform}"`)

    await skiff.rpc('tabs.navigate', { id: tab.id, url: skiff.origin + '/identity/after-ch' })
    await expect(page.getByRole('heading', { name: 'Local fixture page' })).toBeVisible()
    await expect.poll(() => skiff.identities.get('/identity/after-ch')?.fullVersionList).toContain('"Chromium"')
    expect(skiff.identities.get('/identity/after-ch')?.fullVersionList).toContain('"Google Chrome"')
    expect(await page.evaluate(() => Boolean(window.chrome?.app && typeof window.chrome?.csi === 'function' && typeof window.chrome?.loadTimes === 'function'))).toBe(true)

    const probe = await page.evaluate(async () => {
      const query = async (name) => (await navigator.permissions.query({ name })).state
      const reg = await navigator.serviceWorker.register('/identity/sw.js', { scope: '/identity/' })
      await navigator.serviceWorker.ready
      const swUA = await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener('message', (e) => resolve(e.data), { once: true })
        ;(reg.active || navigator.serviceWorker.controller).postMessage('ua')
      })
      return {
        ua: navigator.userAgent,
        swUA,
        notificationPermission: Notification.permission,
        notifications: await query('notifications'),
        geolocation: await query('geolocation'),
        camera: await query('camera'),
        microphone: await query('microphone'),
        backgroundSync: await query('background-sync'),
        accelerometer: await query('accelerometer'),
        storageAccess: await query('storage-access'),
        screenWakeLock: await query('screen-wake-lock'),
        paymentHandler: await query('payment-handler'),
        periodicBackgroundSync: await query('periodic-background-sync')
      }
    })
    expect(probe.swUA).toBe(probe.ua)
    expect(probe.notificationPermission).toBe('default')
    expect(probe.notifications).toBe('prompt')
    expect(probe.geolocation).toBe('prompt')
    expect(probe.camera).toBe('prompt')
    expect(probe.microphone).toBe('prompt')
    expect(probe.backgroundSync).toBe('granted')
    expect(probe.accelerometer).toBe('granted')
    expect(probe.storageAccess).toBe('granted')
    expect(probe.screenWakeLock).toBe('granted')
    expect(probe.paymentHandler).toBe('granted')
    expect(probe.periodicBackgroundSync).toBe('denied')

    await skiff.rpc('permissions.set', { partition: tab.sessionPartition, origin: skiff.origin, permission: 'notifications', decision: 'block', lifetime: 'session' })
    const blocked = await page.evaluate(async () => ({
      notificationPermission: Notification.permission,
      notifications: (await navigator.permissions.query({ name: 'notifications' })).state
    }))
    expect(blocked).toEqual({ notificationPermission: 'denied', notifications: 'denied' })
  })
})

test('everyday browser basics: mute, duplicate, view-source, background links, persistent-storage and window.prompt', async ({ skiff }) => {
  test.setTimeout(90_000)
  const home = (await skiff.state()).spaces[0]
  const tab = await skiff.rpc('tabs.create', { url: skiff.origin + '/basics/one', spaceId: home.id })
  await skiff.rpc('tabs.activate', { id: tab.id })
  const page = await skiff.page('/basics/one')
  await expect(page.getByRole('heading', { name: 'Local fixture page' })).toBeVisible()

  // persistent-storage permission is granted automatically.
  expect(await page.evaluate(async () => (await navigator.permissions.query({ name: 'persistent-storage' })).state)).toBe('granted')

  // tabs.mute toggles audio mute on the live webContents and reports it in state.
  expect(await skiff.rpc('tabs.mute', { id: tab.id })).toEqual({ id: tab.id, muted: true })
  await expect.poll(async () => (await skiff.state()).tabs.find((t) => t.id === tab.id)?.muted).toBe(true)
  expect(await skiff.app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find((w) => w.getURL() === url)?.isAudioMuted(), tab.url)).toBe(true)
  expect(await skiff.rpc('tabs.mute', { id: tab.id, muted: false })).toEqual({ id: tab.id, muted: false })

  // Ctrl+click (Linux) / Meta+click (macOS) opens a link in the background without stealing focus.
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const beforeCount = (await skiff.state()).tabs.length
  await page.getByRole('link', { name: 'Open in new tab' }).click({ modifiers: [mod] })
  await expect.poll(async () => (await skiff.state()).tabs.length).toBe(beforeCount + 1)
  expect((await skiff.state()).activeTabBySpace[home.id]).toBe(tab.id)

  // tabs.duplicate opens a copy in the same space and profile.
  const dup = await skiff.rpc('tabs.duplicate', { id: tab.id })
  expect(dup.url).toBe(tab.url)
  expect(dup.spaceId).toBe(tab.spaceId)
  expect(dup.sessionPartition).toBe(tab.sessionPartition)

  // tabs.viewSource opens a view-source tab showing the raw HTML source.
  const src = await skiff.rpc('tabs.viewSource', { id: tab.id })
  expect(src.url).toBe(`view-source:${tab.url}`)
  await expect.poll(() => skiff.app.evaluate(async ({ webContents }, url) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)
    return wc && !wc.isLoading() ? wc.executeJavaScript('document.body.innerText').catch(() => '') : ''
  }, src.url)).toContain('<h1>Local fixture page</h1>')

  // window.prompt opens Skiff's modal and returns the submitted value.
  await skiff.rpc('tabs.activate', { id: tab.id })
  const answer = page.evaluate(() => window.prompt('Enter code', 'init'))
  const promptWin = await skiff.app.waitForEvent('window', { predicate: (w) => w.url().includes('js-prompt.html') })
  await expect(promptWin.locator('#message')).toHaveText('Enter code')
  await promptWin.locator('#input').fill('42')
  await promptWin.locator('#input').press('Enter').catch(() => {})
  expect(await answer).toBe('42')
})

test('a compatible tab stays pinned through navigation and restart in a native profile', async ({ skiff }) => {
  test.setTimeout(120_000)
  const home = (await skiff.state()).spaces[0]
  const inspect = async (tab, route) => {
    await skiff.rpc('tabs.activate', { id: tab.id })
    const page = await skiff.page(route)
    await expect(page.locator('h1')).toHaveText('Local fixture page')
    const userAgent = await page.evaluate(() => navigator.userAgent)
    await expect.poll(() => skiff.identities.get(route)?.userAgent).toBe(userAgent)
    return { page, userAgent }
  }
  const native = await skiff.rpc('tabs.create', { url: `${skiff.origin}/identity/native`, spaceId: home.id })
  const nativePage = await inspect(native, '/identity/native')
  expect(nativePage.userAgent).toMatch(nativeUa)
  await nativePage.page.evaluate(() => { document.cookie = 'shared-profile=main; Path=/' })

  const compatible = await skiff.rpc('tabs.create', { url: `${skiff.origin}/identity/before`, spaceId: home.id })
  await inspect(compatible, '/identity/before')
  await skiff.rpc('tabs.navigate', { id: compatible.id, url: `${skiff.origin}/identity/start`, browserIdentity: 'compatible' })
  let tabPage = await skiff.page('/identity/start')
  await expect(tabPage.locator('h1')).toHaveText('Local fixture page')
  const compatibleUA = await tabPage.evaluate(() => navigator.userAgent)
  expect(compatibleUA).not.toMatch(/ (Skiff|Electron)\//)
  expect(await tabPage.evaluate(() => document.cookie)).toContain('shared-profile=main')
  expect((await skiff.state()).tabs.find((tab) => tab.id === compatible.id)).toMatchObject({
    sessionPartition: 'persist:main',
    browserIdentity: 'compatible'
  })
  await expect.poll(() => skiff.identities.get('/identity/start')?.userAgent).toBe(compatibleUA)

  await tabPage.getByRole('link', { name: 'Continue reading' }).click()
  await expect(tabPage).toHaveURL(`${skiff.origin}/second`)
  await expect.poll(() => skiff.identities.get('/second')?.userAgent).toBe(compatibleUA)
  await skiff.rpc('tabs.back', { id: compatible.id })
  await expect(tabPage).toHaveURL(`${skiff.origin}/identity/start`)
  expect(await tabPage.evaluate(() => navigator.userAgent)).toBe(compatibleUA)
  await skiff.rpc('tabs.forward', { id: compatible.id })
  await expect(tabPage).toHaveURL(`${skiff.origin}/second`)
  await skiff.rpc('tabs.reload', { id: compatible.id })
  await expect(tabPage).toHaveTitle('Second fixture')
  await expect.poll(() => skiff.identities.get('/second')?.userAgent).toBe(compatibleUA)

  await skiff.rpc('tabs.navigate', { id: compatible.id, url: `${skiff.origin}/identity/redirect` })
  await expect.poll(async () => (await skiff.state()).tabs.find((tab) => tab.id === compatible.id).url).toBe(`${skiff.origin}/identity/target`)
  tabPage = await skiff.page('/identity/target')
  await expect(tabPage.locator('h1')).toHaveText('Local fixture page')
  await expect.poll(() => skiff.identities.get('/identity/redirect')?.userAgent).toBe(compatibleUA)
  await expect.poll(() => skiff.identities.get('/identity/target')?.userAgent).toBe(compatibleUA)

  await tabPage.getByRole('link', { name: 'Open in new tab' }).click()
  let popup
  await expect.poll(async () => Boolean(popup = (await skiff.state()).tabs.find((tab) => tab.url === `${skiff.origin}/next/identity/target`))).toBe(true)
  expect(popup.sessionPartition).toBe('persist:main')
  expect(Object.hasOwn(popup, 'browserIdentity')).toBe(false)
  const popupPage = await inspect(popup, '/next/identity/target')
  expect(popupPage.userAgent).toBe(nativePage.userAgent)

  await skiff.restart()
  const restoredCompatible = (await skiff.state()).tabs.find((tab) => tab.id === compatible.id)
  const restoredNative = (await skiff.state()).tabs.find((tab) => tab.id === native.id)
  expect(restoredCompatible.browserIdentity).toBe('compatible')
  expect(Object.hasOwn(restoredNative, 'browserIdentity')).toBe(false)
  expect((await skiff.state()).settings.browserIdentity).toEqual({})
  expect((await inspect(restoredCompatible, '/identity/target')).userAgent).toBe(compatibleUA)
  expect((await inspect(restoredNative, '/identity/native')).userAgent).toBe(nativePage.userAgent)
  expect((await inspect(popup, '/next/identity/target')).userAgent).toBe(nativePage.userAgent)
  await skiff.rpc('tabs.navigate', { id: restoredCompatible.id, url: `${skiff.origin}/identity/reset`, browserIdentity: null })
  await skiff.rpc('tabs.activate', { id: restoredCompatible.id })
  const reset = await skiff.page('/identity/reset')
  await expect(reset.locator('h1')).toHaveText('Local fixture page')
  expect(await reset.evaluate(() => navigator.userAgent)).toBe(nativePage.userAgent)
  expect((await skiff.state()).tabs.find((tab) => tab.id === compatible.id).browserIdentity).toBe(null)
})

test('a native tab or popup sent to Google\'s not-supported page reloads as compatible', async ({ skiff }) => {
  test.setTimeout(120_000)
  const home = (await skiff.state()).spaces[0]
  const tabOf = async (id) => (await skiff.state()).tabs.find((tab) => tab.id === id)
  const other = await skiff.rpc('tabs.create', { url: `${skiff.origin}/identity/other`, spaceId: home.id })
  const otherPage = await skiff.page('/identity/other')
  await expect(otherPage.locator('h1')).toHaveText('Local fixture page')
  expect(await otherPage.evaluate(() => navigator.userAgent)).toMatch(nativeUa)

  const at = (url) => async () => skiff.app.context().pages().find((p) => p.url() === url)
  const pageAt = async (url) => { await expect.poll(at(url)).toBeTruthy(); return at(url)() }
  const legacy = `${skiff.origin}/google/tab/chooser?legacy=1`
  const chooser = `${skiff.origin}/google/tab/chooser`

  const tab = await skiff.rpc('tabs.create', { url: `${skiff.origin}/google/tab`, spaceId: home.id })
  await skiff.rpc('tabs.activate', { id: tab.id })
  const first = await pageAt(legacy)
  expect(await first.evaluate(() => navigator.userAgent)).toMatch(nativeUa)
  await first.click('#pick')
  const page = await pageAt(chooser)
  expect(await page.evaluate(() => navigator.userAgent)).not.toMatch(/ (Skiff|Electron)\//)
  await expect.poll(async () => (await tabOf(tab.id)).browserIdentity).toBe('compatible')
  await page.click('#pick')
  await expect((await pageAt(`${skiff.origin}/google/tab/consent`)).locator('h1')).toHaveText('Consent')
  expect(Object.hasOwn(await tabOf(other.id), 'browserIdentity')).toBe(false)

  await skiff.rpc('tabs.activate', { id: other.id })
  const opened = otherPage.context().waitForEvent('page')
  await otherPage.evaluate((url) => { window.open(url, 'google-popup', 'width=500,height=600') }, `${skiff.origin}/google/popup`)
  const popup = await opened
  await expect.poll(() => popup.url()).toBe(`${skiff.origin}/google/popup/chooser`)
  // The popup's first request goes out as compatible here although getUserAgent reports native; pin that identity and enter again.
  await skiff.app.evaluate(({ webContents }, [url, entry]) => { const wc = webContents.getAllWebContents().find((w) => w.getURL() === url); wc.setUserAgent(wc.getUserAgent()); wc.loadURL(entry) }, [popup.url(), `${skiff.origin}/google/popup`])
  await expect.poll(() => popup.url()).toBe(`${skiff.origin}/google/popup/chooser?legacy=1`)
  expect(await popup.evaluate(() => navigator.userAgent)).toMatch(nativeUa)
  await popup.click('#pick')
  await expect.poll(() => popup.url()).toBe(`${skiff.origin}/google/popup/chooser`)
  expect(await popup.evaluate(() => navigator.userAgent)).not.toMatch(/ (Skiff|Electron)\//)
  await popup.click('#pick')
  await expect(popup.locator('h1')).toHaveText('Consent')
  expect(await popup.evaluate(() => Boolean(window.opener))).toBe(true)
  expect(await otherPage.evaluate(() => navigator.userAgent)).toMatch(nativeUa)
})

test('a listed site loads as compatible and every other address as native, within one tab', async ({ skiff }) => {
  test.setTimeout(120_000)
  const home = (await skiff.state()).spaces[0]
  const listed = skiff.listedOrigin
  let compatibleUA
  const at = (url) => () => skiff.app.context().pages().find((p) => p.url() === url)
  // The page and the server must agree on the user agent a path was fetched with; each step uses a path of its own.
  const seen = async (url, expected) => {
    await expect.poll(at(url)).toBeTruthy()
    const page = at(url)()
    await expect(page.locator('h1')).toHaveText('Local fixture page')
    const userAgent = await page.evaluate(() => navigator.userAgent)
    if (expected === 'native') expect(userAgent).toMatch(nativeUa)
    else expect(userAgent).toBe(compatibleUA)
    await expect.poll(() => skiff.identities.get(url.replace(/^http:\/\/[^/]+/, ''))?.userAgent).toBe(userAgent)
    return page
  }
  const tabOf = async (id) => (await skiff.state()).tabs.find((tab) => tab.id === id)
  const tab = await skiff.rpc('tabs.create', { url: `${skiff.origin}/site/a-plain`, spaceId: home.id })
  await skiff.rpc('tabs.activate', { id: tab.id })
  let page = await seen(`${skiff.origin}/site/a-plain`, 'native')
  compatibleUA = (await page.evaluate(() => navigator.userAgent)).replace(/ Skiff\/\S+/, '')

  // tabs.navigate, a script in the page and a server redirect each cross from one kind of host to the other and back.
  await skiff.rpc('tabs.navigate', { id: tab.id, url: `${listed}/site/b-listed` })
  page = await seen(`${listed}/site/b-listed`, 'compatible')
  await page.evaluate((url) => { location.href = url }, `${skiff.origin}/site/c-plain`)
  page = await seen(`${skiff.origin}/site/c-plain`, 'native')
  await page.evaluate((url) => { location.href = url }, `${listed}/site/d-listed`)
  page = await seen(`${listed}/site/d-listed`, 'compatible')
  skiff.identities.delete('/site/d-listed')
  await skiff.rpc('tabs.reload', { id: tab.id })
  await expect.poll(() => skiff.identities.get('/site/d-listed')?.userAgent).toBe(compatibleUA)

  const hop = (from, to) => `${from}/identity/hop?to=${encodeURIComponent(to)}`
  await skiff.rpc('tabs.navigate', { id: tab.id, url: hop(listed, `${skiff.origin}/site/e-plain`) })
  await seen(`${skiff.origin}/site/e-plain`, 'native')
  expect(skiff.identities.get(`/identity/hop?to=${encodeURIComponent(`${skiff.origin}/site/e-plain`)}`).userAgent).toBe(compatibleUA)
  await skiff.rpc('tabs.navigate', { id: tab.id, url: hop(skiff.origin, `${listed}/site/f-listed`) })
  await seen(`${listed}/site/f-listed`, 'compatible')
  expect(skiff.identities.get(`/identity/hop?to=${encodeURIComponent(`${listed}/site/f-listed`)}`).userAgent).toMatch(nativeUa)
  expect(Object.hasOwn(await tabOf(tab.id), 'browserIdentity')).toBe(false)

  // A step through history lands on each entry with its own user agent, not the one the page just left set.
  const userAgentAt = (url) => expect.poll(() => at(url)()?.evaluate(() => navigator.userAgent).catch(() => null))
  await skiff.rpc('tabs.back', { id: tab.id })
  await userAgentAt(`${skiff.origin}/site/e-plain`).toMatch(nativeUa)
  await skiff.rpc('tabs.back', { id: tab.id })
  await userAgentAt(`${listed}/site/d-listed`).toBe(compatibleUA)
  await skiff.rpc('tabs.forward', { id: tab.id })
  await userAgentAt(`${skiff.origin}/site/e-plain`).toMatch(nativeUa)
  await skiff.rpc('tabs.forward', { id: tab.id })
  await userAgentAt(`${listed}/site/f-listed`).toBe(compatibleUA)

  // The list outranks the tab's own choice, which still holds everywhere else.
  await skiff.rpc('tabs.navigate', { id: tab.id, url: `${listed}/site/g-listed`, browserIdentity: 'native' })
  await seen(`${listed}/site/g-listed`, 'compatible')
  await skiff.rpc('tabs.navigate', { id: tab.id, url: `${skiff.origin}/site/h-plain` })
  await seen(`${skiff.origin}/site/h-plain`, 'native')
  expect((await tabOf(tab.id)).browserIdentity).toBe('native')
  await skiff.rpc('tabs.navigate', { id: tab.id, url: `${skiff.origin}/site/i-plain`, browserIdentity: 'compatible' })
  await seen(`${skiff.origin}/site/i-plain`, 'compatible')

  // A tab that starts on a listed host is loaded as compatible from its first request.
  const fresh = await skiff.rpc('tabs.create', { url: `${listed}/site/j-listed`, spaceId: home.id })
  await skiff.rpc('tabs.activate', { id: fresh.id })
  await seen(`${listed}/site/j-listed`, 'compatible')
  expect(Object.hasOwn(await tabOf(fresh.id), 'browserIdentity')).toBe(false)
})

test('space drag in both directions, keyboard order and restart preserve identity', async ({ skiff }) => {
  const [a, b, c] = await seedSpaces(skiff)
  const tab = await skiff.rpc('tabs.create', { url: `${skiff.origin}/reading`, spaceId: b })
  const before = await skiff.state()
  const card = await skiff.card()
  await dot(card, a).dragTo(dot(card, c), { targetPosition: { x: 20, y: 12 } })
  await expect.poll(async () => ids(await skiff.state())).toEqual([b, c, a])
  await dot(card, a).dragTo(dot(card, b), { targetPosition: { x: 2, y: 12 } })
  await expect.poll(async () => ids(await skiff.state())).toEqual([a, b, c])
  await dot(card, b).focus()
  await card.keyboard.press('Alt+Shift+ArrowRight')
  await expect.poll(async () => ids(await skiff.state())).toEqual([a, c, b])
  await expect(dot(card, b)).toBeFocused()
  await card.keyboard.press('Alt+Shift+ArrowLeft')
  await expect.poll(async () => ids(await skiff.state())).toEqual([a, b, c])
  await card.keyboard.press('Alt+Shift+ArrowLeft')
  await expect.poll(async () => ids(await skiff.state())).toEqual([b, a, c])
  const changed = await skiff.state()
  expect(changed.activeSpaceId).toBe(b)
  expect(changed.activeTabBySpace[b]).toBe(tab.id)
  expect(changed.tabs.map(({ id, spaceId, sessionPartition }) => ({ id, spaceId, sessionPartition }))).toEqual(before.tabs.map(({ id, spaceId, sessionPartition }) => ({ id, spaceId, sessionPartition })))
  await skiff.restart()
  const saved = await skiff.state()
  expect(ids(saved)).toEqual([b, a, c])
  expect(saved.activeSpaceId).toBe(b)
  expect(saved.activeTabBySpace[b]).toBe(tab.id)
  expect(saved.tabs.find((item) => item.id === tab.id).sessionPartition).toBe(tab.sessionPartition)
})

test('directional swipes follow each flick once through its momentum, reject noise and modifiers, and guard modals', async ({ skiff }) => {
  const [a, b, c] = await seedSpaces(skiff)
  const active = () => skiff.state().then((state) => state.activeSpaceId)
  const card = await skiff.card()
  await card.locator('#chips').hover()
  await flick(card)
  await settleGesture(card)
  expect(await active(), 'One flick and its momentum move one space').toBe(b)
  await wheel(card, -40, 0)
  await expect.poll(active).toBe(a)
  await settleGesture(card)
  await flick(card)
  await flick(card)
  await settleGesture(card)
  expect(await active(), 'Flicks with no pause between them are one gesture and move one space').toBe(b)
  await flick(card)
  await settleGesture(card)
  expect(await active(), 'A flick after a pause moves again').toBe(c)
  await wheel(card, -140, 0, '#list')
  await expect.poll(active).toBe(b)
  await settleGesture(card)
  for (const [dx, dy] of [[0, 140], [100, 120], [20, 0]]) {
    await wheel(card, dx, dy)
    await settleGesture(card)
    expect(await active()).toBe(b)
  }
  for (const key of ['Control', 'Meta', 'Alt', 'Shift']) {
    await card.keyboard.down(key)
    try { await wheel(card, 140, 0) } finally { await card.keyboard.up(key) }
    await settleGesture(card)
    expect(await active()).toBe(b)
  }
  await card.locator('#new-tab').click()
  const bar = await barReady(skiff)
  await bar.locator('#palette-input').hover()
  await bar.mouse.wheel(140, 0)
  await expect.poll(active, 'A swipe over the bar switches spaces').toBe(c)
  await settleGesture(bar)
  await bar.keyboard.type('zz')
  await expect(bar.locator('#palette-results')).toBeVisible()
  await bar.locator('#palette-results').hover()
  await bar.mouse.wheel(-140, 0)
  await expect.poll(active, 'A swipe over the typed rows switches spaces').toBe(b)
  await settleGesture(bar)
  await expect(bar.locator('#palette-input')).toBeFocused()
  await expect(bar.locator('#palette-input')).toHaveValue('zz')
  await expect(bar.locator('#palette-results')).toBeVisible()
  await bar.keyboard.press('Escape')
  await expect.poll(() => skiff.barOpen()).toBe(false)
  await openImport(skiff)
  await wheel(card, 140, 0, '#arc-content')
  await settleGesture(card)
  expect(await active()).toBe(b)
  await card.locator('#arc-cancel').click()
  await card.locator('#settings-page-space').click()
  await card.locator('#delete-space').click()
  await wheel(card, 140, 0, '#confirm-box')
  await settleGesture(card)
  expect(await active()).toBe(b)
  await card.locator('#confirm-cancel').click()
  const slide = await card.evaluate(async (id) => {
    const list = document.getElementById('list')
    await window.skiff.call('spaces.activate', { id })
    for (let frame = 0; frame < 30 && !list.getAnimations().length; frame++) await new Promise(requestAnimationFrame)
    return list.getAnimations().map((animation) => animation.effect.getTiming().duration)
  }, c)
  expect(slide, 'A space change slides the list in briefly').toEqual([130])
})

test('real page navigation and scrolling, new tabs and archive', async ({ skiff }) => {
  await seedSpaces(skiff)
  await skiff.card()
  await openInBar(skiff, `${skiff.origin}/first`)
  const page = await skiff.page()
  await expect(page.getByRole('heading', { name: 'Local fixture page' })).toBeVisible()
  await page.getByRole('link', { name: 'Continue reading' }).click()
  await expect.poll(async () => (await skiff.state()).tabs[0].url).toBe(`${skiff.origin}/second`)
  await (await skiff.card()).locator('#back').click()
  await expect(page).toHaveURL(`${skiff.origin}/first`)
  await (await skiff.card()).locator('#forward').click()
  await expect(page).toHaveURL(`${skiff.origin}/second`)
  const active = (await skiff.state()).activeSpaceId
  await page.locator('main').hover({ position: { x: 60, y: 100 } })
  await page.mouse.wheel(160, 450)
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0)
  await expect.poll(() => page.evaluate(() => scrollX)).toBeGreaterThan(0)
  expect((await skiff.state()).activeSpaceId).toBe(active)
  await page.getByRole('textbox', { name: 'Page text' }).fill('Native page input works')
  await expect(page.getByRole('textbox', { name: 'Page text' })).toHaveValue('Native page input works')
  await (await skiff.card()).locator('#new-tab').click()
  await openInBar(skiff, `${skiff.origin}/third`)
  await expect.poll(async () => (await skiff.state()).tabs.length).toBe(2)
  const tab = (await skiff.state()).tabs.find((item) => item.url.endsWith('/third'))
  await expect.poll(async () => (await skiff.state()).tabs.find((item) => item.id === tab.id).loading).toBe(false)
  const card = await skiff.card()
  const row = card.locator(`#list [data-tab-id="${tab.id}"]`)
  await row.hover()
  await row.getByRole('button', { name: 'Close tab', exact: true }).click()
  await card.locator('#archive-toggle').click()
  await expect(card.locator('#panel')).toBeHidden()
  await card.locator('#archive-clear').click()
  await card.locator('#confirm-cancel').click()
  expect((await skiff.state()).archive).toHaveLength(1)
  await card.locator('#list .row-main').click()
  await expect.poll(async () => (await skiff.state()).archive.length).toBe(0)
  await expect.poll(async () => (await skiff.state()).tabs.length).toBe(2)
})

test('settings are separate, rename and the archive hour persist, delete cancels, keyboard focus is visible', async ({ skiff }) => {
  const [a, b] = await seedSpaces(skiff)
  const card = await skiff.card()
  const head = card.locator('#space-head')
  await expect(head).toBeHidden()
  await card.locator('#settings-toggle').click()
  await expect(head).toBeHidden()
  await card.locator('#space-name').fill('Quiet workspace')
  await card.locator('#space-name').press('Enter')
  await expect.poll(async () => (await skiff.state()).spaces.find((space) => space.id === a).name).toBe('Quiet workspace')
  await card.locator('#settings-page-browsing').click()
  await card.locator('#setting-autoArchiveHour').fill('0')
  await card.locator('#setting-autoArchiveHour').press('Tab')
  await expect.poll(async () => (await skiff.state()).settings.autoArchiveHour).toBe(0)
  await card.locator('#settings-page-space').click()
  await card.locator('#delete-space').click()
  await expect(card.locator('#confirm-box')).toBeVisible()
  await card.locator('#confirm-cancel').click()
  expect(ids(await skiff.state())).toContain(a)
  await card.locator('#settings-toggle').click()
  await dot(card, a).focus()
  await card.keyboard.press('ArrowRight')
  await expect(dot(card, b)).toBeFocused()
  expect((await skiff.state()).activeSpaceId).toBe(a)
  await card.keyboard.press('Enter')
  await expect.poll(async () => (await skiff.state()).activeSpaceId).toBe(b)
  await card.keyboard.press('Home')
  await expect(dot(card, a)).toBeFocused()
  await expect(dot(card, a)).not.toHaveCSS('outline-style', 'none')
  await skiff.restart()
  expect((await skiff.state()).spaces.find((space) => space.id === a).name).toBe('Quiet workspace')
  expect((await skiff.state()).settings.autoArchiveHour).toBe(0)
})

test('background tab updates preserve the focused tab action and row', async ({ skiff }) => {
  const first = await skiff.rpc('tabs.create', { url: `${skiff.origin}/first` })
  await expect.poll(async () => (await skiff.state()).tabs.find((tab) => tab.id === first.id).loading).toBe(false)
  const second = await skiff.rpc('tabs.create', { url: `${skiff.origin}/second` })
  await expect.poll(async () => (await skiff.state()).tabs.find((tab) => tab.id === second.id).loading).toBe(false)
  const card = await skiff.card()
  const firstRow = card.locator(`#list [data-tab-id="${first.id}"]`)
  const secondRow = card.locator(`#list [data-tab-id="${second.id}"]`)
  await secondRow.locator('.row-main').focus()
  const closeSecond = secondRow.getByRole('button', { name: 'Close tab', exact: true })
  await closeSecond.focus()
  await expect(closeSecond).toBeFocused()
  // Fixture-driven background navigation produces genuine title/loading events.
  await skiff.rpc('tabs.navigate', { id: first.id, url: `${skiff.origin}/second?background` })
  await expect(firstRow.locator('.label')).toHaveText('Second fixture')
  await expect.soft(closeSecond, 'The second Close tab action must not jump to the first tab').toBeFocused()
  await secondRow.locator('.row-main').focus()
  await expect(secondRow.locator('.row-main')).toBeFocused()
  await skiff.rpc('tabs.navigate', { id: first.id, url: `${skiff.origin}/first?background` })
  await expect(firstRow.locator('.label')).toHaveText('Fixture reading')
  await expect.soft(secondRow.locator('.row-main'), 'A focused tab row must survive background updates').toBeFocused()
})

test('tab drag reorders peers and moving to another profile joins its session', async ({ skiff }) => {
  const card = await openImport(skiff)
  await next(skiff)
  await next(skiff)
  await next(skiff)
  await expect(card.locator('.import-profile-result')).toHaveCount(2)
  await card.locator('#arc-cancel').click()
  const imported = await skiff.state()
  const personal = imported.spaces.find((space) => space.name === 'Personal')
  const work = imported.spaces.find((space) => space.name === 'Work')
  await card.locator('#settings-toggle').click()
  const tile = card.locator('#favorites .tile-main')
  await dot(card, work.id).click()
  await expect(tile).toHaveAccessibleName('Work favorite')
  // Arc saved a 32px icon for this favorite. The fixture site serves 16px.
  await expect.poll(() => tile.locator('img').evaluate((img) => img.naturalWidth)).toBe(32)
  await dot(card, personal.id).click()
  await expect(tile).toHaveAccessibleName('Personal favorite')
  await rendered(tile.locator('img'))
  expect((await skiff.audit()).blockedRequests.filter((url) => url.includes('localhost')), 'The site whose icon Arc had was never asked').toEqual([])
  const first = imported.tabs.find((tab) => tab.spaceId === personal.id && !tab.pinned && !tab.favorite)
  const second = await skiff.rpc('tabs.create', { url: `${skiff.origin}/second`, activate: false })
  const row = (id) => card.locator(`#list [data-tab-id="${id}"]`)
  await dragTo(card, row(second.id), row(first.id), { x: 60, y: 2 })
  const peers = async () => (await skiff.state()).tabs.filter((tab) => tab.spaceId === personal.id && !tab.pinned && !tab.favorite).map((tab) => tab.id)
  await expect.poll(peers).toEqual([second.id, first.id])
  await dragTo(card, row(second.id), dot(card, work.id))
  await expect.poll(async () => (await skiff.state()).tabs.find((tab) => tab.id === second.id).spaceId).toBe(work.id)
  const moved = (await skiff.state()).tabs.find((tab) => tab.id === second.id)
  expect(moved.sessionPartition).toBe(work.sessionPartition)
  expect(moved.sessionPartition).not.toBe(personal.sessionPartition)
  expect((await skiff.state()).activeSpaceId).toBe(personal.id)
})

test('favorites belong to one space, show only a saved icon or a globe, and survive restart', async ({ skiff }) => {
  const [a, b] = await seedSpaces(skiff)
  const opened = await skiff.rpc('tabs.create', { url: `${skiff.origin}/first` })
  await expect.poll(async () => (await skiff.state()).tabs[0].loading).toBe(false)
  const asleep = await skiff.rpc('tabs.create', { url: `${skiff.origin}/asleep`, activate: false })
  let card = await skiff.card()
  const tiles = () => card.locator('#favorites .tile')
  await dragTo(card, card.locator(`#list [data-tab-id="${opened.id}"]`), card.locator('#favorites .drop-zone'))
  await skiff.rpc('tabs.setFavorite', { id: asleep.id, favorite: true })
  await expect(tiles()).toHaveCount(2)
  expect(await tiles().evaluateAll((all) => all.map((tile) => tile.textContent))).toEqual(['', ''])
  const withIcon = card.locator(`#favorites [data-tab-id="${opened.id}"]`)
  await rendered(withIcon.locator('img'))
  await dot(card, b).click()
  await expect(card.locator('#space-head h1')).toHaveText('Work')
  await expect(tiles()).toHaveCount(0)
  await dot(card, a).click()
  await expect(tiles()).toHaveCount(2)
  await skiff.restart()
  card = await skiff.card()
  await expect(tiles()).toHaveCount(2)
  // The startup prefetch finds an icon for the favorite that was never opened.
  await rendered(card.locator(`#favorites [data-tab-id="${asleep.id}"] img`))
  expect((await skiff.state()).tabs.map((tab) => [tab.favorite, tab.spaceId])).toEqual([[true, a], [true, a]])
  await dot(card, b).click()
  await expect(card.locator('#space-head h1')).toHaveText('Work')
  await expect(tiles()).toHaveCount(0)
})

test('a saved icon that loads but draws nothing shows the globe, not an empty tile', async ({ skiff }) => {
  // One 64x64 32bpp BMP entry whose header height is 64 instead of the doubled 128, with no AND mask.
  const ico = Buffer.alloc(6 + 16 + 40 + 64 * 64 * 4, 0x80)
  ico.fill(0, 0, 62)
  ico.set([0, 0, 1, 0, 1, 0, 64, 64, 0, 0, 1, 0, 32, 0])
  ico.writeUInt32LE(ico.length - 22, 14)
  ico.writeUInt32LE(22, 18)
  ico.writeUInt32LE(40, 22)
  ico.writeInt32LE(64, 26)
  ico.writeInt32LE(64, 30)
  ico.writeUInt16LE(1, 34)
  ico.writeUInt16LE(32, 36)
  // The core reuses the file saved for an icon URL, so the fixture page's icon resolves to these bytes.
  const name = crypto.createHash('sha256').update(`${skiff.origin}/icon.png`).digest('hex').slice(0, 24)
  fs.mkdirSync(path.join(skiff.data, 'favicons'), { recursive: true })
  fs.writeFileSync(path.join(skiff.data, 'favicons', `${name}.ico`), ico)
  const tab = await skiff.rpc('tabs.create', { url: `${skiff.origin}/first` })
  await expect.poll(async () => (await skiff.state()).tabs[0].favicon).toBe(`../favicons/${name}.ico`)
  const card = await skiff.card()
  const row = card.locator(`#list [data-tab-id="${tab.id}"]`)
  await expect(row.locator('.favicon.letter')).toHaveCount(1)
  await dragTo(card, row, card.locator('#favorites .drop-zone'))
  const tile = card.locator('#favorites .tile')
  await expect(tile.locator('use[href="#i-globe"]')).toHaveCount(1)
  await expect(tile.locator('img')).toHaveCount(0)
})

test('incognito opens from its shortcut, shares no cookies, archives and saves nothing, and leaves no trace', async ({ skiff }) => {
  const disk = () => fs.readFileSync(path.join(skiff.data, 'state.json'), 'utf8')
  const home = (await skiff.state()).activeSpaceId
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/normal` })
  await (await skiff.page('/normal')).evaluate(() => { document.cookie = 'seen=normal' })
  await skiff.rpc('ui.focusPage')
  await skiff.shortcut('CmdOrCtrl+Shift+N')
  let card = await barReady(skiff)
  await expect(card.locator('#buoy.open:not(.morphing)')).toHaveCount(1)
  await expect(card.locator('html')).toHaveClass(/incognito/)
  await expect(card.locator('#incognito-hint')).toBeVisible()
  await expect(card.locator('#dots .dot use[href="#i-incognito"]')).toHaveCount(1)
  await openInBar(skiff, `${skiff.origin}/private`)
  const hidden = await skiff.page('/private')
  expect(await hidden.evaluate(() => document.cookie)).toBe('')
  const open = await skiff.state()
  const space = open.spaces.find((item) => item.incognito)
  const tab = open.tabs.find((item) => item.spaceId === space.id)
  card = await skiff.card()
  const row = card.locator(`#list [data-tab-id="${tab.id}"]`)
  await expect(row.locator('img.favicon')).toHaveAttribute('src', /^data:image\/png;base64,/)
  await rendered(row.locator('img.favicon'))
  const secrets = [space.id, space.sessionPartition, tab.id, 'private']
  // The marker proves the file was rewritten after the incognito tab opened.
  await skiff.rpc('settings.set', { autoArchiveHour: 11 })
  await expect.poll(() => JSON.parse(disk()).settings.autoArchiveHour).toBe(11)
  for (const secret of secrets) expect(disk()).not.toContain(secret)
  await row.hover()
  await row.getByRole('button', { name: 'Close tab', exact: true }).click()
  await expect(row).toHaveCount(0)
  await expect(card.locator('html')).not.toHaveClass(/incognito/)
  const left = await skiff.state()
  expect(left.spaces.some((item) => item.incognito)).toBe(false)
  expect(left.archive).toEqual([])
  expect(left.activeTabId).toBe(left.tabs.find((item) => item.url === `${skiff.origin}/normal`).id)
  await skiff.shortcut('CmdOrCtrl+Shift+N')
  await openInBar(skiff, `${skiff.origin}/also-private`)
  await skiff.page('/also-private')
  card = await skiff.card()
  await card.locator('#close-incognito').click()
  await expect(card.locator('html')).not.toHaveClass(/incognito/)
  await expect(card.locator('#shell-error')).toBeHidden()
  await expect.poll(() => skiff.app.context().pages().filter((page) => page.url().includes('private')).length).toBe(0)
  const kept = (state) => ({ spaces: state.spaces.map((item) => item.id), tabs: state.tabs.map((item) => item.url), archive: state.archive })
  const normal = { spaces: [home], tabs: [`${skiff.origin}/normal`], archive: [] }
  expect(kept(await skiff.state())).toEqual(normal)
  await skiff.shortcut('CmdOrCtrl+Shift+N')
  await openInBar(skiff, `${skiff.origin}/private`)
  await skiff.page('/private')
  // Quitting with the incognito space open still saves the normal state, and only that.
  await skiff.rpc('settings.set', { autoArchiveHour: 7 })
  await skiff.restart()
  card = await skiff.card()
  await expect(card.locator('html')).not.toHaveClass(/incognito/)
  await expect(card.locator('#dots .dot')).toHaveCount(1)
  expect(kept(await skiff.state())).toEqual(normal)
  expect((await skiff.state()).settings.autoArchiveHour).toBe(7)
  expect(disk()).not.toContain('private')
})

test('closing the last incognito tab leaves incognito for the tab that was in front', async ({ skiff }) => {
  const privatePages = () => skiff.app.context().pages().filter((page) => page.url().includes('private')).length
  const normal = await skiff.rpc('tabs.create', { url: `${skiff.origin}/normal` })
  await skiff.page('/normal')
  const home = (await skiff.state()).activeSpaceId
  await skiff.rpc('incognito.open')
  const first = await skiff.rpc('tabs.create', { url: `${skiff.origin}/private-one` })
  const second = await skiff.rpc('tabs.create', { url: `${skiff.origin}/private-two` })
  await skiff.page('/private-two')
  await skiff.rpc('tabs.close', { id: first.id })
  let state = await skiff.state()
  expect(state.spaces.some((item) => item.incognito)).toBe(true)
  expect(state.activeTabId).toBe(second.id)
  await skiff.rpc('tabs.close', {})
  await expect.poll(async () => (await skiff.state()).spaces.some((item) => item.incognito)).toBe(false)
  state = await skiff.state()
  expect(state.activeSpaceId).toBe(home)
  expect(state.activeTabId).toBe(normal.id)
  expect(state.archive).toEqual([])
  await expect.poll(privatePages).toBe(0)
  await skiff.rpc('incognito.toggle')
  state = await skiff.state()
  const space = state.spaces.find((item) => item.incognito)
  expect(space).toBeTruthy()
  expect(state.activeSpaceId).toBe(space.id)
  expect(state.tabs.filter((item) => item.spaceId === space.id)).toEqual([])
})

test('the incognito shortcut and a command bar row both open it and close it again', async ({ skiff }) => {
  const space = async () => (await skiff.state()).spaces.find((item) => item.incognito)
  const privatePages = () => skiff.app.context().pages().filter((page) => page.url().includes('private')).length
  const row = (bar) => bar.locator('#palette-results [role="option"]').first()
  await skiff.rpc('tabs.create', { url: `${skiff.origin}/normal` })
  await skiff.page('/normal')
  await skiff.rpc('ui.focusPage')
  await skiff.shortcut('CmdOrCtrl+Shift+N')
  const bar = await barReady(skiff)
  await expect(bar.locator('html')).toHaveClass(/incognito/)
  await openInBar(skiff, `${skiff.origin}/private`)
  await skiff.page('/private')
  await skiff.shortcut('CmdOrCtrl+Shift+N')
  await expect.poll(space).toBeUndefined()
  await expect(bar.locator('html')).not.toHaveClass(/incognito/)
  await expect.poll(privatePages).toBe(0)
  await skiff.shortcut('CmdOrCtrl+T')
  await barReady(skiff)
  await bar.keyboard.type('incognito')
  await expect(row(bar)).toHaveText(/Open Incognito/)
  await bar.keyboard.press('Enter')
  await expect.poll(space).toBeTruthy()
  await expect(bar.locator('html')).toHaveClass(/incognito/)
  await expect(bar.locator('#palette-input')).toBeFocused()
  await expect(bar.locator('#palette-input')).toHaveValue('')
  await bar.keyboard.type(`${skiff.origin}/private`)
  await bar.keyboard.press('Enter')
  await expect.poll(() => skiff.barOpen()).toBe(false)
  await skiff.page('/private')
  await skiff.shortcut('CmdOrCtrl+T')
  await barReady(skiff)
  await bar.keyboard.type('incognito')
  await expect(row(bar)).toHaveText(/Close Incognito/)
  await bar.keyboard.press('Enter')
  await expect.poll(space).toBeUndefined()
  await expect.poll(() => skiff.barOpen()).toBe(false)
  await expect(bar.locator('html')).not.toHaveClass(/incognito/)
  await expect.poll(privatePages).toBe(0)
})

test('tabs opened from a page nest under their opener, lift when it closes, and cycle in the order shown', async ({ skiff }) => {
  const root = await skiff.rpc('tabs.create', { url: `${skiff.origin}/trail` })
  const other = await skiff.rpc('tabs.create', { url: `${skiff.origin}/other` })
  const space = (await skiff.state()).activeSpaceId
  const tabsNow = async () => (await skiff.state()).tabs
  const parents = async () => (await tabsNow()).map((tab) => [tab.id, tab.parentId || ''])
  const current = async () => (await skiff.state()).activeTabBySpace[space]
  await expect.poll(async () => (await tabsNow()).find((tab) => tab.id === other.id).title).toBe('Fixture reading')
  await skiff.rpc('tabs.activate', { id: root.id })
  const follow = async (path) => {
    await (await skiff.page(path)).getByRole('link', { name: 'Open in new tab' }).click()
    let tab
    await expect.poll(async () => (tab = (await tabsNow()).find((item) => item.url === `${skiff.origin}/next${path}`))).toBeTruthy()
    await expect.poll(current).toBe(tab.id)
    await expect.poll(async () => (await tabsNow()).find((item) => item.id === tab.id).title).toBe('Fixture reading')
    return tab
  }
  const child = await follow('/trail')
  expect(await parents()).toEqual([[root.id, ''], [other.id, ''], [child.id, root.id]])
  const grandchild = await follow('/next/trail')
  expect(await parents()).toEqual([[root.id, ''], [other.id, ''], [child.id, root.id], [grandchild.id, child.id]])
  await expect.poll(async () => (await tabsNow()).some((tab) => tab.loading)).toBe(false)
  const shown = [root.id, child.id, grandchild.id, other.id]
  for (let step = 1; step <= shown.length; step++) {
    await skiff.shortcut('Ctrl+Tab')
    await expect.poll(current).toBe(shown[(shown.indexOf(grandchild.id) + step) % shown.length])
  }
  const card = await skiff.card()
  const row = card.locator(`#list [data-tab-id="${child.id}"]`)
  await row.hover()
  await row.getByRole('button', { name: 'Close tab', exact: true }).click()
  await expect.poll(parents).toEqual([[root.id, ''], [other.id, ''], [grandchild.id, root.id]])
})

test('keyboard tab movement preserves order and focus and joins the destination profile', async ({ skiff }) => {
  const card = await openImport(skiff)
  await next(skiff)
  await next(skiff)
  await next(skiff)
  await expect(card.locator('.import-profile-result')).toHaveCount(2)
  await card.getByRole('button', { name: 'Done', exact: true }).click()
  await card.locator('#settings-toggle').click()
  const initial = await skiff.state()
  const personal = initial.spaces.find((space) => space.name === 'Personal')
  const work = initial.spaces.find((space) => space.name === 'Work')
  await card.locator(`#dots [data-space-id="${personal.id}"]`).click()
  const first = initial.tabs.find((tab) => tab.spaceId === personal.id && !tab.pinned && !tab.favorite)
  const second = await skiff.rpc('tabs.create', { spaceId: personal.id, url: `${skiff.origin}/second`, activate: false })
  await skiff.rpc('tabs.setBucket', { id: second.id, bucket: first.bucket })
  const row = card.locator(`[data-tab-id="${second.id}"] .row-main`)
  const order = async () => (await skiff.state()).tabs.filter((tab) => tab.spaceId === personal.id && !tab.pinned && !tab.favorite).map((tab) => tab.id)
  await expect.poll(order).toEqual([first.id, second.id])
  await row.focus()
  await card.keyboard.press('Alt+Shift+ArrowUp')
  await expect.poll(order).toEqual([second.id, first.id])
  await expect(row).toBeFocused()
  await card.keyboard.press('Alt+Shift+ArrowDown')
  await expect.poll(order).toEqual([first.id, second.id])
  await expect(row).toBeFocused()
  await card.keyboard.press('Alt+Shift+ArrowRight')
  await expect.poll(async () => (await skiff.state()).tabs.find((tab) => tab.id === second.id).spaceId).toBe(work.id)
  expect((await skiff.state()).tabs.find((tab) => tab.id === second.id).sessionPartition).toBe(work.sessionPartition)
  await expect(card.locator(`#dots [data-space-id="${personal.id}"]`)).toBeFocused()
})

test('forced shutdown stops the owned process group before restarting its profile', async ({ skiff }) => {
  const pid = skiff.app.process().pid
  const original = (await skiff.state()).activeSpaceId
  await skiff.rpc('spaces.update', { id: original, name: 'Saved before shutdown' })
  await skiff.app.evaluate(({ app }) => app.on('before-quit', (event) => event.preventDefault()))
  await skiff.restart()
  const groups = execFileSync('ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' }).trim().split('\n').map((line) => line.trim().split(/\s+/))
  expect(groups.filter(([group, status]) => Number(group) === pid && !status.startsWith('Z'))).toEqual([])
  expect((await skiff.state()).activeSpaceId).toBe(original)
})

test.describe('owned shell customization', () => {
  test.use({ fixtureOptions: { componentConsent: 1 } })
  test('shell customization applies real edits without resetting an unchanged draft or import dialog', async ({ skiff }) => {
    const selected = await skiff.rpc('ui.inspectSource', { role: 'shell' })
    const copy = await skiff.rpc('components.create', { id: 'custom.reload-test', from: selected.id })
    await skiff.rpc('components.apply', { id: copy.id })
    await skiff.rpc('components.bind', { id: copy.id, role: 'shell' })
    const source = await skiff.rpc('components.source.read', { id: copy.id, file: 'shell.css' })
    const card = await openImport(skiff)
    await card.evaluate(() => { window.unchangedDraftIdentity = 'retained' })
    await skiff.rpc('components.source.write', { id: copy.id, file: 'shell.css', content: source.content })
    await expect(card.locator('#arc-import')).toBeVisible()
    expect(await card.evaluate(() => window.unchangedDraftIdentity)).toBe('retained')
    await card.keyboard.press('Escape')
    await card.locator('#settings-toggle').click()
    await skiff.rpc('components.source.write', { id: copy.id, file: 'shell.css', content: `${source.content}\n#space-head h1 { font-size: 22px; }\n` })
    expect(await card.evaluate(() => window.unchangedDraftIdentity)).toBe('retained')
    await skiff.rpc('components.apply', { id: copy.id })
    await expect(async () => {
      const applied = await skiff.card()
      await expect(applied.locator('#space-head h1')).toHaveCSS('font-size', '22px')
    }).toPass()
    expect((await skiff.rpc('ui.inspectSource', { role: 'shell' })).id).toBe(copy.id)
  })
})
