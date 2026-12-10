'use strict'
/**
 * 扫描模块的小窗口用的 preload。
 * 只暴露一个决定接口，别的都不给。
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('scanApi', {
  decide: (action) => ipcRenderer.invoke('scan:decide', { action })
})
