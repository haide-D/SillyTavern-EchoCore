"""EchoCore 4.0 Open API v1 开放语音与系统路由 (/api/v1/*)。

严格遵循 management/architecture/echocore_v4_open_api.md 契约：
- GET  /api/v1/health
- GET  /api/v1/voices         (严禁泄露任何 API Key / Token / 密码)
- POST /api/v1/tts/speak      (复用现有各供应商合成服务与缓存)
- GET  /api/v1/audio/...      (安全回放受信任缓存目录内的已生成音频)
"""

from __future__ import annotations

import os
import re
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from config import (
    SOVITS_SPLIT_METHODS,
    apply_text_replacements,
    get_character_mappings,
    get_current_dirs,
    get_sovits_host,
    init_settings,
)
from phone_call_utils.response_parser import EmotionSegment
from phone_call_utils.tts_service import TTSService
from services.path_security import resolve_safe_subpath, PathSecurityError
from services.elevenlabs_service import elevenlabs_service
from services.emotion_service import EmotionService
from services.fish_audio_service import fish_audio_service
from services.minimax_service import minimax_service
from services.model_weight_service import model_weight_service
from services.tts_backends.edge_tts_backend import edge_tts_backend
from services.synthesis import PROVIDER_ALIASES, split_voice, synthesize_cloud, cached_sovits
from utils import maintain_cache_size, scan_audio_files

router = APIRouter(prefix="/api/v1")

_PUBLIC_VOICE_FIELDS = ("id", "name", "gender", "category", "description", "source", "tags", "languages")


class SpeakRequest(BaseModel):
    text: str = Field(..., min_length=1)
    speaker: Optional[str] = None
    emotion: Optional[str] = "default"
    provider: Optional[str] = None
    voice_id: Optional[str] = None
    lang: Optional[str] = None
    speed: Optional[float] = None
    force_regenerate: bool = False


def _sanitize_voice_list(voices: Any) -> List[Dict[str, Any]]:
    """仅保留公开音色元数据白名单字段，确保绝不泄露 API Key 或内部凭据。"""
    sanitized: List[Dict[str, Any]] = []
    if not isinstance(voices, list):
        return sanitized
    for item in voices:
        if not isinstance(item, dict) or not item.get("id"):
            continue
        entry: Dict[str, Any] = {}
        for field in _PUBLIC_VOICE_FIELDS:
            if field in item and item[field] is not None:
                entry[field] = item[field]
        entry.setdefault("name", str(entry["id"]))
        sanitized.append(entry)
    return sanitized


def _scan_gpt_sovits_models(base_dir: str) -> List[Dict[str, Any]]:
    models: List[Dict[str, Any]] = []
    if not base_dir or not os.path.isdir(base_dir):
        return models
    for folder_name in sorted(os.listdir(base_dir)):
        folder_path = os.path.join(base_dir, folder_name)
        if not os.path.isdir(folder_path):
            continue
        ref_dir = os.path.join(folder_path, "reference_audios")
        languages: List[str] = []
        emotions = set()
        if os.path.isdir(ref_dir):
            root_refs = scan_audio_files(ref_dir)
            if root_refs:
                languages.append("default")
                emotions.update(a.get("emotion") for a in root_refs if a.get("emotion"))
            with os.scandir(ref_dir) as it:
                for entry in it:
                    if not entry.is_dir():
                        continue
                    lang_key = "Chinese" if entry.name == "中文" else entry.name
                    emotions_subdir = os.path.join(entry.path, "emotions")
                    found = scan_audio_files(emotions_subdir) if os.path.isdir(emotions_subdir) else scan_audio_files(entry.path)
                    if found:
                        if lang_key not in languages:
                            languages.append(lang_key)
                        emotions.update(a.get("emotion") for a in found if a.get("emotion"))
        models.append({
            "id": folder_name,
            "name": folder_name,
            "languages": languages,
            "emotions": sorted(emotions) if emotions else ["default"],
        })
    return models


def _detect_active_provider(settings: Dict[str, Any]) -> str:
    explicit = settings.get("active_provider") or settings.get("tts_provider")
    if isinstance(explicit, str) and explicit.strip().lower() in PROVIDER_ALIASES:
        return PROVIDER_ALIASES[explicit.strip().lower()]
    if isinstance(settings.get("minimax_tts"), dict) and settings["minimax_tts"].get("enabled"):
        return "minimax"
    if isinstance(settings.get("fish_audio_tts"), dict) and settings["fish_audio_tts"].get("enabled"):
        return "fish_audio"
    if isinstance(settings.get("elevenlabs_tts"), dict) and settings["elevenlabs_tts"].get("api_key"):
        return "elevenlabs"
    return "gpt_sovits"


def _resolve_speak_route(req: SpeakRequest) -> Tuple[str, Optional[str], str]:
    """解析 (provider, voice_id_or_model, display_speaker)。"""
    mappings = get_character_mappings() or {}
    speaker = (req.speaker or "").strip()
    voice_id = (req.voice_id or "").strip() or None

    mapped = str(mappings.get(speaker) or "").strip()
    bound_provider, bound_voice = split_voice(mapped or speaker)
    inferred, voice = split_voice(voice_id)
    if req.provider:
        provider = PROVIDER_ALIASES.get(req.provider.strip().lower())
        if not provider:
            raise HTTPException(status_code=400, detail=f"不支持的 TTS 供应商: {req.provider}")
        if not voice_id and mapped and provider != bound_provider:
            raise HTTPException(400, "切换供应商时请指定对应的 voice_id")
    elif voice_id and (inferred != "gpt_sovits" or voice != voice_id):
        provider = inferred
    else:
        provider = bound_provider

    target = voice if voice_id else bound_voice
    if target:
        return provider, target, speaker or target
    if req.provider and not speaker and not voice_id and provider != "gpt_sovits":
        return provider, None, provider

    raise HTTPException(status_code=400, detail="请至少提供 speaker 或 provider + voice_id")


@router.get("/health")
def health():
    return {
        "status": "ok",
        "product": "EchoCore",
        "version": "4.0.1",
        "api_version": "v1",
        "capabilities": ["tts", "director", "batch_fulltext", "open_sdk", "edge_tts", "diagnostics"],
    }


@router.get("/voices")
def list_voices():
    """汇总全部可用音色与角色绑定映射（严格脱敏，不泄露任何 API Key）。"""
    settings = init_settings()
    base_dir = settings.get("base_dir", "")
    mappings = get_character_mappings() or {}

    doubao_raw: Any = []
    if isinstance(settings.get("doubao_tts"), dict):
        doubao_raw = settings["doubao_tts"].get("voices", [])
    elif isinstance(settings.get("provider_settings"), dict) and isinstance(settings["provider_settings"].get("doubao"), dict):
        doubao_raw = settings["provider_settings"]["doubao"].get("voices", [])

    return {
        "active_provider": _detect_active_provider(settings),
        "mappings": dict(mappings),
        "providers": {
            "gpt_sovits": _scan_gpt_sovits_models(base_dir),
            "minimax": _sanitize_voice_list(minimax_service.get_preset_voices()),
            "elevenlabs": _sanitize_voice_list(elevenlabs_service.voices()),
            "fish_audio": _sanitize_voice_list(fish_audio_service.get_preset_voices()),
            "doubao": _sanitize_voice_list(doubao_raw),
            "edge_tts": _sanitize_voice_list(edge_tts_backend.list_voices()),
        },
    }


@router.post("/tts/speak")
async def speak(req: SpeakRequest):
    """统一对外语音合成入口，自动路由并复用现有各供应商服务与本地缓存。"""
    text = apply_text_replacements(req.text).strip()
    if not text:
        raise HTTPException(status_code=400, detail="待合成文本不能为空")

    emotion = (req.emotion or "default").strip() or "default"
    speed = float(req.speed) if req.speed is not None else 1.0
    provider, target_voice, display_speaker = _resolve_speak_route(req)

    try:
        if provider == "doubao":
            raise HTTPException(501, "豆包 TTS 服务端暂未实现，请切换其他已配置供应商")
        if provider == "gpt_sovits":
            char_key = target_voice
            base_dir, cache_dir = get_current_dirs()
            resolve_safe_subpath(base_dir, char_key)
            ref_audio = EmotionService.select_ref_audio(char_key, emotion, prompt_lang=req.lang, direct=True)
            if not ref_audio:
                raise HTTPException(400, f"未找到角色/模型【{char_key}】对应的可用参考音频")
            service = TTSService(get_sovits_host())
            settings = {
                "text_lang": service.detect_text_language(text, req.lang or "zh"),
                "prompt_lang": service.detect_prompt_language(ref_audio, req.lang or "zh"),
            }
            method = init_settings().get("sovits_text_split_method")
            if method in SOVITS_SPLIT_METHODS:
                settings["text_split_method"] = method

            async def render():
                async with model_weight_service.use_model(char_key, "open_api_speak", direct=True) as switched:
                    if not switched:
                        raise HTTPException(503, "本地模型权重切换失败，已停止合成")
                    maintain_cache_size(cache_dir)
                    segment = EmotionSegment(text=text, emotion=emotion, speed=speed)
                    return await service.generate_audio(segment, ref_audio, settings)

            identity = dict(settings, text=text, emotion=emotion, speed=speed, model=target_voice,
                            speaker=display_speaker, ref=ref_audio.get("path"), prompt=ref_audio.get("text"))
            result = await cached_sovits(cache_dir, identity, render, force=req.force_regenerate)
        else:
            result = await synthesize_cloud(provider, text, target_voice, emotion, speed, force=req.force_regenerate)
        return {
            "status": "ok", "provider": provider, "speaker": display_speaker, "emotion": emotion,
            "audio_url": f"/api/v1/audio/{provider}/{result['filename']}",
            "cache_hit": bool(result.get("cached", False)),
        }
    except HTTPException:
        raise
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    except RuntimeError as err:
        raise HTTPException(status_code=502, detail=str(err)) from err
    except Exception as err:
        raise HTTPException(status_code=500, detail=f"语音合成失败: {type(err).__name__}: {err}") from err


@router.get("/audio/{provider}/{filename}")
@router.get("/audio/{filename}")
def serve_cached_audio(filename: str, provider: Optional[str] = None):
    """只允许读取供应商缓存下的普通音频文件。"""
    if provider and provider not in {"minimax", "elevenlabs", "fish_audio", "gpt_sovits", "edge_tts"}:
        raise HTTPException(400, "无效的语音供应商")
    if not re.fullmatch(r"[A-Za-z0-9_-]+[.](wav|mp3)", filename, re.I):
        raise HTTPException(400, "非法音频文件名")
    folders = {"minimax": "minimax", "fish_audio": "fish_audio"}
    roots = [folders.get(provider)] if provider else [None, *folders.values()]
    cache_dir = get_current_dirs()[1]
    for folder in roots:
        parts = (folder, filename) if folder else (filename,)
        try:
            path = resolve_safe_subpath(cache_dir, *parts)
        except PathSecurityError as exc:
            raise HTTPException(400, "非法缓存路径") from exc
        if path.is_file():
            media_type = "audio/mpeg" if path.suffix.lower() == ".mp3" else "audio/wav"
            return FileResponse(path, media_type=media_type, headers={"Cache-Control": "private, max-age=3600"})
    raise HTTPException(404, "找不到缓存音频")
