import os
import glob
from fastapi import APIRouter
from fastapi.responses import FileResponse
from config import (
    DATA_DIR,
    init_settings,
    load_json,
    save_json,
    get_current_dirs,
    MAPPINGS_FILE,
    SETTINGS_FILE,
    _safe_load_for_update,
    sanitize_settings_for_client,
)
from services.path_security import resolve_safe_subpath, PathSecurityError
from utils import scan_audio_files
from schemas import BindRequest, UnbindRequest, CreateModelRequest, StyleRequest
import json
import re
import shutil
import uuid
from datetime import datetime
from pydantic import BaseModel
from typing import List, Optional, Dict
from database import DatabaseManager

db = DatabaseManager()

router = APIRouter()

# 2. 定义数据模型 (方便 FastAPI 解析)
class FavoriteItem(BaseModel):
    text: str
    audio_url: str
    char_name: str
    context: Optional[List[str]] = []
    tags: Optional[str] = ""
    filename: Optional[str] = None
    chat_branch: Optional[str] = "Unknown"
    fingerprint: Optional[str] = ""
    emotion: Optional[str] = ""

class DeleteFavRequest(BaseModel):
    id: str
class MatchRequest(BaseModel):
    char_name: str
    fingerprints: List[str]
    chat_branch: Optional[str] = None
# 定义收藏文件路径 (Legacy JSON path removed)

@router.get("/get_data")
def get_data(redact: Optional[bool] = None):
    settings = init_settings()
    base_dir = settings["base_dir"]
    models_data = {}

    if os.path.exists(base_dir):
        for folder_name in os.listdir(base_dir):
            folder_path = os.path.join(base_dir, folder_name)
            if not os.path.isdir(folder_path): continue

            gpt = glob.glob(os.path.join(folder_path, "*.ckpt"))
            sovits = glob.glob(os.path.join(folder_path, "*.pth"))
            ref_dir = os.path.join(folder_path, "reference_audios")

            languages_map = {}

            if os.path.exists(ref_dir):
                # 1. 扫描根目录 (兼容旧模式)
                root_refs = scan_audio_files(ref_dir)
                if root_refs:
                    languages_map["default"] = root_refs

                # 2. 扫描子文件夹 (多语言支持)
                with os.scandir(ref_dir) as it:
                    for entry in it:
                        if entry.is_dir():
                            raw_folder_name = entry.name
                            target_lang_key = "Chinese" if raw_folder_name == "中文" else raw_folder_name

                            emotions_subdir = os.path.join(entry.path, "emotions")
                            found_refs = []

                            if os.path.exists(emotions_subdir):
                                found_refs = scan_audio_files(emotions_subdir)
                            else:
                                found_refs = scan_audio_files(entry.path)

                            if found_refs:
                                if target_lang_key not in languages_map:
                                    languages_map[target_lang_key] = []
                                languages_map[target_lang_key].extend(found_refs)

            models_data[folder_name] = {
                "gpt_path": gpt[0] if gpt else "",
                "sovits_path": sovits[0] if sovits else "",
                "languages": languages_map
            }

    mappings = load_json(MAPPINGS_FILE)
    
    # 附带 MiniMax 云端音色库列表
    from services.minimax_service import minimax_service
    minimax_voices = minimax_service.get_preset_voices()

    # 附带 Fish.audio 云端音色库列表
    from services.fish_audio_service import fish_audio_service
    fish_audio_voices = fish_audio_service.get_preset_voices()

    from services.elevenlabs_service import elevenlabs_service
    client_settings = sanitize_settings_for_client(settings, mask_api_keys=redact)
    return { 
        "elevenlabs_voices": elevenlabs_service.voices(),
        "models": models_data, 
        "mappings": mappings, 
        "settings": client_settings,
        "minimax_voices": minimax_voices,
        "fish_audio_voices": fish_audio_voices
    }

@router.post("/bind_character")
def bind(req: BindRequest):
    try:
        m = _safe_load_for_update(MAPPINGS_FILE)
    except IOError as e:
        print(f"[Bind] ❌ {e}")
        return {"status": "error", "msg": "映射文件读取异常，绑定操作已中止以保护数据"}
    m[req.char_name] = req.model_folder
    save_json(MAPPINGS_FILE, m)
    return {"status": "success"}

@router.post("/unbind_character")
def unbind(req: UnbindRequest):
    try:
        m = _safe_load_for_update(MAPPINGS_FILE)
    except IOError as e:
        print(f"[Unbind] ❌ {e}")
        return {"status": "error", "msg": "映射文件读取异常，解绑操作已中止以保护数据"}
    if req.char_name in m:
        del m[req.char_name]
        save_json(MAPPINGS_FILE, m)
    return {"status": "success"}

@router.post("/create_model_folder")
def create(req: CreateModelRequest):
    base_dir, _ = get_current_dirs()

    safe_name = "".join([c for c in req.folder_name if c.isalnum() or c in (' ','_','-')]).strip()
    if not safe_name: return {"status": "error", "msg": "Invalid name"}

    target_path = os.path.join(base_dir, safe_name)
    ref_root = os.path.join(target_path, "reference_audios")

    # 预创建常用语言包结构
    for lang in ["Chinese", "Japanese", "English"]:
        os.makedirs(os.path.join(ref_root, lang, "emotions"), exist_ok=True)

    os.makedirs(ref_root, exist_ok=True) # 确保根目录存在

    return {"status": "success"}
@router.post("/save_style")
def save_style(req: StyleRequest):
    # 1. 保护性读取现有的系统设置
    settings = _safe_load_for_update(SETTINGS_FILE)

    # 2. 更新风格字段
    settings["bubble_style"] = req.style

    # 3. 写回 system_settings.json
    save_json(SETTINGS_FILE, settings)

    return {"status": "success", "current_style": req.style}

@router.get("/get_favorites")
def get_favorites():
    return {"favorites": db.get_all_favorites()}

# 定义目录常量（基于绝对 DATA_DIR，避免受工作目录影响）
FAV_AUDIO_DIR = os.path.join(DATA_DIR, "favorites_audio")
@router.post("/add_favorite")
def add_favorite(item: FavoriteItem):

    new_entry = item.dict()
    new_entry["id"] = str(uuid.uuid4())
    new_entry["created_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    # === 【安全校验】 ===
    _, cache_dir = get_current_dirs()
    clean_filename = os.path.basename(item.filename) if item.filename else None

    if clean_filename:
        os.makedirs(FAV_AUDIO_DIR, exist_ok=True)
        try:
            source_path = str(resolve_safe_subpath(cache_dir, clean_filename, allow_subpaths=False))
        except PathSecurityError:
            source_path = ""
        target_filename = f"fav_{new_entry['id']}_{clean_filename}"
        target_path = os.path.join(FAV_AUDIO_DIR, target_filename)
        if source_path and os.path.exists(source_path):
            try:
                shutil.copy2(source_path, target_path)
                print(f"✅ [收藏] 音频已备份: {target_path}")
                new_entry["audio_url"] = f"/favorites/{target_filename}"
                new_entry["relative_path"] = target_filename
                new_entry["filename"] = clean_filename
            except Exception as e:
                print(f"⚠️ [收藏] 备份失败: {e}")
        else:
            print(f"⚠️ [收藏] 源文件 {source_path or clean_filename} 未找到，仅保存文本记录。")

    db.add_favorite(new_entry)
    return {"status": "success", "id": new_entry["id"]}
@router.post("/delete_favorite")
def delete_favorite(req: DeleteFavRequest):
    target_fav = db.get_favorite(req.id)

    if target_fav:
        filename_to_del = target_fav.get("relative_path")
        if not filename_to_del and target_fav.get("audio_url", "").startswith("/favorites/"):
            filename_to_del = target_fav["audio_url"].replace("/favorites/", "")
        if filename_to_del:
            try:
                target_path = resolve_safe_subpath(FAV_AUDIO_DIR, filename_to_del, allow_subpaths=False)
                if target_path.exists() and target_path.is_file():
                    target_path.unlink()
                    print(f"🗑️ [删除] 已清理物理文件: {target_path}")
            except PathSecurityError as e:
                print(f"🚫 [安全拦截] 试图删除非收藏目录文件: {e}")
            except Exception as e:
                print(f"⚠️ [删除] 文件删除失败: {e}")
        
        db.delete_favorite(req.id)

    return {"status": "success"}
@router.post("/get_matched_favorites")
def get_matched_favorites(req: MatchRequest):
    result_data = db.get_matched_favorites(req.fingerprints, req.chat_branch)
    return {
        "status": "success",
        "data": result_data
    }

# 🔧 新增:下载端点,解决 CORS 问题
@router.get("/download_favorite/{filename}")
def download_favorite(filename: str, custom_filename: Optional[str] = None):
    """
    专门用于下载收藏音频的端点
    - 自动添加 CORS 头
    - 设置 Content-Disposition: attachment (触发下载)
    - 支持自定义下载文件名
    """
    try:
        resolved_path = resolve_safe_subpath(FAV_AUDIO_DIR, filename, allow_subpaths=False)
    except PathSecurityError:
        return {"status": "error", "msg": "Invalid file path"}

    abs_file_path = str(resolved_path)
    safe_filename = resolved_path.name
    
    if not os.path.exists(abs_file_path):
        return {"status": "error", "msg": "File not found"}
    
    # 使用自定义文件名或原始文件名
    if custom_filename:
        # 🔒 安全验证:清理自定义文件名
        # 1. 移除路径分隔符,防止路径遍历
        safe_custom = os.path.basename(custom_filename)
        # 2. 移除控制字符(包括换行符),防止 HTTP 头注入
        safe_custom = ''.join(char for char in safe_custom if ord(char) >= 32 and char not in '\r\n')
        # 3. 限制长度,防止过长文件名
        safe_custom = safe_custom[:255]
        # 4. 确保有扩展名
        if not safe_custom.endswith('.wav'):
            safe_custom = safe_custom + '.wav'
        download_filename = safe_custom
    else:
        download_filename = safe_filename
    
    # 返回文件,设置 Content-Disposition 为 attachment
    # 🔧 使用 RFC 2231 编码支持中文文件名
    from urllib.parse import quote
    
    # URL 编码文件名以支持中文
    encoded_filename = quote(download_filename.encode('utf-8'))
    
    return FileResponse(
        path=abs_file_path,
        media_type="audio/wav",
        headers={
            # 使用 RFC 2231 格式: filename*=UTF-8''encoded_filename
            "Content-Disposition": f"attachment; filename*=UTF-8''{encoded_filename}",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "*",
            "Access-Control-Allow-Headers": "*"
        }
    )

