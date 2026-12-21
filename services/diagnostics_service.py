"""
一键脱敏健康诊断服务 (EchoCore Doctor)

职责：
- 汇总运行环境、可选依赖、磁盘缓存体量、SQLite 状态、安全体检；
- 严格脱敏，绝不输出任何 API Key、密码或个人聊天正文，可直接用于社区排错与 Issue 反馈。
"""

from __future__ import annotations

import importlib.util
import os
import platform
import shutil
import sqlite3
import sys
from pathlib import Path
from typing import Any, Dict, List

from config import DATA_DIR, PLUGIN_ROOT, get_current_dirs, get_security_settings, init_settings
from utils import maintain_multi_dir_cache


def _dir_stats(path: str | Path) -> Dict[str, Any]:
    p = Path(path)
    if not p.exists() or not p.is_dir():
        return {"exists": False, "files": 0, "size_mb": 0.0}
    file_count = 0
    total_bytes = 0
    for root, _, names in os.walk(p):
        for name in names:
            try:
                total_bytes += os.path.getsize(os.path.join(root, name))
                file_count += 1
            except OSError:
                continue
    return {
        "exists": True,
        "files": file_count,
        "size_mb": round(total_bytes / (1024 * 1024), 3),
    }


def _check_sqlite_health() -> Dict[str, Any]:
    candidates = [
        Path(DATA_DIR) / "favorites.db",
        Path("data/favorites.db").resolve(),
    ]
    db_path = next((p for p in candidates if p.is_file()), candidates[0])
    if not db_path.is_file():
        return {"exists": False, "path_matches_data_dir": True, "journal_mode": None, "size_mb": 0.0}
    journal_mode = None
    busy_timeout = None
    try:
        conn = sqlite3.connect(str(db_path), timeout=2.0)
        try:
            journal_mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            busy_timeout = conn.execute("PRAGMA busy_timeout").fetchone()[0]
        finally:
            conn.close()
    except Exception as exc:
        return {"exists": True, "error": str(exc)}
    return {
        "exists": True,
        "path_matches_data_dir": db_path.resolve().parent == Path(DATA_DIR).resolve(),
        "journal_mode": journal_mode,
        "busy_timeout_ms": busy_timeout,
        "size_mb": round(db_path.stat().st_size / (1024 * 1024), 3),
    }


class DiagnosticsService:
    @staticmethod
    def collect_report() -> Dict[str, Any]:
        settings = init_settings()
        base_dir, cache_dir = get_current_dirs()
        sec = get_security_settings()

        deps = {}
        for mod in ("fastapi", "uvicorn", "httpx", "pydantic", "pydub", "psutil", "edge_tts"):
            deps[mod] = importlib.util.find_spec(mod) is not None
        deps["ffmpeg_in_path"] = shutil.which("ffmpeg") is not None

        cache_dirs = {
            "tts_cache": _dir_stats(cache_dir),
            "fulltext_audio": _dir_stats(Path(DATA_DIR) / "fulltext_audio"),
            "auto_phone_calls": _dir_stats(Path(cache_dir) / "auto_phone_calls"),
            "eavesdrop": _dir_stats(Path(cache_dir) / "eavesdrop"),
            "favorites_audio": _dir_stats(Path(DATA_DIR) / "favorites_audio"),
        }

        sqlite_info = _check_sqlite_health()
        warnings: List[str] = []
        if os.path.abspath(os.getcwd()) != os.path.abspath(PLUGIN_ROOT):
            warnings.append("当前进程工作目录与插件根目录不一致，建议在插件根目录启动后端。")
        if sqlite_info.get("exists") and str(sqlite_info.get("journal_mode", "")).lower() != "wal":
            warnings.append("SQLite 尚未启用 WAL 模式，多并发场景下存在锁库风险。")
        if not deps["ffmpeg_in_path"]:
            warnings.append("未在 PATH 中检测到 ffmpeg，MP3/重采样解码能力受限。")
        if not sec["enabled"]:
            warnings.append("未启用访问鉴权（本机使用无妨；若开启公网穿透 --share 强烈建议配置密码或 Token）。")
        if cache_dirs["fulltext_audio"]["size_mb"] > 500:
            warnings.append("全文合并音频目录占用超过 500MB，建议调用缓存清理接口回收。")

        return {
            "status": "ok",
            "runtime": {
                "python_version": sys.version.split()[0],
                "platform": platform.platform(),
                "cwd_matches_plugin_root": os.path.abspath(os.getcwd()) == os.path.abspath(PLUGIN_ROOT),
                "manager_port": settings.get("manager_port", 3000),
            },
            "dependencies": deps,
            "security_posture": {
                "auth_enabled": bool(sec["enabled"]),
                "has_admin_password": bool(sec["admin_password"]),
                "has_api_token": bool(sec["api_token"]),
                "protect_docs": bool(sec.get("protect_docs", True)),
                "protect_media": bool(sec.get("protect_media", True)),
            },
            "storage": {
                "base_dir_exists": os.path.isdir(base_dir),
                "caches": cache_dirs,
                "sqlite": sqlite_info,
            },
            "warnings": warnings,
        }

    @staticmethod
    def prune_caches(
        *,
        tts_cache_mb: float = 500.0,
        fulltext_mb: float = 500.0,
        auto_calls_mb: float = 200.0,
        eavesdrop_mb: float = 200.0,
    ) -> Dict[str, Any]:
        _, cache_dir = get_current_dirs()
        targets = {
            cache_dir: max(10.0, float(tts_cache_mb)),
            str(Path(DATA_DIR) / "fulltext_audio"): max(10.0, float(fulltext_mb)),
            str(Path(cache_dir) / "auto_phone_calls"): max(10.0, float(auto_calls_mb)),
            str(Path(cache_dir) / "eavesdrop"): max(10.0, float(eavesdrop_mb)),
        }
        return {"status": "ok", "pruned": maintain_multi_dir_cache(targets)}


diagnostics_service = DiagnosticsService()
