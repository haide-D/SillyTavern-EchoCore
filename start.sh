#!/bin/bash

# ============================================================
# EchoCore Backend Launcher (Linux / macOS / Termux / VPS)
# ============================================================

cd "$(dirname "$0")"

echo "============================================================"
echo "  🚀 EchoCore 后端启动器"
echo "============================================================"
echo "[INFO] 工作路径: $(pwd)"

export PYTHONPATH="$(pwd)"

# 1. 优先激活本地虚拟环境 (.venv)，否则检测系统 Python
PYTHON_CMD=""
if [ -f ".venv/bin/activate" ]; then
    echo "[INFO] 激活本地虚拟环境 (.venv)..."
    # shellcheck disable=SC1091
    source .venv/bin/activate
    PYTHON_CMD="python"
elif [ -x ".venv/bin/python" ]; then
    PYTHON_CMD=".venv/bin/python"
elif command -v python3 &> /dev/null; then
    PYTHON_CMD="python3"
elif command -v python &> /dev/null; then
    PYTHON_CMD="python"
else
    echo "[ERROR] 未检测到 Python 3，请先安装 Python 3.10+"
    echo "  Ubuntu/Debian: sudo apt update && sudo apt install python3 python3-pip python3-venv ffmpeg"
    echo "  macOS:         brew install python@3.10 ffmpeg"
    echo "  Termux (安卓): pkg install python ffmpeg clang"
    exit 1
fi

# 2. 校验 Python 版本 >= 3.10
if ! "$PYTHON_CMD" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" 2>/dev/null; then
    echo "[ERROR] 检测到 $($PYTHON_CMD --version 2>&1)，但 EchoCore 需要 Python 3.10 或更高版本。"
    echo "  Ubuntu/Debian: sudo apt update && sudo apt install python3 python3-pip python3-venv ffmpeg"
    echo "  macOS:         brew install python@3.10 ffmpeg"
    echo "  Termux (安卓): pkg install python ffmpeg clang"
    exit 1
fi

echo "[INFO] 使用 Python: $($PYTHON_CMD --version 2>&1)"

# 3. 依赖检查（官方源失败时自动回退清华镜像）
echo "[INFO] 正在检查/安装 Python 依赖..."
if ! "$PYTHON_CMD" -m pip install -r requirements.txt -q --disable-pip-version-check; then
    echo "[WARN] 官方 PyPI 安装失败，尝试使用清华镜像重试..."
    "$PYTHON_CMD" -m pip install -r requirements.txt -q --disable-pip-version-check \
        -i https://pypi.tuna.tsinghua.edu.cn/simple --trusted-host pypi.tuna.tsinghua.edu.cn
fi

# 4. 获取端口与网络信息
MANAGER_PORT=$(grep '"manager_port"' system_settings.json 2>/dev/null | grep -o '[0-9]\+' | head -n 1)
if [ -z "$MANAGER_PORT" ]; then
    MANAGER_PORT="3000"
fi

# 获取本机局域网 IP (兼容 Linux / macOS / Termux)
LOCAL_IP="127.0.0.1"
if command -v hostname &> /dev/null && hostname -I &> /dev/null; then
    LOCAL_IP=$(hostname -I | awk '{print $1}')
elif command -v ifconfig &> /dev/null; then
    LOCAL_IP=$(ifconfig | grep -Eo 'inet (addr:)?([0-9]*\.){3}[0-9]*' | grep -Eo '([0-9]*\.){3}[0-9]*' | grep -v '127.0.0.1' | head -n 1)
fi

echo ""
echo "[INFO] EchoCore 服务准备就绪！"
echo "  👉 本地管理面板: http://127.0.0.1:${MANAGER_PORT}/admin"
if [ "$LOCAL_IP" != "127.0.0.1" ] && [ -n "$LOCAL_IP" ]; then
    echo "  👉 局域网/远程:   http://${LOCAL_IP}:${MANAGER_PORT}/admin"
fi
echo "------------------------------------------------------------"

# 5. 非无头桌面环境下尝试自动打开浏览器
if [ -n "$DISPLAY" ] || [ "$(uname)" = "Darwin" ]; then
    (sleep 3 && (open "http://localhost:${MANAGER_PORT}/admin" 2>/dev/null || xdg-open "http://localhost:${MANAGER_PORT}/admin" 2>/dev/null)) &
fi

# 6. 运行 Manager
"$PYTHON_CMD" manager.py
