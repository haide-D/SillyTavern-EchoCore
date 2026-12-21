from fastapi import APIRouter, HTTPException, UploadFile, File, Form
from fastapi.responses import JSONResponse, FileResponse
from typing import Optional, List
import os
import shutil

from config import (
    ELEVENLABS_MODELS,
    SOVITS_SPLIT_METHODS,
    init_settings,
    save_json,
    load_json,
    prepare_elevenlabs_settings_update,
    restore_masked_secrets,
    sanitize_settings_for_client,
    resolve_effective_secret,
    is_masked_secret,
    SETTINGS_FILE,
)
from services.path_security import resolve_safe_subpath, PathSecurityError
from services.prompt_presets import validate_prompt_presets

from utils_admin.service_manager import ServiceManager
from utils_admin.model_manager import ModelManager
from utils_admin.version_manager import VersionManager
from services.llm_service import LLMService

router = APIRouter()

# ==================== 系统状态 ====================

@router.get("/status")
async def get_system_status():
    """获取系统整体状态"""
    return ServiceManager.get_system_status()

# ==================== 模型管理 ====================

@router.get("/models")
async def get_models():
    """获取所有模型列表"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir or not os.path.exists(base_dir):
        return {
            "models": [],
            "base_dir": base_dir,
            "error": "模型目录不存在"
        }
    
    manager = ModelManager(base_dir)
    models = manager.scan_models()
    
    return {
        "models": models,
        "base_dir": base_dir,
        "total": len(models)
    }

@router.post("/models/create")
async def create_model(
    model_name: str = Form(...),
    gpt_file: Optional[UploadFile] = File(None),
    sovits_file: Optional[UploadFile] = File(None)
):
    """创建新模型目录结构,可选上传模型文件"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    # 验证文件格式
    if gpt_file and not gpt_file.filename.lower().endswith('.ckpt'):
        raise HTTPException(status_code=400, detail="GPT模型文件必须是.ckpt格式")
    
    if sovits_file and not sovits_file.filename.lower().endswith('.pth'):
        raise HTTPException(status_code=400, detail="SoVITS模型文件必须是.pth格式")
    
    manager = ModelManager(base_dir)
    result = manager.create_model_structure(model_name, gpt_file, sovits_file)
    
    if not result["success"]:
        raise HTTPException(status_code=400, detail=result.get("error"))
    
    return result

@router.delete("/models/{model_name}")
async def delete_model(model_name: str):
    """删除指定模型目录并解除映射"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    manager = ModelManager(base_dir)
    result = manager.delete_model(model_name)
    
    if not result["success"]:
        raise HTTPException(status_code=400, detail=result.get("error"))
    
    return result

@router.post("/models/batch-delete")
async def batch_delete_models(data: dict):
    """批量删除模型列表"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    model_names = data.get("models", [])
    if not model_names:
        raise HTTPException(status_code=400, detail="未指定要删除的模型列表")
    
    manager = ModelManager(base_dir)
    result = manager.batch_delete_models(model_names)
    return result

@router.get("/models/{model_name}/audios")
async def get_model_audios(model_name: str):
    """获取指定模型的参考音频列表"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    manager = ModelManager(base_dir)
    audios = manager.get_reference_audios(model_name)
    
    return {
        "model_name": model_name,
        "audios": audios,
        "total": len(audios)
    }

@router.post("/models/{model_name}/audios/upload")
async def upload_audio(
    model_name: str,
    language: str,
    emotion: str,
    file: UploadFile = File(...)
):
    """上传参考音频"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    # 验证文件类型
    if not file.filename.lower().endswith(('.wav', '.mp3', '.ogg', '.flac')):
        raise HTTPException(status_code=400, detail="不支持的音频格式")
    
    # 构建目标路径
    model_path = os.path.join(base_dir, model_name)
    if not os.path.exists(model_path):
        raise HTTPException(status_code=404, detail=f"模型 '{model_name}' 不存在")
    
    # 确定保存路径
    if language in ["Chinese", "Japanese", "English"]:
        target_dir = os.path.join(model_path, "reference_audios", language, "emotions")
    else:
        target_dir = os.path.join(model_path, "reference_audios")
    
    os.makedirs(target_dir, exist_ok=True)
    
    # 构建文件名: emotion_originalname.ext
    original_name = file.filename
    name_without_ext = os.path.splitext(original_name)[0]
    ext = os.path.splitext(original_name)[1]
    
    # 如果文件名已经包含情感标签,保持原样;否则添加
    if not name_without_ext.startswith(f"{emotion}_"):
        new_filename = f"{emotion}_{original_name}"
    else:
        new_filename = original_name
    
    target_path = os.path.join(target_dir, new_filename)
    
    # 保存文件
    try:
        with open(target_path, "wb") as buffer:
            shutil.copyfileobj(file.file, buffer)
        
        # 【新增】检查音频时长
        from utils import get_audio_duration, pad_audio_to_duration
        
        duration = get_audio_duration(target_path)
        
        if duration is None:
            # 无法读取音频时长,删除文件并报错
            os.remove(target_path)
            raise HTTPException(status_code=400, detail="无法读取音频文件,请检查文件格式")
        
        # 检查时长范围
        if duration > 10.0:
            # 音频过长,删除文件并报错
            os.remove(target_path)
            raise HTTPException(
                status_code=400, 
                detail=f"音频时长过长 ({duration:.2f}秒),GPT-SoVITS 要求参考音频在 3-10 秒范围内。请剪辑后重新上传。"
            )
        
        auto_padded = False
        if duration < 3.0:
            # 音频过短,自动填充到 3 秒
            print(f"⚠️ 音频过短 ({duration:.2f}秒),自动填充到 3 秒: {new_filename}")
            success = pad_audio_to_duration(target_path, 3.0)
            if not success:
                os.remove(target_path)
                raise HTTPException(
                    status_code=500, 
                    detail=f"音频时长过短 ({duration:.2f}秒),自动填充失败。请手动延长音频后重新上传。"
                )
            auto_padded = True
            duration = 3.0  # 更新时长
        
        return {
            "success": True,
            "filename": new_filename,
            "path": target_path,
            "duration": duration,
            "auto_padded": auto_padded,
            "message": f"上传成功! 音频时长: {duration:.2f}秒" + (" (已自动填充)" if auto_padded else "")
        }
    except HTTPException:
        raise
    except Exception as e:
        # 清理可能已保存的文件
        if os.path.exists(target_path):
            os.remove(target_path)
        raise HTTPException(status_code=500, detail=f"文件保存失败: {str(e)}")

@router.post("/models/{model_name}/audios/batch-upload")
async def batch_upload_audios(
    model_name: str,
    language: str = Form(...),
    emotion: str = Form("default"),
    files: List[UploadFile] = File(...)
):
    """批量上传参考音频"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    model_path = os.path.join(base_dir, model_name)
    if not os.path.exists(model_path):
        raise HTTPException(status_code=404, detail=f"模型 '{model_name}' 不存在")
    
    if not files:
        raise HTTPException(status_code=400, detail="未选择任何音频文件")
    
    if language in ["Chinese", "Japanese", "English"]:
        target_dir = os.path.join(model_path, "reference_audios", language, "emotions")
    else:
        target_dir = os.path.join(model_path, "reference_audios")
    
    os.makedirs(target_dir, exist_ok=True)
    
    from utils import get_audio_duration, pad_audio_to_duration
    
    success_files = []
    failed_files = []
    
    for file in files:
        original_name = file.filename
        if not original_name.lower().endswith(('.wav', '.mp3', '.ogg', '.flac')):
            failed_files.append({
                "filename": original_name,
                "error": "不支持的格式(仅限 .wav, .mp3, .ogg, .flac)"
            })
            continue
        
        name_without_ext = os.path.splitext(original_name)[0]
        
        # 如果文件已自带情感前缀则保留，否则添加指定情感前缀
        if not name_without_ext.startswith(f"{emotion}_"):
            new_filename = f"{emotion}_{original_name}"
        else:
            new_filename = original_name
        
        target_path = os.path.join(target_dir, new_filename)
        
        try:
            with open(target_path, "wb") as buffer:
                shutil.copyfileobj(file.file, buffer)
            
            duration = get_audio_duration(target_path)
            if duration is None:
                if os.path.exists(target_path):
                    os.remove(target_path)
                failed_files.append({
                    "filename": original_name,
                    "error": "无法读取音频时长"
                })
                continue
            
            if duration > 10.0:
                if os.path.exists(target_path):
                    os.remove(target_path)
                failed_files.append({
                    "filename": original_name,
                    "error": f"时长过长 ({duration:.2f}s > 10s)"
                })
                continue
            
            auto_padded = False
            if duration < 3.0:
                success = pad_audio_to_duration(target_path, 3.0)
                if not success:
                    if os.path.exists(target_path):
                        os.remove(target_path)
                    failed_files.append({
                        "filename": original_name,
                        "error": f"时长过短 ({duration:.2f}s < 3s) 且自动补齐失败"
                    })
                    continue
                auto_padded = True
                duration = 3.0
            
            success_files.append({
                "filename": new_filename,
                "original_filename": original_name,
                "duration": duration,
                "auto_padded": auto_padded
            })
        except Exception as e:
            if os.path.exists(target_path):
                os.remove(target_path)
            failed_files.append({
                "filename": original_name,
                "error": str(e)
            })
    
    return {
        "success": True,
        "total": len(files),
        "uploaded_count": len(success_files),
        "failed_count": len(failed_files),
        "success_files": success_files,
        "failed_files": failed_files,
        "message": f"成功上传 {len(success_files)} 个音频" + (f"，{len(failed_files)} 个失败" if failed_files else "")
    }

@router.delete("/models/{model_name}/audios")
async def delete_audio(model_name: str, relative_path: str):
    """删除参考音频"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    manager = ModelManager(base_dir)
    result = manager.delete_audio(model_name, relative_path)
    
    if not result["success"]:
        raise HTTPException(status_code=400, detail=result.get("error"))
    
    return result

@router.put("/models/{model_name}/audios/rename")
async def rename_audio(model_name: str, relative_path: str, new_filename: str):
    """重命名参考音频"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    manager = ModelManager(base_dir)
    result = manager.rename_audio(model_name, relative_path, new_filename)
    
    if not result["success"]:
        raise HTTPException(status_code=400, detail=result.get("error"))
    
    return result

@router.post("/models/{model_name}/audios/batch-emotion")
async def batch_update_emotion(model_name: str, old_emotion: str, new_emotion: str):
    """批量修改情感前缀"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    manager = ModelManager(base_dir)
    result = manager.batch_update_emotion(model_name, old_emotion, new_emotion)
    
    if not result["success"]:
        raise HTTPException(status_code=400, detail=result.get("error"))
    
    return result

@router.post("/models/{model_name}/audios/batch-delete")
async def batch_delete_audios(model_name: str, data: dict):
    """批量删除指定模型的参考音频"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    relative_paths = data.get("relative_paths", [])
    if not relative_paths:
        raise HTTPException(status_code=400, detail="未指定要删除的音频列表")
    
    manager = ModelManager(base_dir)
    result = manager.batch_delete_audios(model_name, relative_paths)
    return result

@router.post("/models/{model_name}/audios/batch-selected-emotion")
async def batch_update_selected_audios_emotion(model_name: str, data: dict):
    """批量修改选中参考音频的情感前缀"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    relative_paths = data.get("relative_paths", [])
    new_emotion = data.get("new_emotion", "").strip()
    
    if not relative_paths:
        raise HTTPException(status_code=400, detail="未选择音频文件")
    if not new_emotion:
        raise HTTPException(status_code=400, detail="新情感标签不能为空")
    
    manager = ModelManager(base_dir)
    result = manager.batch_update_selected_audios_emotion(model_name, relative_paths, new_emotion)
    
    if not result["success"]:
        raise HTTPException(status_code=400, detail=result.get("error"))
    
    return result

# ==================== 配置管理 ====================

def _resolve_llm_api_key(provided_key: str, api_url: str = "") -> str:
    """当管理端或前端传回脱敏掩码 Key 时，按匹配 URL 优先从配置中还原真实 LLM API Key。"""
    key = str(provided_key or "").strip()
    if not is_masked_secret(key):
        return key
    s = init_settings()
    candidates = [
        s.get("analysis_engine", {}).get("llm", {}),
        s.get("phone_call", {}).get("llm", {}),
    ]
    clean_url = str(api_url or "").strip().rstrip("/")
    for cfg in candidates:
        if clean_url and str(cfg.get("api_url", "")).strip().rstrip("/") == clean_url and cfg.get("api_key"):
            return str(cfg["api_key"]).strip()
    for cfg in candidates:
        if cfg.get("api_key"):
            return resolve_effective_secret(key, cfg["api_key"])
    return ""


@router.get("/settings")
async def get_settings():
    """获取系统配置（安全防护开启时自动脱敏密钥）"""
    return sanitize_settings_for_client(init_settings(), always_mask_security=False)

@router.post("/settings")
async def update_settings(settings: dict):
    """更新系统配置"""
    method = settings.get('sovits_text_split_method', '')
    if method != '' and method not in SOVITS_SPLIT_METHODS:
        raise HTTPException(status_code=400, detail='正文文本切割仅支持默认值或 cut0 至 cut5')
    eleven = settings.get('elevenlabs_tts')
    if isinstance(eleven, dict) and 'model' in eleven:
        model = eleven['model']
        if not isinstance(model, str) or model not in ELEVENLABS_MODELS:
            raise HTTPException(status_code=400, detail='ElevenLabs 模型仅支持 eleven_v3 或 eleven_v4')
    presets = settings.get('prompt_injector', {})
    if isinstance(presets, dict) and 'provider_presets' in presets:
        try:
            presets['provider_presets'] = validate_prompt_presets(presets['provider_presets'])
        except (ValueError, TypeError) as error:
            raise HTTPException(status_code=400, detail=str(error))
    else:
        presets = None
    try:
        current = init_settings()
        settings = restore_masked_secrets(settings, current)
        eleven = settings.get('elevenlabs_tts')
        if isinstance(eleven, dict):
            settings = dict(settings)
            settings['elevenlabs_tts'] = prepare_elevenlabs_settings_update(current, eleven)
        
        # 深度合并配置,而不是浅更新
        def deep_merge(base: dict, updates: dict) -> dict:
            """深度合并两个字典"""
            result = base.copy()
            for key, value in updates.items():
                if key in result and isinstance(result[key], dict) and isinstance(value, dict):
                    # 递归合并嵌套字典
                    result[key] = deep_merge(result[key], value)
                else:
                    # 直接覆盖
                    result[key] = value
            return result
        
        current = deep_merge(current, settings)
        # This document is a snapshot: recursive merge would resurrect deleted presets.
        if presets is not None:
            current['prompt_injector']['provider_presets'] = presets['provider_presets']
        save_json(SETTINGS_FILE, current)
        if presets is not None and load_json(SETTINGS_FILE) != current:
            raise IOError('配置写入失败，请检查配置文件权限')
        
        # 确保新路径存在
        if "base_dir" in settings:
            os.makedirs(settings["base_dir"], exist_ok=True)
        if "cache_dir" in settings:
            os.makedirs(settings["cache_dir"], exist_ok=True)
        
        return {
            "success": True,
            "settings": sanitize_settings_for_client(current, always_mask_security=False)
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"配置保存失败: {str(e)}")

# ==================== 音频文件流式传输 ====================

@router.get("/models/{model_name}/audios/stream")
async def stream_audio(model_name: str, relative_path: str):
    """流式传输参考音频文件（严格边界防目录穿越）"""
    settings = init_settings()
    base_dir = settings.get("base_dir")
    
    if not base_dir:
        raise HTTPException(status_code=400, detail="模型目录未配置")
    
    try:
        model_path = resolve_safe_subpath(base_dir, model_name, allow_subpaths=False)
        ref_audio_dir = model_path / "reference_audios"
        audio_path = resolve_safe_subpath(ref_audio_dir, relative_path, allow_subpaths=True)
    except PathSecurityError:
        raise HTTPException(status_code=403, detail="非法路径访问")
    
    if not audio_path.exists() or not audio_path.is_file():
        raise HTTPException(status_code=404, detail="音频文件不存在")
    
    media_type = "audio/mpeg" if audio_path.suffix.lower() == ".mp3" else "audio/wav"
    return FileResponse(
        str(audio_path),
        media_type=media_type,
        headers={"Accept-Ranges": "bytes"}
    )

# ==================== 版本管理 ====================

@router.get("/version/check")
async def check_version():
    """检查是否有可用更新"""
    try:
        manager = VersionManager()
        result = manager.check_for_updates()
        return result
    except Exception as e:
        return {
            "success": False,
            "error": f"检查更新失败: {str(e)}"
        }

@router.post("/version/update")
async def update_version():
    """执行版本更新"""
    try:
        manager = VersionManager()
        
        # 直接执行更新,download_and_update 会自动处理 Git 仓库和 ZIP 下载两种情况
        result = manager.download_and_update()
        
        if not result.get('success'):
            raise HTTPException(status_code=500, detail=result.get('error', '更新失败'))
        
        return result
        
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"更新失败: {str(e)}")

@router.post("/restart")
async def restart_service():
    """重启服务"""
    import sys
    import asyncio
    
    async def delayed_restart():
        """延迟重启,确保响应能够返回"""
        await asyncio.sleep(1)  # 等待1秒,确保响应已发送
        try:
            # 在 Windows 上重启服务
            if sys.platform == 'win32':
                # 使用 os.execv 重启当前进程
                import os
                python = sys.executable
                os.execv(python, [python] + sys.argv)
            else:
                # Unix-like 系统
                import os
                os.execv(sys.executable, [sys.executable] + sys.argv)
        except Exception as e:
            print(f"重启失败: {e}")
    
    # 在后台执行重启
    asyncio.create_task(delayed_restart())
    
    return {
        "success": True,
        "message": "服务正在重启..."
    }


# ==================== LLM 代理与模型中转 (规避跨域 CORS) ====================

@router.post("/llm/models")
async def get_llm_models(data: dict):
    """通过后端服务代理获取远程 LLM 模型列表 (规避浏览器跨域 CORS 拦截)"""
    api_url = data.get("api_url", "").strip()
    api_key = _resolve_llm_api_key(data.get("api_key", ""), api_url)
    
    if not api_url:
        raise HTTPException(status_code=400, detail="缺少 API 地址")
    
    try:
        result = await LLMService.fetch_models(api_url, api_key)
        return result
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))

@router.post("/llm/test")
async def test_llm_connection(data: dict):
    """测试 LLM 服务连通性 (规避浏览器跨域 CORS 拦截)"""
    api_url = data.get("api_url", "").strip()
    api_key = _resolve_llm_api_key(data.get("api_key", ""), api_url)
    model = data.get("model", "").strip()
    
    if not api_url:
        raise HTTPException(status_code=400, detail="缺少 API 地址")
    
    result = await LLMService.test_connection({
        "api_url": api_url,
        "api_key": api_key,
        "model": model,
        "test_prompt": "你好，请回复“连接成功”。"
    })
    return result

@router.post("/llm/chat")
async def proxy_llm_chat(data: dict):
    """代理转发 LLM 对话请求 (规避浏览器跨域 CORS 拦截)"""
    api_url = data.get("api_url", "").strip()
    api_key = _resolve_llm_api_key(data.get("api_key", ""), api_url)
    model = data.get("model", "gpt-3.5-turbo").strip()
    messages = data.get("messages", [])
    prompt = data.get("prompt", "")
    
    if not messages and prompt:
        messages = [{"role": "user", "content": prompt}]

    temperature = data.get("temperature", 0.7)
    max_tokens = data.get("max_tokens")
    max_retries = data.get("max_retries", 5)
    
    if not api_url:
        raise HTTPException(status_code=400, detail="缺少 API 地址")
    
    try:
        resp = await LLMService.chat_completion(
            api_url=api_url,
            api_key=api_key,
            model=model,
            messages=messages,
            temperature=temperature,
            max_tokens=max_tokens,
            max_retries=max_retries
        )
        return resp
    except Exception as e:
        err_str = str(e)
        print(f"[Admin Router] ❌ LLM 代理转发失败: {err_str}")
        if "超时" in err_str or "Timeout" in err_str:
            status_code = 504
        elif "401" in err_str or "鉴权失败" in err_str or "API Key" in err_str:
            status_code = 401
        elif "403" in err_str:
            status_code = 403
        elif "429" in err_str or "限流" in err_str:
            status_code = 429
        else:
            status_code = 400
        raise HTTPException(status_code=status_code, detail=err_str)


