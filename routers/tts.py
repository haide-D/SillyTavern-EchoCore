import os
from services.synthesis import PROVIDER_ALIASES, split_voice, synthesize_cloud, cached_sovits
import httpx
from services.local_http import model_trust_env
from services.sovits_paths import map_sovits_audio_params
from services.path_security import resolve_safe_subpath, PathSecurityError
from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from typing import Optional, Union, List
from pydantic import BaseModel

from config import (
    SOVITS_SPLIT_METHODS,
    init_settings,
    get_current_dirs,
    get_sovits_host,
    apply_text_replacements,
    resolve_effective_secret,
    _safe_load_for_update,
)
from utils import maintain_cache_size


router = APIRouter()
from routers.elevenlabs import router as elevenlabs_router
router.include_router(elevenlabs_router)


class TTSRequest(BaseModel):
    """完整的GPT-SoVITS TTS请求参数"""
    # 必需参数
    text: str
    text_lang: str
    ref_audio_path: str
    prompt_lang: str
    prompt_text: str = ""
    
    # 情绪与声线身份参数(用于缓存隔离与原子切模)
    emotion: Optional[str] = "default"
    model_name: Optional[str] = None
    speaker: Optional[str] = None
    gpt_path: Optional[str] = None
    sovits_path: Optional[str] = None
    
    # 可选参数(带默认值)
    aux_ref_audio_paths: Optional[List[str]] = None
    top_k: int = 5
    top_p: float = 1.0
    temperature: float = 1.0
    text_split_method: str = "cut5"
    batch_size: int = 1
    batch_threshold: float = 0.75
    split_bucket: bool = True
    speed_factor: float = 1.0
    fragment_interval: float = 0.3
    seed: int = -1
    parallel_infer: bool = True
    repetition_penalty: float = 1.35
    sample_steps: int = 32
    super_sampling: bool = False
    streaming_mode: Union[bool, int] = False
    overlap_length: int = 2
    min_chunk_length: int = 16

@router.get("/proxy_set_gpt_weights")
async def proxy_set_gpt_weights(weights_path: str):
    """
    切换 GPT 权重（通过统一的 ModelWeightService，带锁保护）
    """
    from services.model_weight_service import model_weight_service
    
    async with model_weight_service.acquire_lock("set_gpt_weights"):
        result = await model_weight_service.set_gpt_weights(weights_path, skip_if_same=False)
    
    if not result["success"]:
        if "不存在" in result["message"]:
            raise HTTPException(status_code=400, detail=result["message"])
        elif "无法连接" in result["message"]:
            raise HTTPException(status_code=503, detail=result["message"])
        elif "超时" in result["message"]:
            raise HTTPException(status_code=503, detail=result["message"])
        else:
            raise HTTPException(status_code=500, detail=f"GPT 权重切换失败: {result['message']}")
    
    return {"status": 200, "detail": result["message"]}

@router.get("/proxy_set_sovits_weights")
async def proxy_set_sovits_weights(weights_path: str):
    """
    切换 SoVITS 权重（通过统一的 ModelWeightService，带锁保护）
    """
    from services.model_weight_service import model_weight_service
    
    async with model_weight_service.acquire_lock("set_sovits_weights"):
        result = await model_weight_service.set_sovits_weights(weights_path, skip_if_same=False)
    
    if not result["success"]:
        if "不存在" in result["message"]:
            raise HTTPException(status_code=400, detail=result["message"])
        elif "无法连接" in result["message"]:
            raise HTTPException(status_code=503, detail=result["message"])
        elif "超时" in result["message"]:
            raise HTTPException(status_code=503, detail=result["message"])
        else:
            raise HTTPException(status_code=500, detail=f"SoVITS 权重切换失败: {result['message']}")
    
    return {"status": 200, "detail": result["message"]}

class MiniMaxTestRequest(BaseModel):
    api_key: str
    group_id: Optional[str] = ""
    api_url: Optional[str] = "https://api.minimax.chat/v1/t2a_v2"


class MiniMaxVoiceItem(BaseModel):
    id: str
    name: str
    gender: Optional[str] = "female"
    category: Optional[str] = "custom"
    description: Optional[str] = "用户自定义克隆音色"


class MiniMaxPreviewRequest(BaseModel):
    voice_id: str
    text: Optional[str] = "主人，您好！这是我的MiniMax语音合成试听效果。"
    speed: Optional[float] = 1.0


@router.post("/tts/minimax/test")
async def test_minimax(req: MiniMaxTestRequest):
    """测试 MiniMax API Key 与 Group ID 连通性"""
    from services.minimax_service import minimax_service
    stored_key = init_settings().get("minimax_tts", {}).get("api_key", "")
    effective_key = resolve_effective_secret(req.api_key, stored_key)
    return await minimax_service.test_credentials(effective_key, req.group_id, req.api_url)


@router.get("/tts/minimax/voices")
def get_minimax_voices():
    """获取 MiniMax 可用音色列表 (官方预设 + 用户自定义)"""
    from services.minimax_service import minimax_service
    return {
        "status": "success",
        "voices": minimax_service.get_preset_voices()
    }


@router.post("/tts/minimax/voices")
def add_minimax_voice(voice: MiniMaxVoiceItem):
    """添加或更新 MiniMax 自定义音色"""
    from config import save_json, SETTINGS_FILE, init_settings
    settings = _safe_load_for_update(SETTINGS_FILE)
    if "minimax_tts" not in settings:
        settings["minimax_tts"] = {}
    if "custom_voices" not in settings["minimax_tts"]:
        settings["minimax_tts"]["custom_voices"] = []
    
    custom_list = settings["minimax_tts"]["custom_voices"]
    voice_dict = {
        "id": voice.id.strip(),
        "name": voice.name.strip() or voice.id.strip(),
        "gender": voice.gender or "female",
        "category": "custom",
        "description": voice.description or "用户自定义克隆音色"
    }
    
    found = False
    for idx, item in enumerate(custom_list):
        if isinstance(item, dict) and item.get("id") == voice_dict["id"]:
            custom_list[idx] = voice_dict
            found = True
            break
    if not found:
        custom_list.append(voice_dict)
    
    save_json(SETTINGS_FILE, settings)
    init_settings()
    from services.minimax_service import minimax_service
    return {
        "status": "success",
        "message": f"声线「{voice_dict['name']}」已成功保存至 MiniMax 音色库",
        "voices": minimax_service.get_preset_voices()
    }


@router.delete("/tts/minimax/voices/{voice_id}")
def delete_minimax_voice(voice_id: str):
    """删除 MiniMax 自定义音色"""
    from config import save_json, SETTINGS_FILE, init_settings
    settings = _safe_load_for_update(SETTINGS_FILE)
    clean_id = voice_id.strip()
    if clean_id.startswith("minimax:"):
        clean_id = clean_id[len("minimax:"):].strip()

    if "minimax_tts" in settings and "custom_voices" in settings["minimax_tts"]:
        settings["minimax_tts"]["custom_voices"] = [
            v for v in settings["minimax_tts"]["custom_voices"] 
            if isinstance(v, dict) and v.get("id") != clean_id
        ]
        save_json(SETTINGS_FILE, settings)
        init_settings()
    from services.minimax_service import minimax_service
    return {
        "status": "success",
        "message": "音色已从自定义库移除",
        "voices": minimax_service.get_preset_voices()
    }


@router.post("/tts/minimax/preview")
async def preview_minimax_voice(req: MiniMaxPreviewRequest):
    """快速试听指定 MiniMax 声线"""
    from services.minimax_service import minimax_service
    try:
        result = await minimax_service.generate_audio(
            text=req.text or "主人，您好！这是我的MiniMax语音合成试听效果。",
            voice_id=req.voice_id,
            speed=req.speed or 1.0
        )
        custom_headers = {
            "X-Audio-Filename": result["filename"],
            "Access-Control-Expose-Headers": "X-Audio-Filename"
        }
        return FileResponse(result["file_path"], media_type="audio/wav", headers=custom_headers)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"试听生成失败: {str(e)}")


# ================= Fish.audio 云端 TTS 路由 =================

class FishAudioTestRequest(BaseModel):
    api_key: str
    api_url: Optional[str] = "https://api.fish.audio/v1/tts"
    model: Optional[str] = "s2.1-pro"


class FishAudioVoiceItem(BaseModel):
    id: str
    name: str
    gender: Optional[str] = "female"
    category: Optional[str] = "custom"
    description: Optional[str] = "用户自定义/克隆音色"


class FishAudioPreviewRequest(BaseModel):
    voice_id: str
    text: Optional[str] = "主人，您好！这是我的Fish.audio语音合成试听效果。"
    speed: Optional[float] = 1.0
    model: Optional[str] = "s2.1-pro"


class FishAudioSyncRequest(BaseModel):
    api_key: Optional[str] = None


@router.post("/tts/fish_audio/test")
async def test_fish_audio(req: FishAudioTestRequest):
    """测试 Fish.audio API Key 连通性"""
    from services.fish_audio_service import fish_audio_service
    stored_key = init_settings().get("fish_audio_tts", {}).get("api_key", "")
    effective_key = resolve_effective_secret(req.api_key, stored_key)
    return await fish_audio_service.test_credentials(effective_key, req.api_url, req.model)


@router.get("/tts/fish_audio/voices")
def get_fish_audio_voices():
    """获取 Fish.audio 可用音色列表 (预设 + 个人同步/自定义)"""
    from services.fish_audio_service import fish_audio_service
    return {
        "status": "success",
        "voices": fish_audio_service.get_preset_voices()
    }


@router.post("/tts/fish_audio/sync_remote")
async def sync_fish_audio_remote_voices(req: FishAudioSyncRequest):
    """从 Fish.audio 官方一键同步当前账号创建与收藏的音色"""
    from services.fish_audio_service import fish_audio_service
    try:
        stored_key = init_settings().get("fish_audio_tts", {}).get("api_key", "")
        effective_key = resolve_effective_secret(req.api_key or "", stored_key) if req.api_key is not None else None
        result = await fish_audio_service.sync_remote_voices(effective_key)
        return result
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/tts/fish_audio/voices")
def add_fish_audio_voice(voice: FishAudioVoiceItem):
    """添加或更新 Fish.audio 自定义音色"""
    from config import save_json, SETTINGS_FILE, init_settings
    settings = _safe_load_for_update(SETTINGS_FILE)
    if "fish_audio_tts" not in settings:
        settings["fish_audio_tts"] = {}
    if "custom_voices" not in settings["fish_audio_tts"]:
        settings["fish_audio_tts"]["custom_voices"] = []

    custom_list = settings["fish_audio_tts"]["custom_voices"]
    clean_id = voice.id.strip()
    if clean_id.startswith("fish:"):
        clean_id = clean_id[len("fish:"):].strip()
    elif clean_id.startswith("fish_audio:"):
        clean_id = clean_id[len("fish_audio:"):].strip()

    name = voice.name.strip() or clean_id
    voice_dict = {
        "id": clean_id,
        "name": name,
        "gender": voice.gender or "female",
        "category": "custom",
        "description": voice.description or "用户自定义音色"
    }

    # 直接允许重复：仅当 ID 与名称完全一致时原地更新，否则作为独立新音色条目直接追加
    found = False
    for idx, item in enumerate(custom_list):
        if isinstance(item, dict) and item.get("id") == clean_id and item.get("name") == name:
            custom_list[idx] = voice_dict
            found = True
            break
    if not found:
        custom_list.append(voice_dict)

    save_json(SETTINGS_FILE, settings)
    init_settings()
    from services.fish_audio_service import fish_audio_service
    return {
        "status": "success",
        "message": f"音色「{name}」已保存至 Fish.audio 库",
        "voices": fish_audio_service.get_preset_voices()
    }


@router.delete("/tts/fish_audio/voices/{voice_id}")
def delete_fish_audio_voice(voice_id: str, name: Optional[str] = None):
    """删除 Fish.audio 自定义音色 (支持按 ID 或按 ID+名称精准删除)"""
    from config import save_json, SETTINGS_FILE, init_settings
    settings = _safe_load_for_update(SETTINGS_FILE)
    clean_id = voice_id.strip()
    if clean_id.startswith("fish:"):
        clean_id = clean_id[len("fish:"):].strip()
    elif clean_id.startswith("fish_audio:"):
        clean_id = clean_id[len("fish_audio:"):].strip()

    target_name = name.strip() if (name and name.strip()) else None

    if "fish_audio_tts" in settings and "custom_voices" in settings["fish_audio_tts"]:
        if target_name:
            settings["fish_audio_tts"]["custom_voices"] = [
                v for v in settings["fish_audio_tts"]["custom_voices"]
                if not (isinstance(v, dict) and v.get("id") == clean_id and v.get("name") == target_name)
            ]
        else:
            settings["fish_audio_tts"]["custom_voices"] = [
                v for v in settings["fish_audio_tts"]["custom_voices"]
                if isinstance(v, dict) and v.get("id") != clean_id
            ]
        save_json(SETTINGS_FILE, settings)
        init_settings()
    from services.fish_audio_service import fish_audio_service
    return {
        "status": "success",
        "message": "音色已从自定义库移除",
        "voices": fish_audio_service.get_preset_voices()
    }


@router.post("/tts/fish_audio/preview")
async def preview_fish_audio_voice(req: FishAudioPreviewRequest):
    """快速试听指定 Fish.audio 声线"""
    from services.fish_audio_service import fish_audio_service
    try:
        result = await fish_audio_service.generate_audio(
            text=req.text or "主人，您好！这是我的Fish.audio语音合成试听效果。",
            voice_id=req.voice_id,
            speed=req.speed or 1.0,
            model=req.model or "s2.1-pro"
        )
        custom_headers = {
            "X-Audio-Filename": result["filename"],
            "Access-Control-Expose-Headers": "X-Audio-Filename"
        }
        return FileResponse(result["file_path"], media_type="audio/wav", headers=custom_headers)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"试听生成失败: {str(e)}")


@router.get("/tts_proxy")
async def tts_proxy(
    text: str, 
    text_lang: str = "zh", 
    ref_audio_path: str = "", 
    prompt_text: str = "", 
    prompt_lang: str = "zh", 
    emotion: Optional[str] = "default",
    speed: Optional[float] = 1.0,
    speed_factor: Optional[float] = None,
    streaming_mode: Optional[str] = "false", 
    check_only: Optional[str] = None,
    provider: Optional[str] = None,
    voice_id: Optional[str] = None,
    force_regenerate: bool = False,
    model_name: Optional[str] = None,
    speaker: Optional[str] = None,
    gpt_path: Optional[str] = None,
    sovits_path: Optional[str] = None,
):
    # 执行 TTS 文本发音纠正与敏感/多音字替换
    text = apply_text_replacements(text)

    # 统一语速倍率
    actual_speed = speed_factor if speed_factor is not None else (speed if speed is not None else 1.0)
    actual_emotion = emotion or "default"

    inferred, target = split_voice(ref_audio_path)
    selected = PROVIDER_ALIASES.get((provider or "").lower(), inferred)
    if selected in ("minimax", "elevenlabs", "fish_audio", "edge_tts"):
        try:
            result = await synthesize_cloud(
                selected, text, voice_id or (target if inferred == selected else None),
                actual_emotion, actual_speed, check_only=check_only == "true", force=force_regenerate)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(503 if selected == "edge_tts" else 502, f"{selected} 合成失败: {exc}") from exc
        return _audio_response(result, check_only)

    params = dict(text=text, text_lang=text_lang, ref_audio_path=ref_audio_path,
                  prompt_text=prompt_text, prompt_lang=prompt_lang, speed=actual_speed,
                  speed_factor=actual_speed, streaming_mode="false")
    method = init_settings().get("sovits_text_split_method")
    if method in SOVITS_SPLIT_METHODS:
        params["text_split_method"] = method
    return await _sovits_proxy(params, model_name, speaker, gpt_path, sovits_path,
                               actual_emotion, check_only, force_regenerate, validate=True)


def _audio_response(result, check_only):
    if check_only == "true":
        return {"cached": result["cached"], "filename": result["filename"]}
    media = "audio/mpeg" if result["filename"].endswith(".mp3") else "audio/wav"
    return FileResponse(result["file_path"], media_type=media, headers={
        "X-Audio-Filename": result["filename"], "Access-Control-Expose-Headers": "X-Audio-Filename",
    })


async def _sovits_proxy(params, model, speaker, gpt, sovits, emotion, check_only, force=False, validate=False):
    from services.model_weight_service import model_weight_service
    from validation_utils import validate_tts_request

    _, cache_dir = get_current_dirs()
    host = get_sovits_host()
    identity = dict(params, model=model, speaker=speaker, gpt_path=gpt, sovits_path=sovits, emotion=emotion)

    async def render():
        if validate:
            validate_tts_request(text=params["text"], text_lang=params["text_lang"],
                                 ref_audio_path=params["ref_audio_path"], prompt_lang=params["prompt_lang"],
                                 sovits_host=host)
        async with model_weight_service.acquire_lock(f"tts_proxy_{model or speaker or emotion}"):
            weights = {"gpt_path": gpt, "sovits_path": sovits}
            if not gpt and not sovits and model and not params.get("ref_audio_path"):
                config = model_weight_service.get_model_config(model) or {}
                weights = {key: config.get(key) for key in weights}
            if any(weights.values()):
                switched = await model_weight_service.ensure_weights(**weights)
                if not switched["success"]:
                    raise HTTPException(503, f"模型权重切换失败: {switched['message']}")
            maintain_cache_size(cache_dir)
            url = f"{host}/tts"
            try:
                async with httpx.AsyncClient(timeout=120.0, trust_env=model_trust_env(url)) as client:
                    response = await client.get(url, params=map_sovits_audio_params(params))
            except httpx.RequestError as exc:
                raise HTTPException(503, "无法连接到 SoVITS 服务，请检查 9880 端口") from exc
            if response.status_code != 200:
                raise HTTPException(500, f"SoVITS Error: {response.status_code} - {response.text[:1000]}")
            return response.content

    result = await cached_sovits(cache_dir, identity, render, check_only=check_only == "true", force=force)
    return _audio_response(result, check_only)


def _delete_cache_file(filename: str):
    """安全删除单个缓存文件（防止路径穿越与空文件名）。"""
    _, cache_dir = get_current_dirs()
    try:
        target_path = resolve_safe_subpath(cache_dir, filename, allow_subpaths=False)
    except PathSecurityError as exc:
        raise HTTPException(status_code=400, detail=f"非法缓存文件名: {exc}") from exc

    safe_filename = target_path.name
    if target_path.exists() and target_path.is_file():
        try:
            target_path.unlink()
            return {"status": "success", "msg": f"Deleted {safe_filename}"}
        except PermissionError:
            print(f"Warning: File {safe_filename} is in use and cannot be deleted.")
            return {"status": "success", "msg": "File in use, skipped deletion"}
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Delete failed: {str(e)}")
    return {"status": "success", "msg": "File not found (already deleted?)"}


@router.get("/delete_cache")
def delete_cache_get(filename: str):
    """兼容旧客户端的 GET 缓存删除端点（推荐迁移至 DELETE /delete_cache）。"""
    return _delete_cache_file(filename)


@router.delete("/delete_cache")
@router.post("/delete_cache")
def delete_cache(filename: str):
    """标准缓存删除端点。"""
    return _delete_cache_file(filename)


@router.post("/tts_proxy_v2")
async def tts_proxy_v2(req: TTSRequest, check_only: Optional[str] = None):
    """
    TTS代理接口 V2 - 支持完整GPT-SoVITS参数（含声线缓存隔离与并发模型锁）
    """
    dump = getattr(req, "model_dump", req.dict)
    params = dump(exclude_none=True, exclude={"model_name", "speaker", "gpt_path", "sovits_path", "emotion"})
    params["text"] = apply_text_replacements(req.text)
    params["streaming_mode"] = False
    return await _sovits_proxy(params, req.model_name, req.speaker, req.gpt_path, req.sovits_path,
                               req.emotion, check_only)
