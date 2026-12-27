'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  nativeTheme,
  shell,
} = require('electron');
const { checkExiftool } = require('./exiftool');
const {
  validateFolders,
  scanSourceFolder,
  processMediaFiles,
} = require('./engine');

let mainWindow = null;
let activeAbortController = null;
let activeChildProcesses = new Set();
let isProcessing = false;

function trackChildProcess(child) {
  activeChildProcesses.add(child);
  const cleanup = () => activeChildProcesses.delete(child);
  child.once('exit', cleanup);
  child.once('close', cleanup);
  child.once('error', cleanup);
}

function killActiveChildren() {
  for (const child of activeChildProcesses) {
    try {
      if (!child.killed) {
        child.kill('SIGTERM');
      }
    } catch {
      // Process may already have exited.
    }
  }
  activeChildProcesses.clear();
}

function cancelActiveJob() {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  killActiveChildren();
}

function sendEvent(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
    mainWindow.webContents.send(channel, payload);
  }
}

function buildMacMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'Select Source Folder…',
          accelerator: 'CmdOrCtrl+O',
          click: () => sendEvent('menu:action', 'pick-source'),
        },
        {
          label: 'Select Target Folder…',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => sendEvent('menu:action', 'pick-target'),
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }]),
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : []),
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 680,
    title: 'Media Arrange',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 14 } : undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14171c' : '#f3f4f7',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });

  // Prevent arbitrary navigation / popups inside the app shell.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  mainWindow.on('closed', () => {
    cancelActiveJob();
    mainWindow = null;
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

function escapeCsvCell(value) {
  let str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function getDialogParent() {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
}

function registerIpcHandlers() {
  ipcMain.handle('system:check-exiftool', async () => {
    return checkExiftool();
  });

  ipcMain.handle('dialog:select-folder', async (_event, options = {}) => {
    const title = options.title || 'Select Folder';
    const properties = ['openDirectory'];
    if (options.createDirectory) {
      properties.push('createDirectory');
    }

    const result = await dialog.showOpenDialog(getDialogParent(), {
      title,
      properties,
      defaultPath: options.defaultPath && fs.existsSync(options.defaultPath) ? options.defaultPath : undefined,
    });

    if (result.canceled || !result.filePaths.length) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle('folder:validate', async (_event, { sourcePath, targetPath, requireTarget = false }) => {
    return validateFolders(sourcePath, targetPath, { requireTarget });
  });

  ipcMain.handle('folder:is-directory', async (_event, candidatePath) => {
    if (!candidatePath || typeof candidatePath !== 'string') return false;
    try {
      const stat = await fsp.stat(candidatePath);
      return stat.isDirectory();
    } catch {
      return false;
    }
  });

  ipcMain.handle('folder:scan', async (_event, { sourcePath }) => {
    if (isProcessing) {
      return { ok: false, error: 'Another operation is currently running.' };
    }

    isProcessing = true;
    const controller = new AbortController();
    activeAbortController = controller;

    try {
      const result = await scanSourceFolder(sourcePath, {
        signal: controller.signal,
        onProgress: ({ scanned }) => {
          sendEvent('job:event', { type: 'scan-progress', scanned });
        },
      });
      return { ok: true, ...result };
    } catch (err) {
      if (err.code === 'CANCELLED' || controller.signal.aborted) {
        return { ok: false, cancelled: true, error: 'Scan cancelled.' };
      }
      return { ok: false, error: err.message || 'Failed to scan folder.' };
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
      isProcessing = false;
    }
  });

  ipcMain.handle('job:start', async (_event, payload = {}) => {
    if (isProcessing) {
      return { ok: false, error: 'Another operation is currently running.' };
    }

    isProcessing = true;
    const controller = new AbortController();
    activeAbortController = controller;

    try {
      const result = await processMediaFiles({
        sourcePath: payload.sourcePath,
        targetPath: payload.targetPath,
        useCreationFallback: payload.useCreationFallback !== false,
        dryRun: Boolean(payload.dryRun),
        onlyFiles: Array.isArray(payload.onlyFiles) ? payload.onlyFiles : null,
        signal: controller.signal,
        onSpawn: trackChildProcess,
        onEvent: (evt) => {
          sendEvent('job:event', evt);
        },
      });
      return { ok: true, ...result };
    } catch (err) {
      if (err.code === 'CANCELLED' || controller.signal.aborted) {
        sendEvent('job:event', { type: 'cancelled', message: 'Operation cancelled.' });
        return { ok: false, cancelled: true, error: 'Operation cancelled.' };
      }
      return { ok: false, error: err.message || 'Processing failed.' };
    } finally {
      killActiveChildren();
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
      isProcessing = false;
    }
  });

  ipcMain.handle('job:cancel', async () => {
    cancelActiveJob();
    return { ok: true };
  });

  ipcMain.handle('shell:reveal-in-finder', async (_event, filePath) => {
    if (!filePath || typeof filePath !== 'string') return { ok: false };
    try {
      await fsp.access(filePath, fs.constants.F_OK);
      shell.showItemInFolder(filePath);
      return { ok: true };
    } catch {
      return { ok: false, error: 'File or folder no longer exists.' };
    }
  });

  ipcMain.handle('shell:open-folder', async (_event, folderPath) => {
    if (!folderPath || typeof folderPath !== 'string') return { ok: false };
    try {
      await fsp.access(folderPath, fs.constants.F_OK);
      const errMessage = await shell.openPath(folderPath);
      if (errMessage) return { ok: false, error: errMessage };
      return { ok: true };
    } catch {
      return { ok: false, error: 'Folder does not exist yet.' };
    }
  });

  ipcMain.handle('export:failed-csv', async (_event, { items, defaultDir }) => {
    if (!Array.isArray(items) || !items.length) {
      return { ok: false, error: 'No failed items to export.' };
    }

    const defaultPath = defaultDir
      ? path.join(defaultDir, 'media_arrange_failed.csv')
      : 'media_arrange_failed.csv';

    const saveResult = await dialog.showSaveDialog(getDialogParent(), {
      title: 'Export Failed Files Report',
      defaultPath,
      filters: [{ name: 'CSV Files', extensions: ['csv'] }],
    });

    if (saveResult.canceled || !saveResult.filePath) {
      return { ok: false, cancelled: true };
    }

    const header = ['File Name', 'Relative Path', 'Full Path', 'Category', 'Reason'];
    const rows = items.map((item) => [
      escapeCsvCell(item.fileName),
      escapeCsvCell(item.relativePath),
      escapeCsvCell(item.sourcePath),
      escapeCsvCell(item.category),
      escapeCsvCell(item.reason),
    ].join(','));

    try {
      await fsp.writeFile(saveResult.filePath, [header.join(','), ...rows].join('\n') + '\n', 'utf8');
      return { ok: true, filePath: saveResult.filePath };
    } catch (err) {
      return { ok: false, error: `Could not save CSV: ${err.message}` };
    }
  });
}

app.whenReady().then(() => {
  buildMacMenu();
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('before-quit', () => {
  cancelActiveJob();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
