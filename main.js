const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const { SourceStore } = require('./source');
const { validate } = require('./session');
const { managePreview } = require('./preview-power');
const stores = new Map();
let currentTab = null;
const hasPendingWrite = () => [...stores.values()].some(store => store.busy);
const fsSync = require('fs');
const { pathToFileURL, fileURLToPath } = require('url');

let mainWindow;
let quitting = false;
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
      backgroundThrottling: true,
    },
  });
  const win = mainWindow;
  const power = managePreview(win);
  function bindShortcuts(contents){
    contents.on('before-input-event',(event,input)=>{
      if(input.type!=='keyDown'||input.isComposing||input.alt)return;
      const key=input.key.toLowerCase();
      const command=process.platform==='darwin'?input.meta:input.control;
      let action;
      if(input.control && key==='tab')action=input.shift?'previous':'next';
      else if(command && !input.shift && ['o','w'].includes(key))action=key==='o'?'open':'close';
      if(!action)return;
      event.preventDefault();
      if(!input.isAutoRepeat)win.webContents.send('project:shortcut',action);
    });
  }
  bindShortcuts(win.webContents);
  win.webContents.on('did-attach-webview',(_,guest)=>bindShortcuts(guest));
  const selectTab = (event,id,guestId) => {
    if(event.sender!==win.webContents) return;
    const store=stores.get(id);
    if(guestId){
      const guest=require('electron').webContents.fromId(guestId);
      if(!store || guest?.hostWebContents!==event.sender || (store.guestId && store.guestId!==guestId))return;
      store.guestId=guestId;
    }
    currentTab=id;
    power.select(guestId);
  };
  ipcMain.on('project:select',selectTab);
  win.once('closed',()=>{
    ipcMain.removeListener('project:select',selectTab);
    stores.clear();
    currentTab=null;
  });
  let approved = false;
  win.on('close', (event) => {
    if (approved || win.webContents.isDestroyed() || win.webContents.isCrashed()) return;
    event.preventDefault();
    win.webContents.send('project:closing');
  });
  const finishClose = (event, allowed) => {
    if (!allowed) {
      quitting = false;
      return;
    }
    if (hasPendingWrite() || event.sender !== win.webContents) return;
    approved = true;
    if (quitting) app.quit();
    else win.close();
  };
  ipcMain.on('project:close', finishClose);
  win.once('closed', () => ipcMain.removeListener('project:close', finishClose));
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  // 只记录 warning / error；debug 级 console 输出在预览页里可能每秒数百条。
  mainWindow.webContents.on('console-message', ({ level, message, lineNumber: line, sourceId }) => {
    if (!['warning', 'error'].includes(level)) return;
    queueDiagnostic(`[renderer:${level}] ${sourceId}:${line} ${message}`);
  });
}

app.whenReady().then(() => {
  loggedBytes = 0;
  fs.writeFile(diagnosticLogPath, `[${new Date().toISOString()}] MPatch started\n`).catch(() => {});
  ipcMain.handle('project:open-html', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择要标注的 HTML 原型',
      properties: ['openFile','multiSelections'],
      filters: [{ name: 'HTML', extensions: ['html', 'htm'] }],
    });
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle('project:save-session', async (_event, payload) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '保存 MPatch 会话',
      defaultPath: 'untitled.mpatch.json',
      filters: [{ name: 'MPatch 会话', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return null;
    if (!/\.json$/i.test(result.filePath)) throw Error('请选择 JSON 文件');
    const temp = result.filePath + '.' + require('node:crypto').randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, JSON.stringify(validate(payload), null, 2), { flag: 'wx' });
      await fs.rename(temp, result.filePath);
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
    return result.filePath;
  });

  // 传 filePath 时直接读（拖拽 / 路径打开），不传则弹文件对话框。
  ipcMain.handle('project:load-session', async (_event, filePath) => {
    let target = typeof filePath === 'string' ? filePath : null;
    if (!target) {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '打开 MPatch 会话',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      target = result.filePaths[0];
    }
    try {
      const session = validate(JSON.parse(await fs.readFile(target, 'utf8')));
      session.filePath = target;
      // 会话内嵌的是绝对路径；文件被移动/改名时提前告知，避免 webview 静默加载失败。
      if (session.project?.fileUrl) {
        try {
          await fs.access(fileURLToPath(session.project.fileUrl));
        } catch {
          session.projectMissing = true;
        }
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
      try {
        filePath = fileURLToPath(filePath);
      } catch {
        return { ok: false, error: 'file:// 链接格式无效' };
      }
    }
    if (!path.isAbsolute(filePath)) return { ok: false, error: '请使用绝对路径或 file:// 链接' };
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) return { ok: false, error: '这不是一个文件' };
    } catch {
      return { ok: false, error: `文件不存在或无法访问：${filePath}` };
    }
    const ext = path.extname(filePath).toLowerCase();
    if (['.html', '.htm'].includes(ext)) {
      return {
        ok: true,
        kind: 'html',
        project: { filePath, fileName: path.basename(filePath), fileUrl: pathToFileURL(filePath).href },
      };
    }
    if (ext === '.json') return { ok: true, kind: 'session', filePath, fileName: path.basename(filePath) };
    return { ok: false, error: '仅支持 .html / .htm / .json 文件' };
  });

  ipcMain.handle('project:activate', async (_, id, file, token) => {
    const key=await fs.realpath(file);
    const existing=stores.get(id);
    if (existing && existing.key!==key) throw Error('请在新标签页打开另一个原型');
    const store=existing || new SourceStore();
    const source=await store.open(file,token);
    store.key=key;
    stores.set(id,store);
    return {...source, partition:'persist:mpatch-'+require('node:crypto').createHash('sha256').update(key).digest('hex')};
  });
  ipcMain.handle('project:key',(_,file)=>fs.realpath(file));
  ipcMain.handle('project:release',(_,id)=>{
    if(stores.get(id)?.busy)throw Error('标签页仍在写入');
    stores.delete(id);
  });
  ipcMain.handle('project:write', async (event, payload) => {
    const store=stores.get(payload.tabId);
    if(!store || currentTab!==payload.tabId || store.guestId!==payload.guestId)
      return {error:'标签已切换，本次修改未写入'};
    const guest = require('electron').webContents.fromId(payload.guestId);
    return store
      .write(
        payload,
        () =>
          currentTab===payload.tabId && stores.get(payload.tabId)===store && guest &&
          !guest.isDestroyed() &&
          guest.hostWebContents === event.sender &&
          guest.getURL() === payload.url
      )
      .catch((error) => ({ error: error.message }));
  });
  ipcMain.handle('project:image', async (_,token) => {
    const store=stores.get(currentTab);
    const active = store?.active;
    if (!active || active.token!==token) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择替换图片',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpeg', 'jpg', 'webp', 'gif', 'svg', 'avif'] }],
    });
    if (result.canceled || stores.get(currentTab)!==store || active !== store.active) return null;
    return path
      .relative(path.dirname(active.file), result.filePaths[0])
      .split(path.sep)
      .map(encodeURIComponent)
      .join('/');
  });

  ipcMain.handle('shell:show-in-folder', (_event, filePath) => {
    if (typeof filePath !== 'string' || !filePath) return false;
    try {
      shell.showItemInFolder(filePath);
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.handle('diagnostic:log-batch', (_event, messages) => {
    if (!Array.isArray(messages)) return;
    const stamp = new Date().toISOString();
    messages.slice(0, 500).forEach((message) => queueDiagnostic(`[${stamp}] ${String(message)}`));
  });
  ipcMain.handle('diagnostic:read', async () => {
    await flushDiagnostics();
    try {
      return await fs.readFile(diagnosticLogPath, 'utf8');
    } catch {
      return '';
    }
  });
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  quitting = true;
  if (!logQueue.length) return;
  try {
    fsSync.appendFileSync(diagnosticLogPath, `${logQueue.join('\n')}\n`);
  } catch {}
  logQueue = [];
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
