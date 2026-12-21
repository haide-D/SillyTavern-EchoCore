"""朗读、开放 API 和电话共用的供应商选择、缓存和合成。"""
import hashlib
import json
import os
import tempfile
from pathlib import Path

from services.elevenlabs_service import elevenlabs_service
from services.fish_audio_service import fish_audio_service
from services.minimax_service import minimax_service
from services.tts_backends.edge_tts_backend import edge_tts_backend


PROVIDER_ALIASES = {
    "gpt_sovits": "gpt_sovits",
    "sovits": "gpt_sovits",
    "gpt-sovits": "gpt_sovits",
    "elevenlabs": "elevenlabs",
    "elevenlabs_tts": "elevenlabs",
    "minimax": "minimax",
    "minimax_tts": "minimax",
    "fish": "fish_audio",
    "fish_audio": "fish_audio",
    "fish_audio_tts": "fish_audio",
    "doubao": "doubao",
    "doubao_tts": "doubao",
    "edge": "edge_tts",
    "edge_tts": "edge_tts",
}

def split_voice(target):
    raw = str(target or "").strip()
    if raw.startswith("minimax_"):
        return "minimax", raw[8:].strip()
    prefix, sep, voice = raw.partition(":")
    if sep and prefix.lower() in PROVIDER_ALIASES:
        return PROVIDER_ALIASES[prefix.lower()], voice.strip()
    return "gpt_sovits", raw


async def synthesize_cloud(provider, text, voice_id, emotion, speed, *, check_only=False, force=False):
    service = {"minimax": minimax_service, "elevenlabs": elevenlabs_service,
               "fish_audio": fish_audio_service, "edge_tts": edge_tts_backend}[provider]
    if check_only:
        if provider == "minimax" and not voice_id:
            voice_id = "female-shaonv"
        cached, filename, _ = service.check_cache(text=text, voice_id=voice_id, emotion=emotion, speed=speed)
        return {"cached": cached, "filename": filename}
    if provider == "elevenlabs":
        return await service.generate_audio(text, voice_id, emotion, speed, force_regenerate=force)
    generate = service.synthesize if provider == "edge_tts" else service.generate_audio
    return await generate(text=text, voice_id=voice_id, emotion=emotion, speed=speed, force_regenerate=force)


async def cached_sovits(cache_dir, params, render, *, check_only=False, force=False):
    """缓存身份覆盖实际推理参数与模型。仅在生成完成后原子替换音频。"""
    identity = json.dumps(params, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    path = Path(cache_dir) / (hashlib.sha256(identity.encode()).hexdigest() + ".wav")
    hit = path.is_file() and path.stat().st_size > 0
    result = {"filename": path.name, "file_path": str(path), "cached": hit and not force}
    if check_only or result["cached"]:
        return result
    path.parent.mkdir(parents=True, exist_ok=True)
    audio = await render()
    tmp = tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False)
    try:
        with tmp:
            tmp.write(audio)
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
    return result
