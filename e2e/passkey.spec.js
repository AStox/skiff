'use strict'
const { test, expect } = require('./fixtures')

const dialogs = (skiff) => skiff.app.context().pages().filter((page) => page.url().includes('passkey.html') && !page.isClosed())
const dialog = async (skiff) => {
  await expect.poll(() => dialogs(skiff).length).toBe(1)
  const page = dialogs(skiff)[0]
  await page.locator('#cancel').waitFor()
  return page
}
// WebAuthn needs a secure context and a valid rp id, so the page is opened on localhost, not the fixture's 127.0.0.1.
const site = async (skiff) => {
  const url = skiff.origin.replace('127.0.0.1', 'localhost') + '/passkey'
  await skiff.rpc('tabs.create', { url })
  const at = (page) => page.url() === url && !page.isClosed()
  await expect.poll(() => skiff.app.context().pages().filter(at).length).toBeGreaterThan(0)
  return skiff.app.context().pages().find(at)
}
const refused = 'The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.'

test('a passkey sign-in opens the popup, and Cancel rejects it like Chromium and frees the key', async ({ skiff }) => {
  const page = await site(skiff)
  await page.click('#get')
  let prompt = await dialog(skiff)
  await expect(prompt.locator('#title')).toHaveText('Sign in to localhost with a passkey')
  await expect(prompt.locator('p')).toHaveText(['Plug in your security key and touch it.', "Skiff can't use passkeys saved in iCloud or on your phone. Cancel to pick another way to sign in."])
  await expect(prompt.locator('#cancel')).toBeFocused()
  await prompt.click('#cancel').catch(() => {})
  await expect(page.locator('#result')).toHaveText('NotAllowedError')
  await expect(page.locator('#dom')).toHaveText('true')
  await expect(page.locator('#message')).toHaveText(refused)
  await expect.poll(() => dialogs(skiff).length).toBe(0)

  // The first request is really aborted: Chromium answers a second one from the frame with "already pending" while it is not.
  await page.click('#get')
  prompt = await dialog(skiff)
  await prompt.click('#cancel').catch(() => {})
  await expect(page.locator('#message')).toHaveText(refused)
})

test('a passkey registration names itself and Escape cancels it', async ({ skiff }) => {
  const page = await site(skiff)
  await page.click('#create')
  const prompt = await dialog(skiff)
  await expect(prompt.locator('#title')).toHaveText('Create a passkey for localhost')
  await prompt.keyboard.press('Escape').catch(() => {})
  await expect(page.locator('#result')).toHaveText('NotAllowedError')
  await expect.poll(() => dialogs(skiff).length).toBe(0)
})

test('the popup closes when the page aborts its own request or the tab navigates away', async ({ skiff }) => {
  const page = await site(skiff)
  await page.click('#abortable')
  await dialog(skiff)
  await page.click('#abort')
  await expect(page.locator('#result')).toHaveText('AbortError')
  await expect.poll(() => dialogs(skiff).length).toBe(0)

  await page.click('#get')
  await dialog(skiff)
  // The fixture takes the open popup (a file: window) for the shell, so the page navigates itself instead of tabs.navigate.
  await page.evaluate((url) => { location.href = url }, skiff.origin + '/second')
  await expect.poll(() => dialogs(skiff).length).toBe(0)
})

test('a conditional (autofill) request opens no popup', async ({ skiff }) => {
  const page = await site(skiff)
  await page.click('#conditional')
  await page.waitForTimeout(1500)
  expect(dialogs(skiff)).toHaveLength(0)
})

test('platform/hybrid/conditional capabilities report false and platform-only requests reject without opening a popup', async ({ skiff }) => {
  const page = await site(skiff)
  const caps = await page.evaluate(async () => ({
    uvpa: await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
    conditional: await PublicKeyCredential.isConditionalMediationAvailable(),
    client: typeof PublicKeyCredential.getClientCapabilities === 'function' ? await PublicKeyCredential.getClientCapabilities() : null
  }))
  expect(caps.uvpa).toBe(false)
  expect(caps.conditional).toBe(false)
  if (caps.client) {
    expect(caps.client.conditionalCreate).toBe(false)
    expect(caps.client.conditionalGet).toBe(false)
    expect(caps.client.hybridTransport).toBe(false)
    expect(caps.client.passkeyPlatformAuthenticator).toBe(false)
    expect(caps.client.userVerifyingPlatformAuthenticator).toBe(false)
  }

  await page.click('#platform-get')
  await expect(page.locator('#result')).toHaveText('NotAllowedError')
  await expect(page.locator('#dom')).toHaveText('true')
  await page.waitForTimeout(300)
  expect(dialogs(skiff)).toHaveLength(0)

  await page.click('#platform-create')
  await expect(page.locator('#result')).toHaveText('NotAllowedError')
  await expect(page.locator('#dom')).toHaveText('true')
  await page.waitForTimeout(300)
  expect(dialogs(skiff)).toHaveLength(0)

  await page.click('#usb-get')
  const prompt = await dialog(skiff)
  await prompt.click('#cancel').catch(() => {})
  await expect(page.locator('#result')).toHaveText('NotAllowedError')
  await expect.poll(() => dialogs(skiff).length).toBe(0)
})
