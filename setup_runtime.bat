@echo off
setlocal EnableDelayedExpansion
:: ============================================================
:: EchoCore 按需本地运行时安装脚本
:: 按需自动下载本地运行环境（仅当系统无 Python 3.10+ 且需要本地启动时调用）
:: 支持参数: --auto 或 /auto （非交互静默模式，结束不暂停，返回标准退出码）
:: ============================================================
cd /d "%~dp0"
chcp 65001 >nul
title EchoCore On-Demand Python Runtime Setup

set "AUTO_MODE=0"
:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--auto" set "AUTO_MODE=1"
if /i "%~1"=="/auto" set "AUTO_MODE=1"
shift
goto :parse_args
:args_done

set "RUNTIME_DIR=%~dp0runtime\python"
set "PYTHON_VERSION=3.10.11"
set "PYTHON_ZIP=python-%PYTHON_VERSION%-embed-amd64.zip"
set "PYTHON_URL=https://www.python.org/ftp/python/%PYTHON_VERSION%/%PYTHON_ZIP%"
set "PYTHON_MIRROR_URL=https://mirrors.huaweicloud.com/python/%PYTHON_VERSION%/%PYTHON_ZIP%"
set "GET_PIP_URL=https://bootstrap.pypa.io/get-pip.py"
set "TSINGHUA_PYPI=https://pypi.tuna.tsinghua.edu.cn/simple"

echo ============================================================
echo  EchoCore Embedded Python Runtime Setup (On-Demand)
echo ============================================================
echo.

:: 1. 创建目录
if not exist "%RUNTIME_DIR%" (
    echo [1/5] Creating runtime directory: %RUNTIME_DIR%
    mkdir "%RUNTIME_DIR%"
    if errorlevel 1 (
        echo [ERROR] Failed to create directory: %RUNTIME_DIR%
        goto :fail
    )
) else (
    echo [1/5] Runtime directory already exists.
)

:: 2. 检查是否已经解压
if exist "%RUNTIME_DIR%\python.exe" (
    echo [2/5] Embedded Python already exists, skipping download...
    goto :setup_pip
)

:: 3. 下载 Python Embedded（优先官方源，失败自动尝试国内镜像）
echo [2/5] Downloading Python %PYTHON_VERSION% Embedded (~10-15MB)...
echo       URL: %PYTHON_URL%
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri '%PYTHON_URL%' -OutFile '%RUNTIME_DIR%\%PYTHON_ZIP%'"
if errorlevel 1 (
    echo [WARN] 官方源下载失败，正在自动回退至国内镜像源...
    echo        Mirror URL: %PYTHON_MIRROR_URL%
    if exist "%RUNTIME_DIR%\%PYTHON_ZIP%" del /q "%RUNTIME_DIR%\%PYTHON_ZIP%" >nul 2>nul
    powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri '%PYTHON_MIRROR_URL%' -OutFile '%RUNTIME_DIR%\%PYTHON_ZIP%'"
    if errorlevel 1 (
        echo [ERROR] Python Embedded 下载失败！请检查网络，或手动下载并解压到 %RUNTIME_DIR%：
        echo         官方源: %PYTHON_URL%
        echo         国内镜像: %PYTHON_MIRROR_URL%
        if exist "%RUNTIME_DIR%\%PYTHON_ZIP%" del /q "%RUNTIME_DIR%\%PYTHON_ZIP%" >nul 2>nul
        goto :fail
    )
)

:: 4. 解压
echo [3/5] Extracting Python %PYTHON_VERSION%...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -Path '%RUNTIME_DIR%\%PYTHON_ZIP%' -DestinationPath '%RUNTIME_DIR%' -Force"
if errorlevel 1 (
    echo [ERROR] 解压 %PYTHON_ZIP% 失败！
    if exist "%RUNTIME_DIR%\%PYTHON_ZIP%" del /q "%RUNTIME_DIR%\%PYTHON_ZIP%" >nul 2>nul
    goto :fail
)
if exist "%RUNTIME_DIR%\%PYTHON_ZIP%" del /q "%RUNTIME_DIR%\%PYTHON_ZIP%" >nul 2>nul

if not exist "%RUNTIME_DIR%\python.exe" (
    echo [ERROR] 解压完成但未找到 %RUNTIME_DIR%\python.exe！
    goto :fail
)

:setup_pip
:: 5. 修改 ._pth 文件以启用 import site
echo [4/5] Enabling import site and pip support...
set "PTH_FILE=%RUNTIME_DIR%\python310._pth"
if exist "%PTH_FILE%" (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "(Get-Content '%PTH_FILE%') -replace '#import site', 'import site' | Set-Content '%PTH_FILE%'"
    if errorlevel 1 (
        echo [ERROR] 修改 %PTH_FILE% 失败！
        goto :fail
    )
)

:: 6. 安装 pip（优先官方源，失败自动重试清华镜像）
if not exist "%RUNTIME_DIR%\Scripts\pip.exe" (
    echo [5/5] Installing pip...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -Uri '%GET_PIP_URL%' -OutFile '%RUNTIME_DIR%\get-pip.py'"
    if errorlevel 1 (
        echo [ERROR] 下载 get-pip.py 失败：%GET_PIP_URL%
        goto :fail
    )
    "%RUNTIME_DIR%\python.exe" "%RUNTIME_DIR%\get-pip.py" --no-warn-script-location
    if errorlevel 1 (
        echo [WARN] 官方源安装 pip 失败，正在自动重试清华镜像 (%TSINGHUA_PYPI%)...
        "%RUNTIME_DIR%\python.exe" "%RUNTIME_DIR%\get-pip.py" --no-warn-script-location -i "%TSINGHUA_PYPI%" --trusted-host pypi.tuna.tsinghua.edu.cn
        if errorlevel 1 (
            echo [ERROR] pip 安装失败，请检查网络连接。
            if exist "%RUNTIME_DIR%\get-pip.py" del /q "%RUNTIME_DIR%\get-pip.py" >nul 2>nul
            goto :fail
        )
    )
    if exist "%RUNTIME_DIR%\get-pip.py" del /q "%RUNTIME_DIR%\get-pip.py" >nul 2>nul
) else (
    echo [5/5] pip already installed.
)

:: 7. 安装项目依赖（优先官方源，失败自动重试清华镜像）
echo.
echo [INFO] Installing project dependencies from requirements.txt...
"%RUNTIME_DIR%\python.exe" -m pip install -r "%~dp0requirements.txt" --no-warn-script-location
if errorlevel 1 (
    echo [WARN] 官方 PyPI 安装依赖失败，正在自动重试清华镜像 (%TSINGHUA_PYPI%)...
    "%RUNTIME_DIR%\python.exe" -m pip install -r "%~dp0requirements.txt" -i "%TSINGHUA_PYPI%" --trusted-host pypi.tuna.tsinghua.edu.cn --no-warn-script-location
    if errorlevel 1 (
        echo [ERROR] 依赖安装失败！您也可稍后手动运行：
        echo         "%RUNTIME_DIR%\python.exe" -m pip install -r requirements.txt -i %TSINGHUA_PYPI%
        goto :fail
    )
)

echo.
echo ============================================================
echo  EchoCore On-Demand Runtime Setup Complete!
echo ============================================================
echo.
echo  Runtime location: %RUNTIME_DIR%
echo  Python version:   %PYTHON_VERSION%
echo  Note: This runtime is downloaded on demand for local startup only
echo        and is excluded from Git via .gitignore.
echo.
if "%AUTO_MODE%"=="0" pause
endlocal
exit /b 0

:fail
echo.
echo [ERROR] EchoCore 本地运行时安装未完成。
if "%AUTO_MODE%"=="0" pause
endlocal
exit /b 1
