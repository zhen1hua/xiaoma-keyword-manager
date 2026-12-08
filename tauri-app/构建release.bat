@echo off
chcp 65001 >nul
echo ========================================
echo   小马过河关键词管理器 - Release 构建
echo ========================================
echo.

set CARGO=C:\Users\qjh\.cargo\bin\cargo.exe
set RELEASE_DIR=%~dp0src-tauri\target\release

echo [1/3] 正在构建 release 版本（约4分钟）...
cd /d "%~dp0src-tauri"
%CARGO% build --release
if errorlevel 1 (
    echo 构建失败！
    pause
    exit /b 1
)

echo.
echo [2/3] 正在重命名 exe...
if exist "%RELEASE_DIR%\keyword-filter.exe" (
    copy /y "%RELEASE_DIR%\keyword-filter.exe" "%RELEASE_DIR%\小马过河关键词管理器.exe" >nul
    echo 已生成：小马过河关键词管理器.exe
) else (
    echo 未找到 keyword-filter.exe
    pause
    exit /b 1
)

echo.
echo [3/3] 构建完成！
echo 产物位置：%RELEASE_DIR%\小马过河关键词管理器.exe
echo.
pause