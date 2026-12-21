# -*- coding: utf-8 -*-
"""Edge 语音和健康诊断回归。"""
import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import diagnostics as diag_routes
from services.tts_backends.edge_tts_backend import EdgeTTSBackend, format_edge_rate, detect_language


class _FakeCommunicator:
    calls = []

    def __init__(self, text, voice, rate, pitch):
        self.text = text
        self.voice = voice
        self.rate = rate
        self.pitch = pitch
        _FakeCommunicator.calls.append((text, voice, rate, pitch))

    async def save(self, out_path):
        Path(out_path).write_bytes(b"ID3" + b"\x00" * 256)


class EdgeTTSTests(unittest.TestCase):
    def test_detect_language(self):
        self.assertEqual(detect_language("你好，今天天气真不错。"), "zh")
        self.assertEqual(detect_language("おはようございます、元気ですか？"), "ja")
        self.assertEqual(detect_language("안녕하세요, 반갑습니다."), "ko")
        self.assertEqual(detect_language("Hello world, this is EchoCore."), "en")

    def test_edge_tts_offline_synthesize_and_cache(self):
        _FakeCommunicator.calls.clear()
        backend = EdgeTTSBackend(communicator_factory=_FakeCommunicator)
        self.assertTrue(backend.health_check()["available"])
        self.assertEqual(format_edge_rate(1.2), "+20%")
        self.assertEqual(format_edge_rate(0.85), "-15%")

        with tempfile.TemporaryDirectory() as tmp, \
             patch("services.tts_backends.edge_tts_backend.get_current_dirs", return_value=(tmp, tmp)):
            first = asyncio.run(backend.synthesize("夜深了，别出声。", emotion="whisper", speed=1.0))
            self.assertFalse(first["cached"])
            self.assertEqual(first["voice_id"], "zh-CN-XiaoxiaoNeural")
            self.assertTrue(Path(first["file_path"]).is_file())
            self.assertEqual(len(_FakeCommunicator.calls), 1)
            self.assertEqual(_FakeCommunicator.calls[0][2], "-12%")
            self.assertEqual(_FakeCommunicator.calls[0][3], "-3Hz")

            cached, fn, _ = backend.check_cache("夜深了，别出声。", emotion="whisper", speed=1.0)
            self.assertTrue(cached)
            self.assertEqual(fn, first["filename"])

            second = asyncio.run(backend.synthesize("夜深了，别出声。", emotion="whisper", speed=1.0))
            self.assertTrue(second["cached"])
            self.assertEqual(len(_FakeCommunicator.calls), 1)

            # 日语自动匹配日语默认声线
            ja = asyncio.run(backend.synthesize("おはようございます"))
            self.assertEqual(ja["voice_id"], "ja-JP-NanamiNeural")

class DiagnosticsRouterTests(unittest.TestCase):
    def test_doctor_and_platform_endpoints_never_leak_secrets(self):
        app = FastAPI()
        app.include_router(diag_routes.router, prefix="/api/v1")
        client = TestClient(app)

        fake_settings = {
            "manager_port": 3000,
            "security": {"enabled": True, "admin_password": "TOP_SECRET_PASSWORD_999", "api_token": "TOP_SECRET_TOKEN_888"},
            "elevenlabs_tts": {"api_key": "SUPER_SECRET_ELEVEN_KEY_777"},
        }
        with patch("services.diagnostics_service.init_settings", return_value=fake_settings), \
             patch("services.diagnostics_service.get_security_settings", return_value={
                 "enabled": True, "admin_password": "TOP_SECRET_PASSWORD_999", "api_token": "TOP_SECRET_TOKEN_888",
                 "protect_docs": True, "protect_media": True, "mask_secrets": True,
             }):
            resp = client.get("/api/v1/diagnostics/doctor")
            self.assertEqual(resp.status_code, 200)
            raw_body = resp.text
            self.assertNotIn("TOP_SECRET_PASSWORD_999", raw_body)
            self.assertNotIn("TOP_SECRET_TOKEN_888", raw_body)
            self.assertNotIn("SUPER_SECRET_ELEVEN_KEY_777", raw_body)
            data = resp.json()
            self.assertEqual(data["status"], "ok")
            self.assertTrue(data["security_posture"]["auth_enabled"])
            self.assertNotIn("usage_today", data)

        for path in ("usage/summary", "backends/capabilities", "text/normalize"):
            self.assertEqual(client.get("/api/v1/" + path).status_code, 404)

        edge_voices = client.get("/api/v1/tts/edge/voices")
        self.assertEqual(edge_voices.status_code, 200)
        self.assertGreaterEqual(len(edge_voices.json()["voices"]), 6)


if __name__ == "__main__":
    unittest.main()
