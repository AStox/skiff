'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { pickReleaseAsset, crxToZip, storeUrl } = require('../src/extensions')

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

test('crxToZip unwraps CRX2 and CRX3 archives and passes raw zips through', () => {
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
  assert.deepEqual(crxToZip(zip), zip)

  const crx3Header = Buffer.alloc(12)
  crx3Header.write('Cr24', 0, 'ascii')
  crx3Header.writeUInt32LE(3, 4)
  crx3Header.writeUInt32LE(5, 8)
  const crx3 = Buffer.concat([crx3Header, Buffer.from([1, 2, 3, 4, 5]), zip])
  assert.deepEqual(crxToZip(crx3), zip)

  const crx2Header = Buffer.alloc(16)
  crx2Header.write('Cr24', 0, 'ascii')
  crx2Header.writeUInt32LE(2, 4)
  crx2Header.writeUInt32LE(3, 8)
  crx2Header.writeUInt32LE(4, 12)
  const crx2 = Buffer.concat([crx2Header, Buffer.alloc(7), zip])
  assert.deepEqual(crxToZip(crx2), zip)

  assert.equal(crxToZip(Buffer.from('{"tag_name":"v1"}')), null)
  assert.equal(crxToZip(Buffer.from('Cr24')), null)
  assert.equal(crxToZip(Buffer.concat([crx3Header, Buffer.from('notazip')])), null)
})

test('storeUrl rewrites Chrome Web Store detail URLs to the official CRX endpoint', () => {
  const id = 'bfnaelmomeimhlpmgjnjophhpkkoljpa'
  const expected = `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=146.0.0.0&acceptformat=crx2,crx3&x=id%3D${id}%26uc`
  assert.equal(storeUrl(`https://chromewebstore.google.com/detail/phantom/${id}`, '146.0.0.0'), expected)
  assert.equal(storeUrl(`https://chromewebstore.google.com/detail/${id}?hl=en`, '146.0.0.0'), expected)
  assert.equal(storeUrl(`https://chrome.google.com/webstore/detail/phantom/${id}/reviews`, '146.0.0.0'), expected)
  assert.equal(storeUrl('https://api.github.com/repos/MetaMask/metamask-extension/releases/latest', '146.0.0.0'), null)
  assert.equal(storeUrl('https://chromewebstore.google.com/detail/phantom/not-a-valid-id', '146.0.0.0'), null)
})
