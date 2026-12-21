"""健康诊断、缓存清理和 Edge 音色查询。"""
from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel, Field

from services.diagnostics_service import diagnostics_service
from services.tts_backends.edge_tts_backend import edge_tts_backend
router = APIRouter()


class CachePruneRequest(BaseModel):
    tts_cache_mb: float = Field(default=500.0, ge=10.0, le=20480.0)
    fulltext_mb: float = Field(default=500.0, ge=10.0, le=20480.0)
    auto_calls_mb: float = Field(default=200.0, ge=10.0, le=20480.0)
    eavesdrop_mb: float = Field(default=200.0, ge=10.0, le=20480.0)


@router.get("/diagnostics/doctor")
def get_doctor_report():
    """一键获取脱敏后的系统健康诊断报告。"""
    return diagnostics_service.collect_report()


@router.post("/diagnostics/cache/prune")
def prune_all_caches(req: CachePruneRequest = CachePruneRequest()):
    """按配额对多目录音频缓存执行 LRU 回收。"""
    return diagnostics_service.prune_caches(
        tts_cache_mb=req.tts_cache_mb,
        fulltext_mb=req.fulltext_mb,
        auto_calls_mb=req.auto_calls_mb,
        eavesdrop_mb=req.eavesdrop_mb,
    )


@router.get("/tts/edge/voices")
def get_edge_voices():
    """获取零配置免费 Edge-TTS 内置精选音色清单。"""
    return {
        "status": "ok",
        "health": edge_tts_backend.health_check(),
        "voices": edge_tts_backend.list_voices(),
    }
