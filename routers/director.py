"""EchoCore 4.0 AI 自动导演与剧本持久化路由 (/api/v1/director/*)。"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from database import DatabaseManager
from services.director_service import (
    DEFAULT_EXCLUDE_TAGS,
    DEFAULT_NARRATOR,
    build_director_prompts,
    normalize_user_script,
    plan_script,
    segment_text,
)

router = APIRouter(prefix="/api/v1/director")
db = DatabaseManager()

_HASH_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def _validate_message_hash(message_hash: str) -> str:
    clean = (message_hash or "").strip()
    if not _HASH_PATTERN.fullmatch(clean):
        raise HTTPException(status_code=400, detail="无效的 message_hash 标识")
    return clean


class SegmentRequest(BaseModel):
    raw_text: str = Field(..., min_length=0)
    exclude_tags: Optional[str] = DEFAULT_EXCLUDE_TAGS
    known_speakers: Optional[List[str]] = None
    speaker_emotions: Optional[Dict[str, List[str]]] = None
    narrator: Optional[str] = DEFAULT_NARRATOR


class PlanRequest(BaseModel):
    swipe_id: Optional[int] = None
    llm_output: Optional[str] = None
    raw_text: str = Field(..., min_length=0)
    message_hash: Optional[str] = None
    chat_id: Optional[str] = ""
    message_id: Optional[int] = None
    known_speakers: Optional[List[str]] = None
    speaker_emotions: Optional[Dict[str, List[str]]] = None
    narrator: Optional[str] = DEFAULT_NARRATOR
    exclude_tags: Optional[str] = DEFAULT_EXCLUDE_TAGS
    force_reanalyze: bool = False
    llm_config: Optional[Dict[str, Any]] = None


class ScriptUpdateRequest(BaseModel):
    version: Optional[str] = "1.0"
    source: Optional[str] = "user_edited"
    chat_id: Optional[str] = ""
    message_id: Optional[int] = None
    narrator: Optional[str] = DEFAULT_NARRATOR
    scene: Optional[Dict[str, Any]] = None
    segments: List[Dict[str, Any]]


@router.post("/segment")
def director_segment(req: SegmentRequest):
    """仅执行纯代码确定性正文清洗与分句，并附带可直接投喂 LLM 的紧凑 Prompt。"""
    seg_info = segment_text(req.raw_text, exclude_tags=req.exclude_tags)
    prompt_payload = build_director_prompts(
        seg_info["segments"],
        known_speakers=req.known_speakers,
        speaker_emotions=req.speaker_emotions,
        narrator=req.narrator or DEFAULT_NARRATOR,
    )
    return {
        "message_hash": seg_info["message_hash"],
        "clean_text": seg_info["clean_text"],
        "segments": seg_info["segments"],
        "prompt_payload": prompt_payload,
    }


@router.post("/plan")
async def director_plan(req: PlanRequest):
    """执行 AI 自动导演分析（支持 SQLite 缓存命中、强制重分析与规则降级）。"""
    validated_hash: Optional[str] = None
    if req.message_hash:
        validated_hash = _validate_message_hash(req.message_hash)

    return await plan_script(
        req.raw_text,
        message_hash=validated_hash,
        swipe_id=req.swipe_id,
        llm_output=req.llm_output,
        chat_id=req.chat_id or "",
        message_id=req.message_id,
        known_speakers=req.known_speakers,
        speaker_emotions=req.speaker_emotions,
        narrator=req.narrator or DEFAULT_NARRATOR,
        exclude_tags=req.exclude_tags,
        force_reanalyze=req.force_reanalyze,
        llm_config=req.llm_config,
        db=db,
    )


@router.get("/scripts/{message_hash}")
def get_director_script(message_hash: str):
    """查询已持久化的 AudioScript。"""
    clean_hash = _validate_message_hash(message_hash)
    script = db.get_audio_script(clean_hash)
    if not script:
        raise HTTPException(status_code=404, detail="剧本不存在")
    return script


@router.put("/scripts/{message_hash}")
def save_director_script(message_hash: str, req: ScriptUpdateRequest):
    """保存前端单句纠错或酒馆主 LLM 生成后的 AudioScript。"""
    clean_hash = _validate_message_hash(message_hash)
    payload = req.model_dump() if hasattr(req, "model_dump") else req.dict()
    try:
        normalized = normalize_user_script(clean_hash, payload)
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err

    saved = db.save_audio_script(
        clean_hash,
        normalized,
        chat_id=normalized["chat_id"],
        message_id=normalized["message_id"],
        source=normalized["source"],
    )
    return saved


@router.delete("/scripts/{message_hash}")
def delete_director_script(message_hash: str):
    """清除指定消息的持久化剧本缓存。"""
    clean_hash = _validate_message_hash(message_hash)
    deleted = db.delete_audio_script(clean_hash)
    return {
        "status": "ok",
        "deleted": deleted,
        "message_hash": clean_hash,
    }
