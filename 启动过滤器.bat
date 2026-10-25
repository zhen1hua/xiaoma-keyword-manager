@echo off
chcp 65001 >nul
title 关键词管理器
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18 以上版本
  echo 下载地址: https://nodejs.org/
  pause
  exit /b 1
)

if not exist "data" mkdir data

echo 正在启动关键词管理器服务...
echo 浏览器将自动打开 http://localhost:3456
echo 关闭本窗口即可停止服务
echo.

rem 延时2秒后自动打开浏览器（后台子进程）
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3456"

node server.js
pause