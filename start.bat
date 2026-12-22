@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
title EchoCore Backend Launcher
cd /d "%~dp0" || goto :failed
echo [EchoCore] 正在检查启动环境，请稍候...
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File ".\utils_admin\windows_runtime.ps1"
if errorlevel 1 goto :failed
exit /b 0

:failed
echo [EchoCore] 启动失败。请保留上方提示，截图反馈。
pause
exit /b 1
