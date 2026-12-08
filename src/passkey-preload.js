'use strict'
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('passkey', { cancel: () => ipcRenderer.send('passkey:cancel') })
