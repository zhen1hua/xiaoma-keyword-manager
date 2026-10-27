// ============================================================
// 关键词管理器 - Electron 主进程
// ============================================================
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const dbModule = require('./db');
const lanServer = require('./server');

let mainWindow = null;

// 数据目录：打包后放 exe 同级（方便用户备份数据），开发时放项目目录
function getDataDir() {
  if (app.isPackaged) {
    return path.join(path.dirname(process.execPath), 'data');
  }
  return path.join(__dirname, 'data');
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: '关键词管理器',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.loadFile(path.join(__dirname, 'public', 'index.html'));
  // 安全防护：拦截所有外部导航（如拖拽文件到窗口导致页面被替换为文件内容）
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.endsWith('index.html')) e.preventDefault();
  });
  // 转发渲染进程 console 到主进程终端（便于调试）
  mainWindow.webContents.on('console-message', (event) => {
    if (event.level >= 2) console.log('[渲染进程错误]', event.message, event.sourceId + ':' + event.line);
  });
}

app.whenReady().then(() => {
  const dbPath = dbModule.init(getDataDir());
  console.log('数据库位置:', dbPath);
  // P6-arch: 启动匹配引擎 Worker（Aho-Corasick，后台构建不阻塞启动）
  dbModule.initMatchWorker(dbPath);

  // IPC: 统一 API 入口（前端调用 window.electronAPI.invoke(action, params)）
  ipcMain.handle('api:invoke', (event, action, params) => {
    try {
      return dbModule.handleAPI(action, params || {});
    } catch (e) {
      throw new Error(e.message);
    }
  });

  // IPC: 保存导出的 CSV 文件（系统保存对话框）
  ipcMain.handle('dialog:saveExport', async (event, { csv, defaultName }) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出关键词',
      defaultPath: defaultName || 'keywords_export.csv',
      filters: [{ name: 'CSV 文件', extensions: ['csv'] }, { name: '所有文件', extensions: ['*'] }]
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(result.filePath, csv, 'utf-8');
    return { ok: true, filePath: result.filePath };
  });

  // IPC: 一键备份数据库（先checkpoint WAL，再复制主库文件）
  ipcMain.handle('db:backup', async () => {
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '备份数据库',
      defaultPath: '关键词库备份_' + stamp + '.db',
      filters: [{ name: '数据库文件', extensions: ['db'] }, { name: '所有文件', extensions: ['*'] }]
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    try {
      dbModule.checkpoint();
      fs.copyFileSync(path.join(getDataDir(), 'keywords.db'), result.filePath);
      return { ok: true, filePath: result.filePath };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // IPC: 从备份恢复数据库（关闭连接→备份当前库→替换→重连，失败自动回滚）
  ipcMain.handle('db:restore', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择要恢复的备份文件',
      properties: ['openFile'],
      filters: [{ name: '数据库文件', extensions: ['db'] }, { name: '所有文件', extensions: ['*'] }]
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
    const dataDir = getDataDir();
    const curDb = path.join(dataDir, 'keywords.db');
    const bakDb = curDb + '.pre-restore.bak';
    try {
      dbModule.close();
      await dbModule.closeMatchWorker(); // 先终止 worker（释放 db 文件句柄，否则 Windows 下 WAL/SHM 删除可能失败）
      // 先备份当前库，恢复失败时回滚
      if (fs.existsSync(curDb)) fs.copyFileSync(curDb, bakDb);
      // 清理 WAL/SHM，避免与新主库文件不匹配
      for (const ext of ['-wal', '-shm']) {
        const f = curDb + ext;
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
      fs.copyFileSync(result.filePaths[0], curDb);
      dbModule.init(dataDir);
      dbModule.initMatchWorker(curDb);
      return { ok: true, filePath: result.filePaths[0] };
    } catch (e) {
      // 回滚：还原旧库并重连
      try {
        if (fs.existsSync(bakDb)) fs.copyFileSync(bakDb, curDb);
        dbModule.init(dataDir);
      } catch { /* 尽力恢复 */ }
      return { ok: false, error: '恢复失败: ' + e.message };
    }
  });

  // IPC: 局域网共享开关
  ipcMain.handle('lan:toggle', async (event, enable) => {
    if (enable) return await lanServer.start(dbModule);
    return await lanServer.stop();
  });
  // IPC: 局域网共享状态
  ipcMain.handle('lan:status', () => lanServer.status());

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// P6-fix: 退出前关闭匹配引擎 Worker + checkpoint WAL 并关闭数据库，防止强杀/快速关闭导致 WAL 数据丢失
app.on('before-quit', () => {
  try { lanServer.stop(); } catch { /* 忽略 */ }
  try { dbModule.closeMatchWorker(); } catch { /* 忽略 */ }
  try { dbModule.close(); } catch { /* 忽略 */ }
});