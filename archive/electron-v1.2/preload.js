// ============================================================
// 小马过河关键词管理器 - Preload 桥接
// 安全地将主进程能力暴露给渲染进程
// ============================================================
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // 统一 API 入口：调用 db.handleAPI(action, params)
  invoke: (action, params) => ipcRenderer.invoke('api:invoke', action, params),
  // 保存导出文件（系统保存对话框）
  saveExport: (data) => ipcRenderer.invoke('dialog:saveExport', data),
  // 一键备份数据库
  backupDB: () => ipcRenderer.invoke('db:backup'),
  // 从备份文件恢复数据库
  restoreDB: () => ipcRenderer.invoke('db:restore'),
  // 局域网共享
  lanToggle: (enable) => ipcRenderer.invoke('lan:toggle', enable),
  lanStatus: () => ipcRenderer.invoke('lan:status'),
  // 开机自动启动
  setAutoLaunch: (enable) => ipcRenderer.invoke('app:setAutoLaunch', enable),
  getAutoLaunch: () => ipcRenderer.invoke('app:getAutoLaunch')
});