const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('lemon', {
  openHtml: () => ipcRenderer.invoke('project:open-html'),
  saveSession: (payload) => ipcRenderer.invoke('project:save-session', payload),
  loadSession: (filePath) => ipcRenderer.invoke('project:load-session', filePath),
  getWebviewPreload: () => ipcRenderer.invoke('app:webview-preload'),
  resolvePath: (rawPath) => ipcRenderer.invoke('project:resolve-path', rawPath),
  pathForFile: (file) => {
    try {
      if (webUtils?.getPathForFile) return webUtils.getPathForFile(file);
    } catch {}
    return file?.path || '';
  },
  showInFolder: (filePath) => ipcRenderer.invoke('shell:show-in-folder', filePath),
  activate: (id,file, token) => ipcRenderer.invoke('project:activate',id, file, token),
  select: (id,guestId) => ipcRenderer.send('project:select',id,guestId),
  key: file => ipcRenderer.invoke('project:key',file),
  release: id => ipcRenderer.invoke('project:release',id),
  write: (data) => ipcRenderer.invoke('project:write', data),
  chooseImage: token => ipcRenderer.invoke('project:image',token),
  onShortcut: fn=>ipcRenderer.on('project:shortcut',(_,action)=>fn(action)),
  onClose: (fn) => ipcRenderer.on('project:closing', fn),
  close: (allowed) => ipcRenderer.send('project:close', allowed),
  logDiagnostics: (messages) => ipcRenderer.invoke('diagnostic:log-batch', messages),
  readDiagnostic: () => ipcRenderer.invoke('diagnostic:read'),
});
