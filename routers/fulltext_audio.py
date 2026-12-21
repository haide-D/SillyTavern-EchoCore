"""持久化全文成品；只接收 PCM WAV ，不请求外部供应商。"""
import os
import re
import tempfile
import wave
import hashlib
from typing import Dict, List
from pydantic import BaseModel, Field
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from config import DATA_DIR
from database import DatabaseManager

router = APIRouter(prefix='/fulltext-audio')
MAX_BYTES = 200 * 1024 * 1024
MAX_BATCH_KEYS = 200


class Identity(BaseModel):
    identity: str = Field(max_length=1000000)


class BatchStatusRequest(BaseModel):
    keys: List[str] = Field(default_factory=list)
    scripts: Dict[str, str] = Field(default_factory=dict)


@router.post('/identity')
def identify(body: Identity):
    return {'key': hashlib.sha256(body.identity.encode('utf-8')).hexdigest()}


@router.post('/batch-status')
def batch_status(body: BatchStatusRequest):
    if len(body.keys) > MAX_BATCH_KEYS:
        raise HTTPException(400, f'单次批量状态查询最多支持 {MAX_BATCH_KEYS} 条')
    directory = Path(DATA_DIR) / 'fulltext_audio'
    exists_map = {}
    resolved = {}
    # 一次读取整批剧本修订，跨设备恢复时不会播放上次纠错前的成品。
    ids = [body.scripts[key] for key in body.keys if key in body.scripts]
    versions = DatabaseManager().get_audio_script_versions(ids) if ids else {}
    for key in body.keys:
        if not re.fullmatch(r'[a-f0-9]{64}', key):
            raise HTTPException(400, f'无效的全文音频标识: {key}')
        revision = versions.get(body.scripts.get(key))
        actual = hashlib.sha256(f'{key}:{revision}'.encode()).hexdigest() if revision else key
        resolved[key] = actual
        exists_map[key] = (directory / f'{actual}.wav').is_file()
    return {'exists': exists_map, 'resolved': resolved} if ids else {'exists': exists_map}


def audio_path(key: str) -> Path:
    if not re.fullmatch(r'[a-f0-9]{64}', key):
        raise HTTPException(400, '无效的全文音频标识')
    directory = Path(DATA_DIR) / 'fulltext_audio'
    directory.mkdir(parents=True, exist_ok=True)
    return directory / f'{key}.wav'


@router.get('/{key}/status')
def status(key: str):
    return {'exists': audio_path(key).is_file()}


@router.get('/{key}')
def download(key: str):
    target = audio_path(key)
    if not target.is_file():
        raise HTTPException(404, '完整音频不存在，请重新生成')
    return FileResponse(target, media_type='audio/wav', filename='全文朗读.wav',
                        headers={'Cache-Control': 'no-cache'})


@router.put('/{key}')
async def save(key: str, request: Request):
    target = audio_path(key)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=target.parent, suffix='.tmp', delete=False) as output:
            temporary = output.name
            size = 0
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_BYTES:
                    raise HTTPException(413, '全文音频超过 200MB，请分成较短的消息')
                output.write(chunk)
        try:
            with wave.open(temporary, 'rb') as audio:
                if (audio.getnchannels() != 1 or audio.getsampwidth() != 2 or
                        audio.getframerate() != 24000 or audio.getnframes() == 0):
                    raise ValueError('unsupported PCM')
                frames = audio.getnframes()
                if len(audio.readframes(frames)) != frames * 2:
                    raise ValueError('truncated PCM')
        except (wave.Error, EOFError, ValueError):
            raise HTTPException(400, '需要完整的 24kHz 单声道 PCM16 WAV 文件')
        os.replace(temporary, target)
        return {'exists': True}
    finally:
        if temporary and os.path.exists(temporary):
            os.unlink(temporary)
