'use strict'
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('jsPrompt', { submit: (value) => ipcRenderer.send('js-prompt:result', value) })
