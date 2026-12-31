'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { pickReleaseAsset } = require('../src/extensions')

test('pickReleaseAsset picks the stable Chrome or Chromium zip over prereleases and Firefox builds', () => {
  assert.equal(pickReleaseAsset([
    { name: 'metamask-chrome-13.61.1-flask.0.zip', browser_download_url: 'https://example.test/flask.zip' },
    { name: 'metamask-chrome-13.61.1-flask.0.zip.sigstore.json', browser_download_url: 'https://example.test/flask.json' },
    { name: 'metamask-chrome-13.61.1.zip', browser_download_url: 'https://example.test/chrome.zip' },
    { name: 'metamask-firefox-13.61.1.zip', browser_download_url: 'https://example.test/ff.zip' }
  ])?.name, 'metamask-chrome-13.61.1.zip')

  assert.equal(pickReleaseAsset([
    { name: 'uBlock0_1.78.2.chromium.crx', browser_download_url: 'https://example.test/ubo.crx' },
    { name: 'uBlock0_1.78.2.chromium.zip', browser_download_url: 'https://example.test/ubo.zip' },
    { name: 'uBlock0_1.78.2.firefox.signed.xpi', browser_download_url: 'https://example.test/ubo.xpi' }
  ])?.name, 'uBlock0_1.78.2.chromium.zip')

  assert.equal(pickReleaseAsset([
    { name: 'Rabby_v0.94.23.zip', browser_download_url: 'https://example.test/rabby.zip' }
  ])?.name, 'Rabby_v0.94.23.zip')

  assert.equal(pickReleaseAsset([
    { name: 'wallet-chrome-1.0-beta.1.zip', browser_download_url: 'https://example.test/beta.zip' },
    { name: 'wallet-firefox-1.0.zip', browser_download_url: 'https://example.test/ff.zip' }
  ])?.name, 'wallet-chrome-1.0-beta.1.zip')

  assert.equal(pickReleaseAsset([{ name: 'SHA256SUMS' }]), null)
  assert.equal(pickReleaseAsset(), null)
})
