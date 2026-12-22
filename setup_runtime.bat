@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
title EchoCore Runtime Setup
set "AUTO_MODE=0"
if /i "%~1"=="--auto" set "AUTO_MODE=1"
if /i "%~1"=="/auto" set "AUTO_MODE=1"
cd /d "%~dp0" || goto :failed
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File ".\utils_admin\windows_runtime.ps1" -SetupOnly
if errorlevel 1 goto :failed
if "%AUTO_MODE%"=="0" pause
exit /b 0

:failed
echo [EchoCore] 安装失败。请保留上方提示，截图反馈。
if "%AUTO_MODE%"=="0" pause
exit /b 1
