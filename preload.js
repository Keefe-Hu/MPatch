const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('lemon', {
  openHtml: () => ipcRenderer.invoke('project:open-html'),
  saveSession: (payload) => ipcRenderer.invoke('project:save-session', payload),
  loadSession: (filePath) => ipcRenderer.invoke('project:load-session', filePath),
  getWebviewPreload: () => ipcRenderer.invoke('app:webview-preload'),
  resolvePath: (rawPath) => ipcRenderer.invoke('project:resolve-path', rawPath),
  pathForFile: (file) => {
    try { if (webUtils?.getPathForFile) return webUtils.getPathForFile(file); }
    catch {}
    return file?.path || '';
  },
  showInFolder: (filePath) => ipcRenderer.invoke('shell:show-in-folder', filePath),
  logDiagnostics: (messages) => ipcRenderer.invoke('diagnostic:log-batch', messages),
  readDiagnostic: () => ipcRenderer.invoke('diagnostic:read')
});
