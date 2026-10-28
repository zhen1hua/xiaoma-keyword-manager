@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 小马过河关键词管理器 - 桌面版

if not exist "node_modules\electron\dist\electron.exe" (
  echo 首次运行，正在安装依赖（需要联网，约1-3分钟）...
  set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
  call npm install --registry=https://registry.npmmirror.com
)

echo 正在启动 小马过河关键词管理器 桌面版...
start "" "node_modules\electron\dist\electron.exe" .
exit