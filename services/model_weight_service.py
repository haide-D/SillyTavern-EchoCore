"""
模型权重管理服务

统一管理 GPT/SoVITS 模型权重的切换和状态追踪。
被 routers/tts.py 和 routers/phone_call.py 共同使用。

特性:
- 单例模式，确保全局状态一致
- 异步锁机制，防止并发切换导致声音错乱
- 上下文管理器，方便锁定模型使用期间
"""

import os
import glob
import asyncio
import logging
import httpx
from services.local_http import model_trust_env
from services.sovits_paths import map_sovits_path
from typing import Optional, Dict
from contextlib import asynccontextmanager

from config import load_json, SETTINGS_FILE, get_current_dirs, get_sovits_host

logger = logging.getLogger(__name__)


class ModelWeightService:
    """模型权重管理服务 - 单例模式"""
    
    _instance = None
    
    def __new__(cls):
        if cls._instance is None:
            cls._instance = super().__new__(cls)
            cls._instance._initialized = False
        return cls._instance
    
    def __init__(self):
        if self._initialized:
            return
        
        # 当前加载的模型权重状态
        self._current_loaded = {
            "gpt_path": None,
            "sovits_path": None
        }
        
        # 全局模型锁 - 防止并发切换
        self._model_lock = asyncio.Lock()
        
        # 当前持有锁的任务信息（用于调试）
        self._lock_holder = None
        
        # 等待队列计数（用于监控）
        self._waiting_count = 0
        
        self._initialized = True
        logger.info("[ModelWeightService] 服务初始化完成 (含全局锁)")
    
    @property
    def current_gpt_path(self) -> Optional[str]:
        """获取当前加载的 GPT 权重路径"""
        return self._current_loaded["gpt_path"]
    
    @property
    def current_sovits_path(self) -> Optional[str]:
        """获取当前加载的 SoVITS 权重路径"""
        return self._current_loaded["sovits_path"]
    
    @property
    def is_locked(self) -> bool:
        """检查模型是否被锁定"""
        return self._model_lock.locked()
    
    @property
    def waiting_count(self) -> int:
        """获取等待队列中的任务数"""
        return self._waiting_count
    
    @asynccontextmanager
    async def use_model(self, char_name: str, task_name: str = "unknown", *, direct=False):
        """持锁切换；调用方仅在切换成功时使用模型。"""
        async with self.acquire_lock(task_name):
            yield await self.switch_to_character(char_name, direct=direct)

    @asynccontextmanager
    async def acquire_lock(self, task_name: str = "unknown"):
        """取消排队、切换异常和正常退出都恢复锁状态。"""
        self._waiting_count += 1
        try:
            await self._model_lock.acquire()
        finally:
            self._waiting_count -= 1
        self._lock_holder = task_name
        try:
            yield
        finally:
            self._lock_holder = None
            self._model_lock.release()

    async def ensure_weights(self, gpt_path: Optional[str] = None, sovits_path: Optional[str] = None) -> Dict:
        """在已持锁状态下按需原子切换 GPT/SoVITS 权重（相同权重自动跳过）。"""
        if gpt_path:
            res_gpt = await self.set_gpt_weights(gpt_path, skip_if_same=True)
            if not res_gpt["success"]:
                return res_gpt
        if sovits_path:
            res_sovits = await self.set_sovits_weights(sovits_path, skip_if_same=True)
            if not res_sovits["success"]:
                return res_sovits
        return {"success": True, "message": "模型权重已就绪", "skipped": True}
    
    def get_model_config(self, char_name: str, *, direct=False) -> Optional[Dict]:
        """
        获取角色对应的模型配置（GPT/SoVITS 权重路径）
        
        Args:
            char_name: 角色名称
            
        Returns:
            模型配置 {gpt_path, sovits_path, model_folder} 或 None
        """
        # 获取角色到模型文件夹的映射 (支持 mapping 或模型名直通)
        mappings = {} if direct else load_json(os.path.join(os.path.dirname(SETTINGS_FILE), "character_mappings.json"))
        base_dir, _ = get_current_dirs()
        
        if char_name in mappings:
            model_folder = mappings[char_name]
        elif os.path.exists(os.path.join(base_dir, char_name)):
            model_folder = char_name
        else:
            print(f"[ModelWeightService] 错误: 角色 {char_name} 未绑定模型且无同名模型文件夹")
            return None
        
        model_path = os.path.join(base_dir, model_folder)
        
        if not os.path.exists(model_path):
            print(f"[ModelWeightService] 错误: 模型目录不存在: {model_path}")
            return None
        
        # 查找权重文件
        gpt_files = glob.glob(os.path.join(model_path, "*.ckpt"))
        sovits_files = glob.glob(os.path.join(model_path, "*.pth"))
        
        gpt_path = gpt_files[0] if gpt_files else None
        sovits_path = sovits_files[0] if sovits_files else None
        
        if not gpt_path or not sovits_path:
            print(f"[ModelWeightService] 警告: 模型 {model_folder} 权重文件不完整 (GPT: {bool(gpt_path)}, SoVITS: {bool(sovits_path)})")
            return None
        
        return {
            "gpt_path": gpt_path,
            "sovits_path": sovits_path,
            "model_folder": model_folder
        }
    
    async def set_gpt_weights(self, weights_path: str, skip_if_same: bool = True) -> Dict:
        """
        切换 GPT 权重（注意：此方法不获取锁，调用方需自行管理锁）
        
        Args:
            weights_path: 权重文件路径
            skip_if_same: 如果相同则跳过切换
            
        Returns:
            {"success": bool, "message": str, "skipped": bool}
        """
        # 检查是否需要切换
        remote_path = map_sovits_path(weights_path)
        target = (get_sovits_host(), remote_path)
        if skip_if_same and self._current_loaded["gpt_path"] == weights_path and self._current_loaded.get("gpt_target") == target:
            print("[ModelWeightService] ⏭️ GPT 权重相同，跳过切换")
            return {"success": True, "message": "权重相同，已跳过", "skipped": True}
        
        # 检查文件是否存在
        if not os.path.exists(weights_path):
            return {"success": False, "message": f"GPT 权重文件不存在: {weights_path}", "skipped": False}
        
        try:
            sovits_host = get_sovits_host()
            url = f"{sovits_host}/set_gpt_weights"
            print(f"[ModelWeightService] 🔄 异步切换 GPT 权重: {weights_path}")
            
            async with httpx.AsyncClient(timeout=120.0, trust_env=model_trust_env(url)) as client:
                resp = await client.get(url, params={"weights_path": remote_path})
            
            if resp.status_code != 200:
                print(f"[ModelWeightService] ❌ GPT 权重切换失败: {resp.status_code} - {resp.text}")
                return {"success": False, "message": f"服务返回错误: {resp.status_code} - {resp.text[:1000]}", "skipped": False}
            
            # 更新状态
            self._current_loaded["gpt_path"] = weights_path
            self._current_loaded["gpt_target"] = target
            print("[ModelWeightService] ✅ GPT 权重已切换")
            return {"success": True, "message": resp.text, "skipped": False}
            
        except httpx.ConnectError:
            print("[ModelWeightService] ❌ 无法连接到 GPT-SoVITS 服务")
            return {"success": False, "message": "无法连接到 GPT-SoVITS 服务", "skipped": False}
        except httpx.TimeoutException:
            print("[ModelWeightService] ❌ 连接超时")
            return {"success": False, "message": "连接超时", "skipped": False}
        except Exception as e:
            print(f"[ModelWeightService] ❌ 异常: {e}")
            return {"success": False, "message": str(e), "skipped": False}
    
    async def set_sovits_weights(self, weights_path: str, skip_if_same: bool = True) -> Dict:
        """
        切换 SoVITS 权重（注意：此方法不获取锁，调用方需自行管理锁）
        
        Args:
            weights_path: 权重文件路径
            skip_if_same: 如果相同则跳过切换
            
        Returns:
            {"success": bool, "message": str, "skipped": bool}
        """
        # 检查是否需要切换
        remote_path = map_sovits_path(weights_path)
        target = (get_sovits_host(), remote_path)
        if skip_if_same and self._current_loaded["sovits_path"] == weights_path and self._current_loaded.get("sovits_target") == target:
            print("[ModelWeightService] ⏭️ SoVITS 权重相同，跳过切换")
            return {"success": True, "message": "权重相同，已跳过", "skipped": True}
        
        # 检查文件是否存在
        if not os.path.exists(weights_path):
            return {"success": False, "message": f"SoVITS 权重文件不存在: {weights_path}", "skipped": False}
        
        try:
            sovits_host = get_sovits_host()
            url = f"{sovits_host}/set_sovits_weights"
            print(f"[ModelWeightService] 🔄 异步切换 SoVITS 权重: {weights_path}")
            
            async with httpx.AsyncClient(timeout=120.0, trust_env=model_trust_env(url)) as client:
                resp = await client.get(url, params={"weights_path": remote_path})
            
            if resp.status_code != 200:
                print(f"[ModelWeightService] ❌ SoVITS 权重切换失败: {resp.status_code} - {resp.text}")
                return {"success": False, "message": f"服务返回错误: {resp.status_code} - {resp.text[:1000]}", "skipped": False}
            
            # 更新状态
            self._current_loaded["sovits_path"] = weights_path
            self._current_loaded["sovits_target"] = target
            print("[ModelWeightService] ✅ SoVITS 权重已切换")
            return {"success": True, "message": resp.text, "skipped": False}
            
        except httpx.ConnectError:
            print("[ModelWeightService] ❌ 无法连接到 GPT-SoVITS 服务")
            return {"success": False, "message": "无法连接到 GPT-SoVITS 服务", "skipped": False}
        except httpx.TimeoutException:
            print("[ModelWeightService] ❌ 连接超时")
            return {"success": False, "message": "连接超时", "skipped": False}
        except Exception as e:
            print(f"[ModelWeightService] ❌ 异常: {e}")
            return {"success": False, "message": str(e), "skipped": False}
    
    async def switch_to_character(self, char_name: str, *, direct=False) -> bool:
        """
        切换到指定角色的模型权重（同时切换 GPT 和 SoVITS）
        注意：此方法不获取锁，建议使用 use_model() 上下文管理器
        
        Args:
            char_name: 角色名称
            
        Returns:
            是否切换成功
        """
        config = self.get_model_config(char_name, direct=direct)
        if not config:
            return False
        result = await self.ensure_weights(config["gpt_path"], config["sovits_path"])
        return result["success"]

    def reset_state(self):
        """重置状态（用于调试或服务重启后同步）"""
        self._current_loaded = {
            "gpt_path": None,
            "sovits_path": None
        }
        self._lock_holder = None
        self._waiting_count = 0
        print("[ModelWeightService] 🔄 状态已重置")
    
    def get_status(self) -> Dict:
        """获取服务状态（用于调试和监控）"""
        return {
            "current_gpt_path": self._current_loaded["gpt_path"],
            "current_sovits_path": self._current_loaded["sovits_path"],
            "is_locked": self._model_lock.locked(),
            "lock_holder": self._lock_holder,
            "waiting_count": self._waiting_count
        }


# 全局单例实例
model_weight_service = ModelWeightService()
