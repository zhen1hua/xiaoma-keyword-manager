// ============================================================
// 小马过河关键词管理器 - Electron 主进程
// ============================================================
const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const dbModule = require('./db');
const lanServer = require('./server');

let mainWindow = null;
let tray = null;
let isQuitting = false; // 仅托盘"退出"时为 true，允许真正关闭
let hasShownTrayHint = false; // 首次隐藏到托盘时气泡提示（只提示一次）

// 首次隐藏到托盘时显示气泡提示，让用户知道软件仍在后台运行
function showTrayHintOnce() {
  if (hasShownTrayHint || !tray) return;
  hasShownTrayHint = true;
  try {
    tray.displayBalloon({
      title: '小马过河关键词管理器仍在运行',
      content: '软件已最小化到系统托盘，双击托盘图标可重新打开。如需完全退出，请右键托盘图标选择"退出"。',
      iconType: 'info'
    });
  } catch { /* 部分平台不支持气泡，忽略 */ }
}

// 数据目录：打包后放 exe 同级（方便用户备份数据），开发时放项目目录
function getDataDir() {
  if (app.isPackaged) {
    return path.join(path.dirname(process.execPath), 'data');
  }
  return path.join(__dirname, 'data');
}

// ---- 系统托盘：最小化/关闭均隐藏到托盘，仅托盘右键可退出 ----
// 运行时生成 PNG 图标（不依赖外部图标文件，打包后同样可用）
function buildPng(width, height, rgba) {
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function createTrayIcon() {
  const S = 32, cx = (S - 1) / 2, cy = (S - 1) / 2;
  const px = Buffer.alloc(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const i = (y * S + x) * 4;
      const dx = x - cx, dy = y - cy, dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= 14) { // 深蓝圆底
        px[i] = 0x25; px[i + 1] = 0x63; px[i + 2] = 0xeb; px[i + 3] = 255;
        if (dist <= 6) { // 中心白色圆点（"聚焦/筛选"意象）
          px[i] = 255; px[i + 1] = 255; px[i + 2] = 255;
        }
      } else {
        px[i + 3] = 0; // 圆外透明
      }
    }
  }
  return nativeImage.createFromBuffer(buildPng(S, S, px));
}
function createTray() {
  tray = new Tray(createTrayIcon());
  const menu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showMainWindow() },
    { type: 'separator' },
    { label: '退出小马过河关键词管理器', click: () => { isQuitting = true; app.quit(); } }
  ]);
  tray.setToolTip('小马过河关键词管理器（双击打开）');
  tray.setContextMenu(menu);
  tray.on('double-click', () => showMainWindow());
  tray.on('click', () => showMainWindow());
}
function showMainWindow() {
  if (!mainWindow) { createWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: '小马过河关键词管理器 v' + app.getVersion(),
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
  // 最小化 → 隐藏到系统托盘（不占任务栏）
  mainWindow.on('minimize', (e) => {
    e.preventDefault();
    mainWindow.hide();
    showTrayHintOnce();
  });
  // 关闭按钮 → 隐藏到系统托盘；仅托盘"退出"时真正关闭
  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
      showTrayHintOnce();
    }
  });
}

// ---- 单实例锁：同一时刻只允许运行一个实例 ----
// 第二个实例启动时直接退出；已运行实例收到 second-instance 事件后弹出主窗口
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  console.log('小马过河关键词管理器已在运行，本次启动自动退出。');
  app.quit();
} else {
  app.on('second-instance', () => {
    // 用户再次双击了 exe/快捷方式：把可能隐藏在托盘的主窗口弹出来
    showMainWindow();
  });
}

app.whenReady().then(() => {
  if (!gotTheLock) return; // 双重保险：未获得单实例锁时不初始化任何资源
  const dbPath = dbModule.init(getDataDir(), { skipDefaults: app.isPackaged });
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
      dbModule.init(dataDir, { skipDefaults: app.isPackaged });
      dbModule.initMatchWorker(curDb);
      return { ok: true, filePath: result.filePaths[0] };
    } catch (e) {
      // 回滚：还原旧库并重连
      try {
        if (fs.existsSync(bakDb)) fs.copyFileSync(bakDb, curDb);
        dbModule.init(dataDir, { skipDefaults: app.isPackaged });
      } catch { /* 尽力恢复 */ }
      return { ok: false, error: '恢复失败: ' + e.message };
    }
  });

  // IPC: 局域网共享开关（端口从用户设置读取，默认3456）
  ipcMain.handle('lan:toggle', async (event, enable) => {
    if (enable) {
      const port = parseInt(dbModule.getSetting('lan_port', '3456'), 10);
      return await lanServer.start(dbModule, (port >= 1024 && port <= 65535) ? port : 3456);
    }
    return await lanServer.stop();
  });
  // IPC: 局域网共享状态
  ipcMain.handle('lan:status', () => lanServer.status());

  // IPC: 开机自动启动（写入系统注册表，仅打包版生效）
  ipcMain.handle('app:setAutoLaunch', (event, enable) => {
    app.setLoginItemSettings({ openAtLogin: !!enable });
    return { ok: true, enabled: app.getLoginItemSettings().openAtLogin };
  });
  ipcMain.handle('app:getAutoLaunch', () => {
    return { enabled: !!app.getLoginItemSettings().openAtLogin };
  });

  createWindow();
  createTray();

  // 启动时自动开启局域网共享（默认关闭，可在设置中开启）
  if (dbModule.getSetting('lan_auto_start', '0') === '1') {
    const port = parseInt(dbModule.getSetting('lan_port', '3456'), 10);
    lanServer.start(dbModule, (port >= 1024 && port <= 65535) ? port : 3456)
      .then(r => { if (r.ok) console.log('局域网共享已自动开启，端口:', r.port); })
      .catch(e => console.error('局域网共享自动开启失败:', e.message));
  }

  app.on('activate', () => {
    showMainWindow();
  });
});

app.on('window-all-closed', () => {
  // 托盘常驻模式：窗口全部关闭后应用保持运行，仅托盘右键"退出"可退出
});

// P6-fix: 退出前关闭匹配引擎 Worker + checkpoint WAL 并关闭数据库，防止强杀/快速关闭导致 WAL 数据丢失
app.on('before-quit', () => {
  try { tray && tray.destroy(); } catch { /* 忽略 */ }
  try { lanServer.stop(); } catch { /* 忽略 */ }
  try { dbModule.closeMatchWorker(); } catch { /* 忽略 */ }
  try { dbModule.close(); } catch { /* 忽略 */ }
});