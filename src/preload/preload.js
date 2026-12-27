'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('mediaArrange', {
  checkExiftool: () => ipcRenderer.invoke('system:check-exiftool'),
  selectFolder: (options) => ipcRenderer.invoke('dialog:select-folder', options),
  validateFolders: (payload) => ipcRenderer.invoke('folder:validate', payload),
  isDirectory: (candidatePath) => ipcRenderer.invoke('folder:is-directory', candidatePath),
  scanSource: (sourcePath) => ipcRenderer.invoke('folder:scan', { sourcePath }),
  startJob: (payload) => ipcRenderer.invoke('job:start', payload),
  cancelJob: () => ipcRenderer.invoke('job:cancel'),
  revealInFinder: (filePath) => ipcRenderer.invoke('shell:reveal-in-finder', filePath),
  openFolder: (folderPath) => ipcRenderer.invoke('shell:open-folder', folderPath),
  exportFailedCsv: (payload) => ipcRenderer.invoke('export:failed-csv', payload),

  getDroppedPath: (file) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        return webUtils.getPathForFile(file);
      }
      return file?.path || '';
    } catch {
      return '';
    }
  },

  onJobEvent: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('job:event', handler);
    return () => ipcRenderer.removeListener('job:event', handler);
  },

  onMenuAction: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, action) => callback(action);
    ipcRenderer.on('menu:action', handler);
    return () => ipcRenderer.removeListener('menu:action', handler);
  },
});
