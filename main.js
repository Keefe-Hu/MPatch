const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');
const { pathToFileURL, fileURLToPath } = require('url');

let mainWindow;
const diagnosticLogPath = path.join(app.getPath('temp'), 'mpatch-debug.log');
const LOG_BYTE_LIMIT = 512 * 1024;

// 诊断日志走内存缓冲 + 定时批量落盘，避免滚动/滚轮期间的高频磁盘 IO。
let logQueue = [];
let logFlushTimer = null;
let loggedBytes = 0;

function queueDiagnostic(line) {
  logQueue.push(line);
  if (logQueue.length > 500) {
    const dropped = logQueue.length - 499;
    logQueue = logQueue.slice(-499);
    logQueue.unshift(`[${new Date().toISOString()}] ...dropped ${dropped} log lines`);
  }
  if (logFlushTimer) return;
  logFlushTimer = setTimeout(flushDiagnostics, 1000);
  logFlushTimer.unref?.();
}

async function flushDiagnostics() {
  logFlushTimer = null;
  if (!logQueue.length) return;
  const batch = `${logQueue.join('\n')}\n`;
  logQueue = [];
  const bytes = Buffer.byteLength(batch);
  try {
    if (loggedBytes + bytes > LOG_BYTE_LIMIT) {
      await fs.writeFile(diagnosticLogPath, batch, 'utf8');
      loggedBytes = bytes;
    } else {
      await fs.appendFile(diagnosticLogPath, batch, 'utf8');
      loggedBytes += bytes;
    }
  } catch {}
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 980,
    minWidth: 1100,
    minHeight: 720,
    title: 'MPatch · 原型圈改工具',
    backgroundColor: '#f7f7f2',
    icon: path.join(__dirname, 'assets', 'mpatch-icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: true
    }
  });
  mainWindow.loadFile('index.html');
  // 只记录 warning / error；debug 级 console 输出在预览页里可能每秒数百条。
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level < 2) return;
    queueDiagnostic(`[renderer:${level}] ${sourceId}:${line} ${message}`);
  });
}

app.whenReady().then(() => {
  loggedBytes = 0;
  fs.writeFile(diagnosticLogPath, `[${new Date().toISOString()}] MPatch started\n`).catch(() => {});
  ipcMain.handle('project:open-html', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择要标注的 HTML 原型',
      properties: ['openFile'],
      filters: [{ name: 'HTML', extensions: ['html', 'htm'] }]
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const filePath = result.filePaths[0];
    return { filePath, fileName: path.basename(filePath), fileUrl: pathToFileURL(filePath).href };
  });

  ipcMain.handle('project:save-session', async (_event, payload) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '保存 MPatch 会话',
      defaultPath: 'untitled.mpatch.json',
      filters: [{ name: 'MPatch 会话', extensions: ['json'] }]
    });
    if (result.canceled || !result.filePath) return null;
    await fs.writeFile(result.filePath, JSON.stringify(payload, null, 2), 'utf8');
    return result.filePath;
  });

  // 传 filePath 时直接读（拖拽 / 路径打开），不传则弹文件对话框。
  ipcMain.handle('project:load-session', async (_event, filePath) => {
    let target = typeof filePath === 'string' ? filePath : null;
    if (!target) {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '打开 MPatch 会话',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (result.canceled || !result.filePaths[0]) return null;
      target = result.filePaths[0];
    }
    try {
      const session = JSON.parse(await fs.readFile(target, 'utf8'));
      if (!session || typeof session !== 'object' || Array.isArray(session)) {
        return { error: '不是有效的 MPatch 会话文件' };
      }
      // 挡住 package.json 之类结构合法但并非会话的 JSON（它们也可能自带 version）。
      if (!Array.isArray(session.changes) && !Array.isArray(session.annotations)) {
        return { error: '不是有效的 MPatch 会话文件（缺少修改清单）' };
      }
      session.filePath = target;
      // 会话内嵌的是绝对路径；文件被移动/改名时提前告知，避免 webview 静默加载失败。
      if (session.project?.fileUrl) {
        try { await fs.access(fileURLToPath(session.project.fileUrl)); }
        catch { session.projectMissing = true; }
      }
      return session;
    } catch (error) {
      return { error: `读取失败：${error.message}` };
    }
  });

  ipcMain.handle('app:webview-preload', () => pathToFileURL(path.join(__dirname, 'webview-preload.js')).href);

  // 校验外部传入的路径，按扩展名分流到「原型」或「会话」。
  ipcMain.handle('project:resolve-path', async (_event, rawPath) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return { ok: false, error: '路径为空' };
    let filePath = rawPath.trim();
    if (filePath.startsWith('file://')) {
      try { filePath = fileURLToPath(filePath); }
      catch { return { ok: false, error: 'file:// 链接格式无效' }; }
    }
    if (!path.isAbsolute(filePath)) return { ok: false, error: '请使用绝对路径或 file:// 链接' };
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) return { ok: false, error: '这不是一个文件' };
    } catch { return { ok: false, error: `文件不存在或无法访问：${filePath}` }; }
    const ext = path.extname(filePath).toLowerCase();
    if (['.html', '.htm'].includes(ext)) {
      return { ok: true, kind: 'html', project: { filePath, fileName: path.basename(filePath), fileUrl: pathToFileURL(filePath).href } };
    }
    if (ext === '.json') return { ok: true, kind: 'session', filePath, fileName: path.basename(filePath) };
    return { ok: false, error: '仅支持 .html / .htm / .json 文件' };
  });

  ipcMain.handle('shell:show-in-folder', (_event, filePath) => {
    if (typeof filePath !== 'string' || !filePath) return false;
    try { shell.showItemInFolder(filePath); return true; }
    catch { return false; }
  });
  ipcMain.handle('diagnostic:log-batch', (_event, messages) => {
    if (!Array.isArray(messages)) return;
    const stamp = new Date().toISOString();
    messages.slice(0, 500).forEach(message => queueDiagnostic(`[${stamp}] ${String(message)}`));
  });
  ipcMain.handle('diagnostic:read', async () => {
    await flushDiagnostics();
    try { return await fs.readFile(diagnosticLogPath, 'utf8'); } catch { return ''; }
  });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', () => {
  if (!logQueue.length) return;
  try { fsSync.appendFileSync(diagnosticLogPath, `${logQueue.join('\n')}\n`); } catch {}
  logQueue = [];
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
