import os
import copy
import hmac
import hashlib
import json
import tempfile
import threading
from urllib.parse import unquote

# ================= 进程内配置缓存与并发锁 =================
_CONFIG_LOCK = threading.RLock()
_JSON_CACHE = {}
_INIT_SETTINGS_CACHE = {"sig": None, "data": None}
_MASK_PREFIX = "__ECHOCORE_MASKED__:"


# ================= 路径配置 =================
# 获取当前文件所在目录作为插件根目录
PLUGIN_ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(PLUGIN_ROOT, "data")
os.makedirs(DATA_DIR, exist_ok=True)

# 持久化配置文件：存储于挂载的 data/ 目录下，保证 Docker 重启与重建时不丢失
SETTINGS_FILE = os.path.join(DATA_DIR, "system_settings.json")
MAPPINGS_FILE = os.path.join(DATA_DIR, "character_mappings.json")
FRONTEND_DIR = os.path.join(PLUGIN_ROOT, "frontend")

# 迁移旧路径配置文件
LEGACY_SETTINGS = os.path.join(PLUGIN_ROOT, "system_settings.json")
LEGACY_MAPPINGS = os.path.join(PLUGIN_ROOT, "character_mappings.json")
if not os.path.exists(SETTINGS_FILE) and os.path.isfile(LEGACY_SETTINGS):
    try:
        import shutil
        shutil.copy2(LEGACY_SETTINGS, SETTINGS_FILE)
    except:
        pass
if not os.path.exists(MAPPINGS_FILE) and os.path.isfile(LEGACY_MAPPINGS):
    try:
        import shutil
        shutil.copy2(LEGACY_MAPPINGS, MAPPINGS_FILE)
    except:
        pass

# 默认值
DEFAULT_BASE_DIR = os.path.join(PLUGIN_ROOT, "MyCharacters")
DEFAULT_CACHE_DIR = os.path.join(PLUGIN_ROOT, "Cache")
MAX_CACHE_SIZE_MB = 500
SOVITS_HOST = "http://127.0.0.1:9880"
DEFAULT_MANAGER_PORT = 3000
ELEVENLABS_MODELS = {"eleven_v3": 5000, "eleven_v4": 10000}


def prepare_elevenlabs_settings_update(current_settings, update):
    """Drop account-scoped synced voices when ElevenLabs credentials change."""
    if not isinstance(update, dict):
        return update
    current = current_settings.get("elevenlabs_tts", {}) if isinstance(current_settings, dict) else {}
    credentials_changed = any(
        field in update and str(update.get(field, "")).strip() != str(current.get(field, "")).strip()
        for field in ("api_key", "api_base")
    )
    if not credentials_changed:
        return update
    prepared = dict(update)
    existing = update.get("voices", current.get("voices", []))
    prepared["voices"] = [dict(voice) for voice in existing
                          if isinstance(voice, dict) and voice.get("source") == "manual"]
    return prepared

# Fish.audio 默认配置
fish_audio_tts_defaults = {
    "enabled": False,
    "api_key": "",
    "api_url": "https://api.fish.audio/v1/tts",
    "model": "s2.1-pro",
    "default_voice_id": "",
    "speed": 1.0,
    "vol": 1.0,
    "format": "wav",
    "latency": "normal",
    "custom_voices": []
}


# ================= 配置加载逻辑 =================
def _file_signature(filename):
    try:
        st = os.stat(filename)
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def invalidate_config_cache(filename=None):
    """显式失效进程内配置缓存（写盘后或单测切换路径时调用）"""
    with _CONFIG_LOCK:
        if filename is None:
            _JSON_CACHE.clear()
            _INIT_SETTINGS_CACHE["sig"] = None
            _INIT_SETTINGS_CACHE["data"] = None
        else:
            abs_path = os.path.abspath(filename)
            _JSON_CACHE.pop(abs_path, None)
            if abs_path == os.path.abspath(SETTINGS_FILE):
                _INIT_SETTINGS_CACHE["sig"] = None
                _INIT_SETTINGS_CACHE["data"] = None


def load_json(filename):
    """读取 JSON 文件（带 mtime/size 缓存，外部修改自动失效），文件不存在或被 Docker 挂载为目录时返回空字典"""
    if not filename or not os.path.exists(filename) or os.path.isdir(filename):
        return {}
    abs_path = os.path.abspath(filename)
    sig = _file_signature(abs_path)
    with _CONFIG_LOCK:
        cached = _JSON_CACHE.get(abs_path)
        if cached and sig is not None and cached["sig"] == sig:
            return copy.deepcopy(cached["data"])
    try:
        with open(filename, 'r', encoding='utf-8') as f:
            data = json.load(f)
        with _CONFIG_LOCK:
            _JSON_CACHE[abs_path] = {"sig": _file_signature(abs_path), "data": copy.deepcopy(data)}
        return data
    except Exception as e:
        print(f"[Config] ⚠️ 读取 {filename} 失败: {e}")
        return {}

def _safe_load_for_update(filename):
    """写入前的保护性读取：文件存在但读取为空时抛异常，防止覆盖已有数据"""
    if not os.path.exists(filename) or os.path.isdir(filename):
        return {}
    try:
        with open(filename, 'r', encoding='utf-8') as f:
            data = json.load(f)
        return data
    except Exception as e:
        # 文件存在但读不出来 → 拒绝返回空字典，防止调用方用空数据覆盖
        raise IOError(f"文件 {filename} 存在但读取失败，拒绝覆盖: {e}")

def save_json(filename, data):
    """原子写入 JSON（带进程内互斥锁）：先写临时文件再 rename，避免并发写或写一半崩溃导致文件损坏"""
    with _CONFIG_LOCK:
        try:
            dir_name = os.path.dirname(filename) or "."
            os.makedirs(dir_name, exist_ok=True)
            fd, tmp_path = tempfile.mkstemp(suffix='.tmp', dir=dir_name)
            try:
                with os.fdopen(fd, 'w', encoding='utf-8') as f:
                    json.dump(data, f, ensure_ascii=False, indent=2)
                if os.path.isdir(filename):
                    import shutil
                    shutil.rmtree(filename, ignore_errors=True)
                elif os.path.exists(filename):
                    os.replace(tmp_path, filename)
                else:
                    os.rename(tmp_path, filename)
                if os.path.exists(tmp_path):
                    os.replace(tmp_path, filename)
            except Exception:
                # 写入失败，清理临时文件
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
                raise
            abs_path = os.path.abspath(filename)
            _JSON_CACHE[abs_path] = {"sig": _file_signature(abs_path), "data": copy.deepcopy(data)}
            if abs_path == os.path.abspath(SETTINGS_FILE):
                _INIT_SETTINGS_CACHE["sig"] = None
                _INIT_SETTINGS_CACHE["data"] = None
        except Exception as e:
            print(f"[Config] ❌ 保存 {filename} 失败: {e}")

SOVITS_SPLIT_METHODS = ("cut0", "cut1", "cut2", "cut3", "cut4", "cut5")


def init_settings():
    """初始化并读取设置，确保文件和目录存在（带文件签名缓存，避免每请求重复全盘 IO）"""
    settings_sig = (os.path.abspath(SETTINGS_FILE), _file_signature(SETTINGS_FILE))
    with _CONFIG_LOCK:
        if _INIT_SETTINGS_CACHE["sig"] == settings_sig and _INIT_SETTINGS_CACHE["data"] is not None:
            return copy.deepcopy(_INIT_SETTINGS_CACHE["data"])

    settings = load_json(SETTINGS_FILE)
    dirty = False

    # 默认值检查
    defaults = {
        "enabled": True,
        "auto_generate": True,
        "base_dir": DEFAULT_BASE_DIR,
        "sovits_model_dir": "",
        "cache_dir": DEFAULT_CACHE_DIR,
        "default_lang": "Chinese",
        "iframe_mode": False,
        "bubble_style": "default",
        "sovits_host": SOVITS_HOST,
        "sovits_text_split_method": "",
        "manager_port": DEFAULT_MANAGER_PORT,
        "developer_mode": False
    }

    for key, val in defaults.items():
        if settings.get(key) is None:
            settings[key] = val
            dirty = True
        elif (key == "base_dir" or key == "cache_dir") and not settings.get(key):
            # 防止空字符串路径
            settings[key] = val
            dirty = True

    # 深度合并函数
    def deep_merge(defaults: dict, user_config: dict) -> bool:
        """深度合并配置,只补充缺失字段,返回是否有修改"""
        modified = False
        for key, default_val in defaults.items():
            if key not in user_config:
                user_config[key] = default_val
                modified = True
            elif isinstance(default_val, dict) and isinstance(user_config.get(key), dict):
                # 递归合并嵌套字典
                if deep_merge(default_val, user_config[key]):
                    modified = True
        return modified

    # 默认 TTS 文本发音替换字典 (针对多音字、口语与特殊发音纠正)
    default_text_replacements = {
        "操我": "肏我",
        "操你": "肏你",
        "我操": "我肏",
        "卧槽": "卧肏",
        "重重地": "虫虫地",
        "行了": "形了",
        "行的": "形得",
        "干嘛": "干麻",
        "噢": "哦",
        "3Q": "谢谢",
        "666": "溜溜溜",
        "233": "哈哈哈"
    }

    # message_processing 配置 - 共享的消息过滤与替换配置
    message_processing_defaults = {
        "extract_tag": "",
        "filter_tags": "<small>, [statbar]",
        "text_replacements": default_text_replacements
    }
    # 类型安全检查：如果值不是字典，用默认值覆盖
    if "message_processing" not in settings or not isinstance(settings["message_processing"], dict):
        settings["message_processing"] = message_processing_defaults
        dirty = True
    else:
        if deep_merge(message_processing_defaults, settings["message_processing"]):
            dirty = True

    # phone_call 配置 - 使用深度合并,只补充缺失字段,不覆盖用户设置
    phone_call_defaults = {
        "enabled": True,
        "trigger": {
            "type": "message_count",
            "threshold": 5
        },
        "llm": {
            "api_url": "",
            "api_key": "",
            "model": "gemini-2.5-flash",
            "temperature": 0.8,
            "max_tokens": 5000,
            "max_retries": 5
        },
        "data_extractors": [
            {
                "name": "summary",
                "pattern": "<总结>([\\s\\S]*?)</总结>",
                "scope": "character_only",
                "description": "提取角色消息中的总结内容"
            }
        ],
        "response_parser": {
            "format": "json",
            "fallback_emotion": "default",
            "validate_speed_range": [0.5, 2.0],
            "validate_pause_range": [0.1, 3.0]
        },
        "audio_merge": {
            "silence_between_segments": 0.5,
            "normalize_volume": False,
            "output_format": "wav"
        },
        "tts_config": {
            "text_lang": "zh",
            "prompt_lang": "zh",
            "text_split_method": "cut0",
            "use_aux_ref_audio": False
        },
        "auto_generation": {
            "enabled": True,
            "trigger_strategy": "floor_interval",
            "floor_interval": 3,
            "start_floor": 3,
            "max_context_messages": 10,
            "notification_method": "websocket"
        }
    }

    # 初始化或深度合并 phone_call 配置
    # 类型安全检查
    if "phone_call" not in settings or not isinstance(settings["phone_call"], dict):
        settings["phone_call"] = phone_call_defaults
        dirty = True
    else:
        # 深度合并,保留用户已有设置
        if deep_merge(phone_call_defaults, settings["phone_call"]):
            dirty = True

    # analysis_engine 默认配置 - 分析引擎独立配置
    analysis_engine_defaults = {
        "enabled": True,
        "analysis_interval": 2,          # 每几楼层分析一次
        "max_history_records": 100,       # 最大历史记录数
        "llm_context_limit": 10,          # 发给 LLM 的历史记录数量
        "trigger_threshold": 60,          # 行动触发阈值 (0-100)
        "llm": {
            "api_url": "",
            "api_key": "",
            "model": "",
            "temperature": 0.8,
            "max_tokens": 5000,
            "max_retries": 5
        }
    }
    
    # 类型安全检查
    if "analysis_engine" not in settings or not isinstance(settings["analysis_engine"], dict):
        settings["analysis_engine"] = analysis_engine_defaults
        dirty = True
    else:
        if deep_merge(analysis_engine_defaults, settings["analysis_engine"]):
            dirty = True

    # ui_theme 默认配置 - 沉浸式主题引擎
    ui_theme_defaults = {
        "current": "default",
        "preferences": {}
    }
    if "ui_theme" not in settings or not isinstance(settings["ui_theme"], dict):
        settings["ui_theme"] = ui_theme_defaults
        dirty = True
    else:
        if deep_merge(ui_theme_defaults, settings["ui_theme"]):
            dirty = True

    # prompt_injector 注入提示词与情感场景注释默认配置
    prompt_injector_defaults = {
        "enabled": True,
        "custom_template": "",
        "emotion_annotations": {
            "default": "日常、平和对话基准语调",
            "happy": "心情愉悦、开朗、赞许或微笑时使用",
            "sad": "失落、悲伤、委屈、低落或哭腔时使用",
            "angry": "受到直接挑衅、被激怒或发生激烈争吵时使用",
            "surprise": "遇到意料之外事件、震惊或疑惑时使用",
            "fear": "感到危险、恐惧、被威胁或极度不安时使用",
            "panting": "仅在剧烈运动、长跑、极度疲惫或身体剧烈消耗时使用 (严禁日常闲聊误用)",
            "climax": "仅在全剧情最高潮绝境、决战或情绪极值爆发时使用 (严禁轻微情绪波动时误用)",
            "whisper": "窃窃私语、耳语或私密秘密对话时使用",
            "disgust": "极度厌恶、鄙夷、嫌弃或排斥时使用",
            "smug": "自鸣得意、傲娇、得意洋洋或嘲弄时使用"
        }
    }
    if "prompt_injector" not in settings or not isinstance(settings["prompt_injector"], dict):
        settings["prompt_injector"] = prompt_injector_defaults
        dirty = True
    else:
        if deep_merge(prompt_injector_defaults, settings["prompt_injector"]):
            dirty = True

    # minimax_tts 默认配置 - 云端 TTS 商业化引擎
    minimax_tts_defaults = {
        "enabled": False,
        "api_key": "",
        "group_id": "",
        "api_url": "https://api.minimax.chat/v1/t2a_v2",
        "model": "speech-01-turbo",
        "default_voice_id": "female-shaonv",
        "speed": 1.0,
        "vol": 1.0,
        "pitch": 0,
        "audio_format": "mp3",
        "sample_rate": 32000,
        "bitrate": 128000,
        "custom_voices": [],
        "custom_emotions": "default, neutral, happy, sad, angry, fear, whisper, surprise, disgust, smug, panting, climax"
    }
    if "minimax_tts" not in settings or not isinstance(settings["minimax_tts"], dict):
        settings["minimax_tts"] = minimax_tts_defaults
        dirty = True
    else:
        if deep_merge(minimax_tts_defaults, settings["minimax_tts"]):
            dirty = True

    elevenlabs_defaults = {"api_key": "", "api_base": "https://api.elevenlabs.io", "model": "eleven_v3", "default_voice_id": "", "stability": 0.5, "audio_tags": True, "voices": []}
    if not isinstance(settings.get("elevenlabs_tts"), dict):
        settings["elevenlabs_tts"] = elevenlabs_defaults
        dirty = True
    elif deep_merge(elevenlabs_defaults, settings["elevenlabs_tts"]):
        dirty = True

    # fish_audio_tts 默认配置 - Fish.audio 云端/自建 TTS 引擎
    if "fish_audio_tts" not in settings or not isinstance(settings["fish_audio_tts"], dict):
        settings["fish_audio_tts"] = dict(fish_audio_tts_defaults)
        dirty = True
    else:
        if deep_merge(dict(fish_audio_tts_defaults), settings["fish_audio_tts"]):
            dirty = True

    # security 访问控制与密码保护默认配置
    security_defaults = {
        "enabled": False,
        "admin_password": "",
        "api_token": "",
        "protect_docs": True,
        "protect_media": True,
        "mask_secrets": False
    }
    if "security" not in settings or not isinstance(settings["security"], dict):
        settings["security"] = security_defaults
        dirty = True
    else:
        if deep_merge(security_defaults, settings["security"]):
            dirty = True

    # 迁移旧配置（兼容性处理）
    if "analysis_llm" in settings:
        # 如果用户有旧的 analysis_llm 配置，迁移到 analysis_engine.llm
        old_llm = settings.pop("analysis_llm")
        if deep_merge(old_llm, settings["analysis_engine"]["llm"]):
            pass  # 合并旧配置到新位置
        dirty = True
    
    # 迁移 phone_call 中的旧分析配置
    phone_call = settings.get("phone_call", {})
    if "continuous_analysis" in phone_call:
        old_ca = phone_call.pop("continuous_analysis")
        settings["analysis_engine"]["analysis_interval"] = old_ca.get("analysis_interval", 3)
        settings["analysis_engine"]["max_history_records"] = old_ca.get("max_history_records", 100)
        settings["analysis_engine"]["llm_context_limit"] = old_ca.get("llm_context_limit", 10)
        dirty = True
    if "live_character" in phone_call:
        old_lc = phone_call.pop("live_character")
        settings["analysis_engine"]["trigger_threshold"] = old_lc.get("threshold", 60)
        dirty = True
    if "smart_trigger" in phone_call:
        phone_call.pop("smart_trigger")  # 已废弃，直接删除
        dirty = True


    if dirty:
        save_json(SETTINGS_FILE, settings)

    # 确保物理路径存在
    base_dir = settings["base_dir"]
    cache_dir = settings["cache_dir"]

    if not os.path.exists(cache_dir): os.makedirs(cache_dir, exist_ok=True)
    if not os.path.exists(base_dir): os.makedirs(base_dir, exist_ok=True)

    with _CONFIG_LOCK:
        _INIT_SETTINGS_CACHE["sig"] = (os.path.abspath(SETTINGS_FILE), _file_signature(SETTINGS_FILE))
        _INIT_SETTINGS_CACHE["data"] = copy.deepcopy(settings)

    return settings

# 获取当前配置的快捷函数
def get_current_dirs():
    s = init_settings()
    return s["base_dir"], s["cache_dir"]

def get_sovits_host():
    """获取配置的 GPT-SoVITS 服务地址"""
    s = init_settings()
    return s.get("sovits_host", SOVITS_HOST)


def get_manager_port():
    """获取配置的后台服务端口 (Manager Port)"""
    s = init_settings()
    try:
        return int(s.get("manager_port", DEFAULT_MANAGER_PORT))
    except (ValueError, TypeError):
        return DEFAULT_MANAGER_PORT


def get_character_mappings():
    """获取角色-模型映射表"""
    return load_json(MAPPINGS_FILE)


def get_bound_characters():
    """获取所有已绑定模型的角色名列表"""
    mappings = get_character_mappings()
    return list(mappings.keys())


def is_character_bound(char_name: str) -> bool:
    """检查角色是否已绑定模型"""
    mappings = get_character_mappings()
    return char_name in mappings


def get_character_provider(char_name: str) -> str:
    """
    获取角色所绑定的 TTS 引擎供应商
    
    Returns:
        'minimax', 'fish_audio' 或 'gpt_sovits'
    """
    if not char_name:
        return "gpt_sovits"
    
    if char_name.startswith("elevenlabs:"):
        return "elevenlabs"

    # 允许直接传递绑定目标值
    if char_name.startswith("minimax:") or char_name.startswith("minimax_"):
        return "minimax"
    if char_name.startswith("fish:") or char_name.startswith("fish_audio:"):
        return "fish_audio"
    if char_name.startswith("edge:") or char_name.startswith("edge_tts:"):
        return "edge_tts"
    if char_name.startswith("doubao:"):
        return "doubao"

    mappings = get_character_mappings()
    target = str(mappings.get(char_name, ""))
    if target.startswith("elevenlabs:"):
        return "elevenlabs"
    if target.startswith("minimax:") or target.startswith("minimax_"):
        return "minimax"
    if target.startswith("fish:") or target.startswith("fish_audio:"):
        return "fish_audio"
    if target.startswith("edge:") or target.startswith("edge_tts:"):
        return "edge_tts"
    if target.startswith("doubao:"):
        return "doubao"
    return "gpt_sovits"


def is_minimax_character(char_name: str) -> bool:
    """检查角色是否绑定了 MiniMax 声线"""
    return get_character_provider(char_name) == "minimax"


def is_fish_audio_character(char_name: str) -> bool:
    """检查角色是否绑定了 Fish.audio 声线"""
    return get_character_provider(char_name) == "fish_audio"


def get_character_voice_id(char_name: str, default: str = "female-shaonv") -> str:
    """获取 MiniMax 角色的音色 ID"""
    if not char_name:
        return default
    if char_name.startswith("minimax:"):
        return char_name[len("minimax:"):].strip() or default
    elif char_name.startswith("minimax_"):
        return char_name[len("minimax_"):].strip() or default

    mappings = get_character_mappings()
    target = str(mappings.get(char_name, ""))
    if target.startswith("minimax:"):
        return target[len("minimax:"):].strip() or default
    elif target.startswith("minimax_"):
        return target[len("minimax_"):].strip() or default
    return default


def get_character_fish_voice_id(char_name: str, default: str = "") -> str:
    """获取 Fish.audio 角色的音色 reference_id"""
    if not char_name:
        return default
    if char_name.startswith("fish:"):
        return char_name[len("fish:"):].strip() or default
    elif char_name.startswith("fish_audio:"):
        return char_name[len("fish_audio:"):].strip() or default

    mappings = get_character_mappings()
    target = str(mappings.get(char_name, ""))
    if target.startswith("fish:"):
        return target[len("fish:"):].strip() or default
    elif target.startswith("fish_audio:"):
        return target[len("fish_audio:"):].strip() or default
    return default


def filter_bound_speakers(speakers: list) -> list:
    """
    过滤说话人列表，只保留已绑定模型的角色
    
    Args:
        speakers: 说话人列表
        
    Returns:
        已绑定模型的说话人列表
    """
    mappings = get_character_mappings()
    bound_speakers = [s for s in speakers if s in mappings]
    
    if len(bound_speakers) < len(speakers):
        unbound = [s for s in speakers if s not in mappings]
        print(f"[Config] ⚠️ 以下角色未绑定模型，已过滤: {unbound}")
    
    return bound_speakers


def apply_text_replacements(text: str, replacements: dict = None) -> str:
    """
    对待合成 TTS 文本执行发音纠正与多音字替换
    
    Args:
        text: 待处理文本
        replacements: 替换字典 { "原词": "替换词" }，若为空则自动读取系统配置
        
    Returns:
        替换后的文本
    """
    if not text:
        return text
        
    if replacements is None:
        settings = init_settings()
        msg_processing = settings.get("message_processing", {})
        replacements = msg_processing.get("text_replacements", {})
        
    if not isinstance(replacements, dict) or not replacements:
        return text
        
    # 按原词长度降序排序（避免短词破坏长词匹配）
    sorted_pairs = sorted(replacements.items(), key=lambda x: len(x[0]), reverse=True)
    
    processed = text
    for old_word, new_word in sorted_pairs:
        if old_word and old_word in processed:
            processed = processed.replace(old_word, str(new_word))
            
    return processed


def get_security_settings() -> dict:
    """
    获取安全鉴权配置 (支持环境变量优先覆盖)
    """
    s = init_settings()
    sec = s.get("security", {})
    
    env_admin_pass = os.environ.get("ADMIN_PASSWORD", "").strip()
    env_api_token = os.environ.get("API_TOKEN", "").strip()

    admin_password = env_admin_pass if env_admin_pass else sec.get("admin_password", "")
    api_token = env_api_token if env_api_token else sec.get("api_token", "")
    
    # 若配置了密码或 Token，或者显式开启了 enabled，则激活安全拦截
    enabled = sec.get("enabled", False) or bool(admin_password or api_token)

    return {
        "enabled": enabled,
        "admin_password": admin_password,
        "api_token": api_token,
        "protect_docs": bool(sec.get("protect_docs", True)),
        "protect_media": bool(sec.get("protect_media", True)),
        "mask_secrets": bool(sec.get("mask_secrets", False)),
    }


def mask_secret(value: str) -> str:
    """将敏感密钥脱敏为可识别且随原值唯一变化的稳定掩码，保留缓存指纹区分度。"""
    raw = str(value or "").strip()
    if not raw:
        return ""
    if is_masked_secret(raw):
        return raw
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]
    if len(raw) <= 6:
        return f"***{digest}"
    return f"{raw[:3]}***{raw[-2:]}_{digest}"


def is_masked_secret(value: str) -> bool:
    """判断字符串是否为本系统生成的脱敏掩码。"""
    if not isinstance(value, str):
        return False
    text = value.strip()
    if not text:
        return False
    if text.startswith(_MASK_PREFIX):
        return True
    return "***" in text


_SECRET_PATHS = (
    ("security", "admin_password"),
    ("security", "api_token"),
    ("minimax_tts", "api_key"),
    ("elevenlabs_tts", "api_key"),
    ("fish_audio_tts", "api_key"),
    ("phone_call", "llm", "api_key"),
    ("analysis_engine", "llm", "api_key"),
)


def _get_nested(data: dict, path: tuple):
    cur = data
    for key in path:
        if not isinstance(cur, dict) or key not in cur:
            return None
        cur = cur[key]
    return cur


def _set_nested(data: dict, path: tuple, value):
    cur = data
    for key in path[:-1]:
        if not isinstance(cur, dict) or key not in cur or not isinstance(cur[key], dict):
            return
        cur = cur[key]
    if isinstance(cur, dict) and path[-1] in cur:
        cur[path[-1]] = value


def sanitize_settings_for_client(
    settings: dict,
    *,
    mask_api_keys: bool = None,
    always_mask_security: bool = True,
) -> dict:
    """
    面向客户端返回脱敏后的配置副本：
    - always_mask_security=True 时始终隐藏 security.admin_password 与 api_token；
    - 当安全防护启用或显式 mask_api_keys=True 时，同步隐藏所有第三方 TTS / LLM API Key。
    """
    sanitized = copy.deepcopy(settings) if isinstance(settings, dict) else {}
    sec = sanitized.get("security") if isinstance(sanitized.get("security"), dict) else {}
    sec_enabled = bool(
        sec.get("enabled")
        or str(sec.get("admin_password") or "").strip()
        or str(sec.get("api_token") or "").strip()
        or os.environ.get("ADMIN_PASSWORD", "").strip()
        or os.environ.get("API_TOKEN", "").strip()
    )
    should_mask_keys = bool(
        mask_api_keys if mask_api_keys is not None else (sec_enabled or sec.get("mask_secrets", False))
    )

    for path in _SECRET_PATHS:
        is_sec_field = path[0] == "security"
        if is_sec_field and not always_mask_security and not should_mask_keys:
            continue
        if not is_sec_field and not should_mask_keys:
            continue
        val = _get_nested(sanitized, path)
        if isinstance(val, str) and val.strip():
            _set_nested(sanitized, path, mask_secret(val))
    return sanitized


def restore_masked_secrets(updates: dict, current: dict) -> dict:
    """保存配置前，将前端原样回传的脱敏掩码自动还原为服务端保存的真实密钥，防止误覆盖。"""
    if not isinstance(updates, dict) or not isinstance(current, dict):
        return updates
    restored = copy.deepcopy(updates)
    for path in _SECRET_PATHS:
        incoming = _get_nested(restored, path)
        if isinstance(incoming, str) and is_masked_secret(incoming):
            existing = _get_nested(current, path)
            if isinstance(existing, str):
                _set_nested(restored, path, existing)
    return restored


def resolve_effective_secret(provided: str, stored_secret: str) -> str:
    """测试/代理接口收到脱敏掩码时自动还原为服务端真实密钥。"""
    candidate = str(provided or "").strip()
    if is_masked_secret(candidate):
        return str(stored_secret or "").strip()
    return candidate


def _constant_time_match(candidate: str, expected: str) -> bool:
    if not candidate or not expected:
        return False
    return hmac.compare_digest(candidate.encode("utf-8"), expected.encode("utf-8"))


def verify_auth_token(token: str) -> bool:
    """
    校验给定的 Token 或密码是否合法 (恒定时间比对，支持 URL 编码解码)
    """
    sec = get_security_settings()
    if not sec["enabled"] and not sec["admin_password"] and not sec["api_token"]:
        return True  # 未配置密码或 Token，免密放行

    clean_token = (token or "").strip()
    if not clean_token:
        return False

    candidates = [clean_token]
    unquoted_token = unquote(clean_token)
    if unquoted_token != clean_token:
        candidates.append(unquoted_token)

    valid_tokens = []
    if sec["admin_password"]:
        p = sec["admin_password"].strip()
        valid_tokens.append(p)
        up = unquote(p)
        if up != p:
            valid_tokens.append(up)
    if sec["api_token"]:
        t = sec["api_token"].strip()
        valid_tokens.append(t)
        ut = unquote(t)
        if ut != t:
            valid_tokens.append(ut)

    matched = False
    for expected in valid_tokens:
        for cand in candidates:
            if _constant_time_match(cand, expected):
                matched = True
    return matched


