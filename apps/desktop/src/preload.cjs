// 仅加载页使用的 preload：只暴露启动/停止 Host 两个操作，不暴露任何通用 IPC 或 Node API。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('workbenchDesktop', {
  start: () => ipcRenderer.invoke('host:start'),
  stop: () => ipcRenderer.invoke('host:stop'),
})
