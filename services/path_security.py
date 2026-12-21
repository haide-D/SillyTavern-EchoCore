"""
统一路径安全与目录边界校验工具

防止目录穿越 (../)、绝对路径注入、Windows 盘符越界、空字节注入与前缀绕过 (如 /a/foo_secret 匹配 /a/foo)。
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Iterable, Optional
from urllib.parse import unquote


class PathSecurityError(ValueError):
    """非法路径访问异常"""


def _validate_segment(segment: str, allow_subpaths: bool = False) -> str:
    if segment is None:
        raise PathSecurityError("路径片段不能为空")
    text = str(segment)
    if "\x00" in text:
        raise PathSecurityError("路径包含非法空字节")
    decoded = unquote(text).strip()
    if not decoded or decoded in (".", ".."):
        raise PathSecurityError("非法路径片段")

    normalized = decoded.replace("\\", "/")
    if normalized.startswith("/") or (len(normalized) >= 2 and normalized[1] == ":"):
        raise PathSecurityError("禁止使用绝对路径")

    parts = [p for p in normalized.split("/") if p != ""]
    if not parts:
        raise PathSecurityError("路径片段为空")
    if not allow_subpaths and len(parts) > 1:
        raise PathSecurityError("不允许包含多级子路径")
    if any(p in (".", "..") for p in parts):
        raise PathSecurityError("检测到目录穿越片段")
    return "/".join(parts)


def sanitize_filename(filename: str) -> str:
    """严格校验单级文件名，拒绝任何目录分隔符或穿越片段。"""
    return _validate_segment(filename, allow_subpaths=False)


def resolve_safe_subpath(
    base_dir: str | os.PathLike,
    *relative_parts: str,
    allow_subpaths: bool = False,
) -> Path:
    """
    将相对路径片段安全拼接并解析至 base_dir 边界之内。
    若越界或包含非法字符，立即抛出 PathSecurityError。
    """
    if not base_dir:
        raise PathSecurityError("根目录未配置")
    if not relative_parts:
        raise PathSecurityError("缺少目标子路径")

    base_path = Path(base_dir).resolve()
    cleaned_parts = [_validate_segment(part, allow_subpaths=allow_subpaths) for part in relative_parts]
    candidate = base_path.joinpath(*cleaned_parts).resolve()

    try:
        candidate.relative_to(base_path)
    except ValueError as exc:
        raise PathSecurityError(f"路径越界访问被拦截: {candidate}") from exc

    if candidate == base_path:
        raise PathSecurityError("目标路径不能直接指向根目录")

    return candidate


def resolve_auto_call_audio(cache_dir: str | os.PathLike, speaker_name: str, filename: str) -> Path:
    """安全解析主动电话音频文件路径（供 manager.py 路由使用）。"""
    root = Path(cache_dir) / "auto_phone_calls"
    return resolve_safe_subpath(root, speaker_name, filename, allow_subpaths=False)


def resolve_eavesdrop_audio(candidate_dirs: Iterable[str | os.PathLike], filename: str) -> Optional[Path]:
    """在受信任的候选偷听目录中安全查找单个音频文件。"""
    safe_name = sanitize_filename(filename)
    for directory in candidate_dirs:
        if not directory:
            continue
        try:
            target = resolve_safe_subpath(directory, safe_name, allow_subpaths=False)
        except PathSecurityError:
            continue
        if target.exists() and target.is_file():
            return target
    return None
