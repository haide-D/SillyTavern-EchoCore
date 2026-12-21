# -*- coding: utf-8 -*-
"""
包 1 专项回归测试：路径安全边界、鉴权收紧与 WebSocket 鉴权、配置缓存与密钥脱敏、
GPT-SoVITS 跨角色防串音与原子切模、模型锁计数修复、MP3 时长识别与多目录 LRU 清理。
"""

import asyncio
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import config
from middleware.auth_middleware import AuthMiddleware
from routers import admin as admin_routes
from routers import phone_call as phone_call_routes
from routers import system as system_routes
from routers import tts as tts_routes
from services.model_weight_service import ModelWeightService
from services.path_security import (
    PathSecurityError,
    resolve_auto_call_audio,
    resolve_eavesdrop_audio,
    resolve_safe_subpath,
    sanitize_filename,
)
from utils import get_audio_duration, maintain_multi_dir_cache


class PathSecurityTests(unittest.TestCase):
    def test_blocks_traversal_and_prefix_bypass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "alice"
            sibling = Path(tmp) / "alice_secret"
            root.mkdir()
            sibling.mkdir()
            (root / "ok.wav").write_bytes(b"wav")
            (sibling / "leak.wav").write_bytes(b"secret")

            self.assertEqual(resolve_safe_subpath(root, "ok.wav"), (root / "ok.wav").resolve())

            for bad in [
                "../alice_secret/leak.wav",
                "..%2falice_secret%2fleak.wav",
                "sub/ok.wav",
                "/etc/passwd",
                "C:\\Windows\\win.ini",
                "ok.wav\x00.txt",
                ".",
                "..",
            ]:
                with self.assertRaises(PathSecurityError, msg=f"应拦截非法路径: {bad}"):
                    resolve_safe_subpath(root, bad, allow_subpaths=False)

            with self.assertRaises(PathSecurityError):
                resolve_safe_subpath(root, "../alice_secret/leak.wav", allow_subpaths=True)

            with self.assertRaises(PathSecurityError):
                sanitize_filename("a/b.wav")

    def test_auto_call_and_eavesdrop_resolvers(self):
        with tempfile.TemporaryDirectory() as tmp:
            call_file = Path(tmp) / "auto_phone_calls" / "林夏" / "call1.wav"
            call_file.parent.mkdir(parents=True)
            call_file.write_bytes(b"audio")
            self.assertEqual(resolve_auto_call_audio(tmp, "林夏", "call1.wav"), call_file.resolve())
            with self.assertRaises(PathSecurityError):
                resolve_auto_call_audio(tmp, "..", "system_settings.json")

            eav_dir = Path(tmp) / "eavesdrop"
            eav_dir.mkdir()
            eav_file = eav_dir / "track.wav"
            eav_file.write_bytes(b"eav")
            self.assertEqual(resolve_eavesdrop_audio([eav_dir], "track.wav"), eav_file.resolve())
            with self.assertRaises(PathSecurityError):
                resolve_eavesdrop_audio([eav_dir], "../secret.wav")


class AuthAndWebsocketHardeningTests(unittest.TestCase):
    def test_auth_middleware_protects_docs_and_private_media(self):
        app = FastAPI()
        app.add_middleware(AuthMiddleware)

        @app.get("/auto_call_audio/a/b.wav")
        def call_audio():
            return {"ok": True}

        @app.get("/favorites/x.wav")
        def fav_audio():
            return {"ok": True}

        @app.get("/static/app.js")
        def static_asset():
            return {"ok": True}

        sec_on = {
            "enabled": True,
            "admin_password": "secret-password",
            "api_token": "tok-123456",
            "protect_docs": True,
            "protect_media": True,
            "mask_secrets": True,
        }
        with patch("middleware.auth_middleware.get_security_settings", return_value=sec_on), \
             patch("config.get_security_settings", return_value=sec_on):
            client = TestClient(app)
            # 静态前端免鉴权
            self.assertEqual(client.get("/static/app.js").status_code, 200)
            # 开启安全模式时，文档与私密音频必须鉴权
            self.assertEqual(client.get("/openapi.json").status_code, 401)
            self.assertEqual(client.get("/auto_call_audio/a/b.wav").status_code, 401)
            self.assertEqual(client.get("/favorites/x.wav").status_code, 401)
            # 携带正确 Token 放行
            self.assertEqual(client.get("/openapi.json", headers={"Authorization": "Bearer tok-123456"}).status_code, 200)
            self.assertEqual(client.get("/auto_call_audio/a/b.wav?token=tok-123456").status_code, 200)
            self.assertEqual(client.get("/favorites/x.wav", headers={"X-Api-Token": "secret-password"}).status_code, 200)

    def test_websocket_requires_token_when_security_enabled(self):
        app = FastAPI()
        app.include_router(phone_call_routes.router, prefix="/api")
        sec_on = {
            "enabled": True,
            "admin_password": "admin-pass",
            "api_token": "ws-token-999",
            "protect_docs": True,
            "protect_media": True,
            "mask_secrets": True,
        }
        with patch("config.get_security_settings", return_value=sec_on):
            client = TestClient(app)
            with self.assertRaises(WebSocketDisconnect) as ctx:
                with client.websocket_connect("/api/ws/phone_call/Alice"):
                    pass
            self.assertEqual(ctx.exception.code, 4401)

            with client.websocket_connect("/api/ws/phone_call/Alice?token=ws-token-999") as ws:
                hello = ws.receive_json()
                self.assertEqual(hello["type"], "connected")
                ws.send_text("ping")
                self.assertEqual(ws.receive_text(), "pong")


class ConfigCacheAndSecretMaskingTests(unittest.TestCase):
    def test_json_cache_invalidates_on_write_and_external_edit(self):
        with tempfile.TemporaryDirectory() as tmp:
            fp = os.path.join(tmp, "sample.json")
            config.save_json(fp, {"v": 1})
            self.assertEqual(config.load_json(fp)["v"], 1)
            # 修改文件内容（不同长度确保签名变化）
            with open(fp, "w", encoding="utf-8") as f:
                f.write('{"v": 2, "extra": "changed"}')
            self.assertEqual(config.load_json(fp)["v"], 2)

    def test_secret_masking_and_lossless_restore(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings_path = os.path.join(tmp, "system_settings.json")
            initial = {
                "security": {"enabled": True, "admin_password": "my-super-password", "api_token": "tok-xyz-789"},
                "elevenlabs_tts": {"api_key": "el_real_secret_key_001", "model": "eleven_v3", "voices": []},
                "minimax_tts": {"api_key": "mm_real_secret_key_002"},
                "fish_audio_tts": {"api_key": "fa_real_secret_key_003"},
                "phone_call": {"llm": {"api_url": "https://api.example.com/v1", "api_key": "llm_real_key_004"}},
                "analysis_engine": {"llm": {"api_url": "", "api_key": ""}},
            }
            config.save_json(settings_path, initial)

            sanitized = config.sanitize_settings_for_client(initial)
            self.assertNotEqual(sanitized["security"]["admin_password"], "my-super-password")
            self.assertNotEqual(sanitized["elevenlabs_tts"]["api_key"], "el_real_secret_key_001")
            self.assertTrue(config.is_masked_secret(sanitized["elevenlabs_tts"]["api_key"]))

            # 前端把脱敏后的 settings 原样提交保存其他字段时，绝不能把真实 Key 覆盖成掩码
            app = FastAPI()
            app.include_router(system_routes.router)
            app.include_router(admin_routes.router, prefix="/api/admin")
            with patch.object(system_routes, "SETTINGS_FILE", settings_path), \
                 patch.object(system_routes, "init_settings", side_effect=lambda: config.load_json(settings_path)), \
                 patch.object(admin_routes, "SETTINGS_FILE", settings_path), \
                 patch.object(admin_routes, "init_settings", side_effect=lambda: config.load_json(settings_path)):
                client = TestClient(app)
                resp = client.post("/update_settings", json={
                    "elevenlabs_tts": {
                        "api_key": sanitized["elevenlabs_tts"]["api_key"],
                        "model": "eleven_v4",
                    }
                })
                self.assertEqual(resp.status_code, 200)
                persisted = config.load_json(settings_path)
                self.assertEqual(persisted["elevenlabs_tts"]["api_key"], "el_real_secret_key_001")
                self.assertEqual(persisted["elevenlabs_tts"]["model"], "eleven_v4")
                # 响应中仍保持脱敏
                self.assertTrue(config.is_masked_secret(resp.json()["settings"]["elevenlabs_tts"]["api_key"]))

                # 管理端测试 LLM 时传掩码能自动解包成真实 Key
                with patch.object(admin_routes.LLMService, "test_connection", new_callable=AsyncMock) as mock_test:
                    mock_test.return_value = {"status": "success"}
                    r = client.post("/api/admin/llm/test", json={
                        "api_url": "https://api.example.com/v1",
                        "api_key": sanitized["phone_call"]["llm"]["api_key"],
                        "model": "gpt-4o-mini",
                    })
                    self.assertEqual(r.status_code, 200)
                    self.assertEqual(mock_test.call_args.args[0]["api_key"], "llm_real_key_004")


class SovitsIsolationAndLockTests(unittest.TestCase):
    def test_cross_character_same_text_does_not_collide_in_cache(self):
        app = FastAPI()
        app.include_router(tts_routes.router)
        client = TestClient(app)

        with tempfile.TemporaryDirectory() as tmp:
            alice_ref = Path(tmp) / "MyCharacters" / "Alice" / "reference_audios" / "Chinese" / "default_hi.wav"
            bob_ref = Path(tmp) / "MyCharacters" / "Bob" / "reference_audios" / "Chinese" / "default_hi.wav"
            alice_ref.parent.mkdir(parents=True)
            bob_ref.parent.mkdir(parents=True)
            alice_ref.write_bytes(b"RIFF")
            bob_ref.write_bytes(b"RIFF")
            cache_dir = Path(tmp) / "Cache"
            cache_dir.mkdir()

            with patch.object(tts_routes, "get_current_dirs", return_value=(str(Path(tmp) / "MyCharacters"), str(cache_dir))), \
                 patch.object(tts_routes, "apply_text_replacements", side_effect=lambda t: t), \
                 patch.object(tts_routes, "init_settings", return_value={"sovits_text_split_method": ""}):
                r_alice = client.get("/tts_proxy", params={
                    "text": "早安",
                    "emotion": "default",
                    "ref_audio_path": str(alice_ref),
                    "check_only": "true",
                })
                r_bob = client.get("/tts_proxy", params={
                    "text": "早安",
                    "emotion": "default",
                    "ref_audio_path": str(bob_ref),
                    "check_only": "true",
                })
                self.assertEqual(r_alice.status_code, 200)
                self.assertEqual(r_bob.status_code, 200)
                self.assertNotEqual(
                    r_alice.json()["filename"],
                    r_bob.json()["filename"],
                    "不同角色说同一句台词必须隔离缓存文件名，绝不能串音",
                )

    def test_atomic_weight_switch_inside_tts_proxy_and_delete_cache_security(self):
        app = FastAPI()
        app.include_router(tts_routes.router)
        client = TestClient(app)

        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp) / "Cache"
            cache_dir.mkdir()
            ref = Path(tmp) / "ref.wav"
            ref.write_bytes(b"RIFF" + b"\x00" * 40)

            mock_http = AsyncMock()
            mock_http.__aenter__.return_value = mock_http
            mock_http.get.return_value = httpx.Response(200, content=b"RIFF_AUDIO_BYTES")

            with patch.object(tts_routes, "get_current_dirs", return_value=(tmp, str(cache_dir))), \
                 patch.object(tts_routes, "apply_text_replacements", side_effect=lambda t: t), \
                 patch.object(tts_routes, "init_settings", return_value={"sovits_text_split_method": ""}), \
                 patch("validation_utils.validate_tts_request", return_value=None), \
                 patch("routers.tts.httpx.AsyncClient", return_value=mock_http), \
                 patch("services.model_weight_service.model_weight_service.ensure_weights", new_callable=AsyncMock, return_value={"success": True, "message": "ok"}) as mock_switch:
                resp = client.get("/tts_proxy", params={
                    "text": "原子切模测试",
                    "ref_audio_path": str(ref),
                    "model_name": "Alice",
                    "gpt_path": "/models/alice.ckpt",
                    "sovits_path": "/models/alice.pth",
                })
                self.assertEqual(resp.status_code, 200)
                mock_switch.assert_awaited_once_with(gpt_path="/models/alice.ckpt", sovits_path="/models/alice.pth")
                fname = resp.headers["X-Audio-Filename"]
                self.assertTrue((cache_dir / fname).is_file())

                # DELETE 方法删除缓存 + 越界文件名拦截
                self.assertEqual(client.delete("/delete_cache", params={"filename": "../escape.wav"}).status_code, 400)
                self.assertEqual(client.delete("/delete_cache", params={"filename": fname}).status_code, 200)
                self.assertFalse((cache_dir / fname).exists())

    def test_waiting_count_does_not_go_negative_on_exception(self):
        service = ModelWeightService()
        service._waiting_count = 0

        async def run():
            with self.assertRaises(RuntimeError):
                async with service.acquire_lock("boom"):
                    raise RuntimeError("boom inside lock")

        asyncio.run(run())
        self.assertEqual(service.waiting_count, 0)

    def test_cancelled_waiter_and_switch_exception_release_state(self):
        service = ModelWeightService()

        async def waiter():
            async with service.use_model("test", "queued"):
                self.fail("cancelled request acquired the lock")

        async def run():
            async with service.acquire_lock("current"):
                task = asyncio.create_task(waiter())
                await asyncio.sleep(0)
                self.assertEqual(service.waiting_count, 1)
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
                self.assertEqual(service.waiting_count, 0)
                self.assertEqual(service._lock_holder, "current")
            with patch.object(service, "switch_to_character", side_effect=RuntimeError("switch")):
                with self.assertRaises(RuntimeError):
                    async with service.use_model("test"):
                        self.fail("switch failed")
            self.assertIsNone(service._lock_holder)
            self.assertFalse(service.is_locked)

        with patch.object(service, "_model_lock", asyncio.Lock()):
            asyncio.run(run())


class MediaUtilsAndCachePruneTests(unittest.TestCase):
    def test_mp3_duration_fallback_parses_mpeg1_layer3_frame(self):
        with tempfile.TemporaryDirectory() as tmp:
            mp3_path = Path(tmp) / "sample.mp3"
            # MPEG1 Layer III, 128kbps (idx=9 -> 0x90), 44100Hz (idx=0) -> 16KB/s -> 64000 bytes ≈ 4.0s
            header = bytes([0xFF, 0xFB, 0x90, 0x00])
            mp3_path.write_bytes(header + b"\x00" * (64000 - 4))
            duration = get_audio_duration(str(mp3_path))
            self.assertIsNotNone(duration)
            self.assertAlmostEqual(duration, 4.0, delta=0.1)

    def test_multi_dir_lru_cache_prune(self):
        with tempfile.TemporaryDirectory() as tmp:
            d1 = Path(tmp) / "tts"
            d2 = Path(tmp) / "fulltext"
            d1.mkdir()
            d2.mkdir()
            # 写入 3 个 0.5MB 文件，配额设为 1.0MB，应删除最旧文件
            for i in range(3):
                p = d1 / f"f{i}.wav"
                p.write_bytes(b"\x00" * (512 * 1024))
                os.utime(p, (time.time() - (100 - i * 10), time.time() - (100 - i * 10)))
            (d2 / "small.wav").write_bytes(b"\x00" * 1024)

            report = maintain_multi_dir_cache({str(d1): 1.0, str(d2): 1.0})
            self.assertGreaterEqual(report[str(d1)]["deleted"], 2)
            self.assertFalse((d1 / "f0.wav").exists())
            self.assertTrue((d1 / "f2.wav").exists())
            self.assertEqual(report[str(d2)]["deleted"], 0)


class FinalAssemblyIntegrationTests(unittest.TestCase):
    def test_manager_mounts_diagnostics_and_blocks_media_traversal(self):
        import manager

        paths = {route.path for route in manager.app.routes}
        for expected in (
            "/api/v1/diagnostics/doctor",
            "/api/v1/diagnostics/cache/prune",
            "/api/v1/tts/edge/voices",
        ):
            self.assertIn(expected, paths)

        client = TestClient(manager.app)
        self.assertIn(client.get("/auto_call_audio/..%2F..%2F/system_settings.json").status_code, (400, 403, 404))
        self.assertIn(client.get("/api/audio/eavesdrop/..%2Fsecret.wav").status_code, (400, 403, 404))

    def test_database_uses_absolute_data_dir_and_wal_mode(self):
        import database

        self.assertEqual(Path(database.DB_FILE).resolve().parent, Path(config.DATA_DIR).resolve())
        db = database.DatabaseManager()
        conn = db._get_connection()
        try:
            mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            timeout = conn.execute("PRAGMA busy_timeout").fetchone()[0]
            self.assertEqual(str(mode).lower(), "wal")
            self.assertGreaterEqual(int(timeout), 5000)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
