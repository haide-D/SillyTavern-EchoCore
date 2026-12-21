"""
零配置免费兜底 TTS 后端：Microsoft Edge-TTS 适配器

特点：
- 无需 GPU、无需付费 API Key，适合新用户 30 秒冷启动体验 EchoCore v4 自动导演与多角色配音；
- 支持自动语种匹配默认音色、情绪驱动语速/音高微调与本地隔离磁盘缓存；
- `edge-tts` 为可选依赖，未安装时不阻断服务启动，并可注入 communicator_factory 用于离线单测。
"""

from __future__ import annotations

import re
import hashlib
import importlib.util
import json
import os
import tempfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from config import get_current_dirs

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_JA_KANA_RE = re.compile(r"[\u3040-\u30ff\u31f0-\u31ff]")
_KO_RE = re.compile(r"[\uac00-\ud7af\u1100-\u11ff]")
_LATIN_RE = re.compile(r"[A-Za-z]")


def detect_language(text: str, default: str = "zh") -> str:
    """
    轻量零依赖语种检测，返回标准化短码: zh | ja | ko | en。
    """
    if not text or not str(text).strip():
        return default
    sample = str(text)
    kana_count = len(_JA_KANA_RE.findall(sample))
    ko_count = len(_KO_RE.findall(sample))
    cjk_count = len(_CJK_RE.findall(sample))
    latin_count = len(_LATIN_RE.findall(sample))

    # 含显著日文假名直接判定为日语（日语包含汉字 + 假名）
    if kana_count >= 2 and kana_count >= ko_count:
        return "ja"
    if ko_count >= 2 and ko_count >= cjk_count:
        return "ko"
    if cjk_count > 0 and cjk_count * 2 >= latin_count:
        return "zh"
    if latin_count > 0:
        return "en"
    return default


BUILTIN_EDGE_VOICES: List[Dict[str, Any]] = [
    {"id": "zh-CN-XiaoxiaoNeural", "name": "晓晓 (温暖女声)", "gender": "female", "lang": "zh", "category": "builtin"},
    {"id": "zh-CN-XiaoyiNeural", "name": "晓伊 (活泼女声)", "gender": "female", "lang": "zh", "category": "builtin"},
    {"id": "zh-CN-YunxiNeural", "name": "云希 (清朗男声)", "gender": "male", "lang": "zh", "category": "builtin"},
    {"id": "zh-CN-YunjianNeural", "name": "云健 (沉稳旁白男声)", "gender": "male", "lang": "zh", "category": "builtin"},
    {"id": "zh-CN-YunyangNeural", "name": "云扬 (播音腔男声)", "gender": "male", "lang": "zh", "category": "builtin"},
    {"id": "zh-TW-HsiaoChenNeural", "name": "曉臻 (台湾女声)", "gender": "female", "lang": "zh", "category": "builtin"},
    {"id": "ja-JP-NanamiNeural", "name": "Nanami (日语女声)", "gender": "female", "lang": "ja", "category": "builtin"},
    {"id": "ja-JP-KeitaNeural", "name": "Keita (日语男声)", "gender": "male", "lang": "ja", "category": "builtin"},
    {"id": "en-US-JennyNeural", "name": "Jenny (美式女声)", "gender": "female", "lang": "en", "category": "builtin"},
    {"id": "en-US-GuyNeural", "name": "Guy (美式男声)", "gender": "male", "lang": "en", "category": "builtin"},
]

_DEFAULT_VOICE_BY_LANG = {
    "zh": "zh-CN-XiaoxiaoNeural",
    "ja": "ja-JP-NanamiNeural",
    "en": "en-US-JennyNeural",
    "ko": "ko-KR-SunHiNeural",
}

# 将通用情绪映射到 Edge-TTS 稳定的 rate/pitch 偏移量
_EMOTION_PROSODY: Dict[str, Tuple[float, str]] = {
    "default": (1.0, "+0Hz"),
    "happy": (1.06, "+4Hz"),
    "excited": (1.12, "+6Hz"),
    "sad": (0.90, "-4Hz"),
    "angry": (1.08, "+3Hz"),
    "fear": (1.05, "+5Hz"),
    "tense": (1.05, "+2Hz"),
    "whisper": (0.88, "-3Hz"),
    "smug": (0.97, "+2Hz"),
}


def format_edge_rate(speed: float) -> str:
    clamped = max(0.5, min(2.0, float(speed or 1.0)))
    pct = int(round((clamped - 1.0) * 100))
    return f"+{pct}%" if pct >= 0 else f"{pct}%"


class EdgeTTSBackend:
    max_chars = 3000

    def __init__(self, communicator_factory: Optional[Callable[..., Any]] = None) -> None:
        self._communicator_factory = communicator_factory

    def list_voices(self) -> List[Dict[str, Any]]:
        return [dict(v) for v in BUILTIN_EDGE_VOICES]

    def _resolve_voice_id(self, text: str, voice_id: Optional[str]) -> str:
        clean = str(voice_id or "").strip()
        if clean.startswith("edge_tts:"):
            clean = clean[len("edge_tts:"):].strip()
        elif clean.startswith("edge:"):
            clean = clean[len("edge:"):].strip()
        if clean:
            return clean
        lang = detect_language(text)
        return _DEFAULT_VOICE_BY_LANG.get(lang, "zh-CN-XiaoxiaoNeural")

    def _resolve_prosody(self, emotion: str, speed: float) -> Tuple[str, str]:
        emo_speed, pitch = _EMOTION_PROSODY.get(str(emotion or "default").lower(), (1.0, "+0Hz"))
        effective_speed = float(speed or 1.0) * emo_speed
        return format_edge_rate(effective_speed), pitch

    def _cache_path(self, text: str, voice_id: Optional[str], emotion: str, speed: float) -> Tuple[str, Path, str, str, str]:
        resolved_voice = self._resolve_voice_id(text, voice_id)
        rate, pitch = self._resolve_prosody(emotion, speed)
        identity = json.dumps(
            ["edge_tts", resolved_voice, text.strip(), rate, pitch],
            ensure_ascii=False,
        )
        filename = f"edge_{hashlib.sha256(identity.encode('utf-8')).hexdigest()}.mp3"
        _, cache_dir = get_current_dirs()
        return resolved_voice, Path(cache_dir) / filename, filename, rate, pitch

    def check_cache(
        self,
        text: str,
        voice_id: Optional[str] = None,
        emotion: str = "default",
        speed: float = 1.0,
        **kwargs: Any,
    ) -> Tuple[bool, str, str]:
        _, path, filename, _, _ = self._cache_path(text, voice_id, emotion, speed)
        cached = path.is_file() and path.stat().st_size > 128
        return cached, filename, str(path)

    def health_check(self) -> Dict[str, Any]:
        installed = self._communicator_factory is not None or importlib.util.find_spec("edge_tts") is not None
        return {
            "provider": "edge_tts",
            "available": installed,
            "reason": "ready" if installed else "未安装可选依赖 edge-tts（可执行 pip install edge-tts 启用零配置免费语音）",
        }

    async def synthesize(
        self,
        text: str,
        voice_id: Optional[str] = None,
        emotion: str = "default",
        speed: float = 1.0,
        force_regenerate: bool = False,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        clean_text = str(text or "").strip()
        if not clean_text:
            raise ValueError("待合成文本不能为空")
        if len(clean_text) > self.max_chars:
            raise ValueError(f"Edge-TTS 单段文本上限为 {self.max_chars} 字符")

        resolved_voice, path, filename, rate, pitch = self._cache_path(clean_text, voice_id, emotion, speed)
        if not force_regenerate and path.is_file() and path.stat().st_size > 128:
            return {
                "provider": "edge_tts",
                "voice_id": resolved_voice,
                "filename": filename,
                "file_path": str(path),
                "cached": True,
                "audio_bytes": path.read_bytes(),
            }

        factory = self._communicator_factory
        if factory is None:
            try:
                import edge_tts  # type: ignore
                factory = edge_tts.Communicate
            except ImportError as exc:
                raise RuntimeError(
                    "尚未安装 edge-tts 依赖，请先运行 `pip install edge-tts` 后重试"
                ) from exc

        path.parent.mkdir(parents=True, exist_ok=True)
        temp_path = None
        try:
            with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".mp3.tmp", delete=False) as tf:
                temp_path = tf.name

            communicator = factory(clean_text, voice=resolved_voice, rate=rate, pitch=pitch)
            await communicator.save(temp_path)

            audio_bytes = Path(temp_path).read_bytes()
            if len(audio_bytes) < 64:
                raise RuntimeError("Edge-TTS 返回音频数据过短或为空")
            os.replace(temp_path, path)
            temp_path = None
        finally:
            if temp_path and os.path.exists(temp_path):
                try:
                    os.unlink(temp_path)
                except OSError:
                    pass

        return {
            "provider": "edge_tts",
            "voice_id": resolved_voice,
            "filename": filename,
            "file_path": str(path),
            "cached": False,
            "audio_bytes": audio_bytes,
        }


edge_tts_backend = EdgeTTSBackend()
