@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"
chcp 65001 >nul
title EchoCore Backend Launcher

echo ============================================================
echo  EchoCore Backend Launcher
echo ============================================================
echo [INFO] Starting up...
echo [INFO] Current path: %cd%

:: ============================================================
:: 设置 PYTHONPATH 为当前目录（项目根目录）
:: ============================================================
set "PYTHONPATH=%~dp0"

:: ============================================================
:: 按需查找 Python 3.10+ 运行时：
::   1. 优先复用已有 runtime\python\python.exe
::   2. 否则复用本地虚拟环境 .venv\Scripts\python.exe
::   3. 否则检查系统 Python (>= 3.10，跳过 Windows Store 空壳)
::   4. 仅当以上均不满足时，按需自动下载轻量嵌入式 Python 运行时
:: ============================================================
set "RUNTIME_PYTHON=%~dp0runtime\python\python.exe"
set "VENV_PYTHON=%~dp0.venv\Scripts\python.exe"
set "PYTHON_CMD="
set "JUST_INSTALLED_RUNTIME=0"

:: 1. 检查已有嵌入式 runtime
if exist "%RUNTIME_PYTHON%" (
    echo [INFO] Using local embedded Python runtime...
    set "PYTHON_CMD=%RUNTIME_PYTHON%"
    goto :python_found
)

:: 2. 检查本地虚拟环境 .venv
if exist "%VENV_PYTHON%" (
    echo [INFO] Using local virtual environment (.venv)...
    set "PYTHON_CMD=%VENV_PYTHON%"
    goto :python_found
)

:: 3. 检查系统 Python (>= 3.10，跳过 Microsoft Store 空壳)
echo [INFO] Local runtime and .venv not found, checking system Python 3.10+...
for /f "delims=" %%P in ('where python 2^>nul') do (
    set "CANDIDATE_PY=%%~P"
    if /i "!CANDIDATE_PY:\WindowsApps\=!"=="!CANDIDATE_PY!" (
        "%%~P" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
        if not errorlevel 1 (
            set "PYTHON_CMD=%%~P"
            echo [INFO] Using system Python ^>= 3.10...
            goto :python_found
        )
    )
)

:: 4. 系统未安装 Python 3.10+，按需自动下载嵌入式运行时
echo.
echo [INFO] 未检测到 Python 3.10+，正在按需自动下载轻量嵌入式 Python 运行时（约 15MB 压缩包）...
call "%~dp0setup_runtime.bat" --auto
if errorlevel 1 (
    echo.
    echo [ERROR] 按需下载嵌入式 Python 运行时失败！
    echo [ERROR] 请检查网络连接后重试，或手动安装 Python 3.10+ 后再次运行 start.bat。
    echo.
    pause
    endlocal
    exit /b 1
)

if not exist "%RUNTIME_PYTHON%" (
    echo [ERROR] 嵌入式 Python 运行时安装后仍未找到: %RUNTIME_PYTHON%
    pause
    endlocal
    exit /b 1
)

set "PYTHON_CMD=%RUNTIME_PYTHON%"
set "JUST_INSTALLED_RUNTIME=1"

:python_found
:: 验证 PYTHON_CMD 是否有效
if not defined PYTHON_CMD (
    echo [ERROR] PYTHON_CMD is not set!
    pause
    endlocal
    exit /b 1
)

:: 显示 Python 版本
echo [INFO] Python: %PYTHON_CMD%
"%PYTHON_CMD%" --version

:: ============================================================
:: 安装/更新依赖（刚通过 setup_runtime.bat 安装完时跳过重复检查）
:: ============================================================
if "%JUST_INSTALLED_RUNTIME%"=="0" (
    echo [INFO] Checking dependencies...
    "%PYTHON_CMD%" -m pip install -r requirements.txt -q --disable-pip-version-check
    if errorlevel 1 (
        echo [WARN] 官方 PyPI 依赖检查失败，尝试使用清华镜像重试...
        "%PYTHON_CMD%" -m pip install -r requirements.txt -q --disable-pip-version-check -i https://pypi.tuna.tsinghua.edu.cn/simple --trusted-host pypi.tuna.tsinghua.edu.cn
    )
)

:: ============================================================
:: 启动服务
:: ============================================================
echo.
echo [INFO] Preparing to start EchoCore Manager...
echo [INFO] If "Uvicorn running..." appears, the startup is successful.
echo [INFO] Admin UI will open automatically in your browser...
echo ---------------------------------------------------

:: 获取配置的端口
set "MANAGER_PORT=3000"
for /f "tokens=2 delims=:, " %%I in ('findstr /i "manager_port" system_settings.json 2^>nul') do set "MANAGER_PORT=%%~I"
if not defined MANAGER_PORT set "MANAGER_PORT=3000"

:: 后台启动一个延迟任务,5秒后自动打开浏览器
start /b cmd /c "timeout /t 5 /nobreak >nul && start http://localhost:!MANAGER_PORT!/admin"

"%PYTHON_CMD%" manager.py

:: ============================================================
:: 程序退出
:: ============================================================
echo.
echo ---------------------------------------------------
echo [INFO] Program has stopped running.
endlocal
pause
