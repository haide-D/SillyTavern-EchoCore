"""Open API v1 与全文录音批量状态单元测试。"""

import hashlib
import io
import json
import struct
import sys
import tempfile
import unittest
import wave
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import fulltext_audio, open_api


def make_wav_bytes(
    *,
    framerate: int = 24000,
    channels: int = 1,
    sampwidth: int = 2,
    nframes: int = 240,
) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(sampwidth)
        wav.setframerate(framerate)
        if sampwidth == 1:
            data = bytes(128 + (i % 40) for i in range(nframes * channels))
        elif sampwidth == 2:
            vals = [((i * 137) % 10000) - 5000 for i in range(nframes * channels)]
            data = struct.pack(f"<{len(vals)}h", *vals)
        else:
            raise ValueError("test helper supports 1 or 2 byte width")
        wav.writeframes(data)
    return buf.getvalue()


class OpenApiV1Tests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base_dir = Path(self.temp.name) / "MyCharacters"
        self.cache_dir = Path(self.temp.name) / "Cache"
        self.data_dir = Path(self.temp.name) / "data"
        self.base_dir.mkdir(parents=True)
        self.cache_dir.mkdir(parents=True)
        self.data_dir.mkdir(parents=True)

        app = FastAPI()
        app.include_router(open_api.router)
        app.include_router(fulltext_audio.router, prefix="/api")
        self.client = TestClient(app)

    def test_health_endpoint(self):
        resp = self.client.get("/api/v1/health")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["product"], "EchoCore")
        self.assertEqual(data["version"], "4.0.1")
        self.assertEqual(data["api_version"], "v1")
        for cap in ("tts", "director", "batch_fulltext", "open_sdk"):
            self.assertIn(cap, data["capabilities"])

    def test_voices_aggregates_providers_and_never_leaks_secrets(self):
        # 创建一个本地 GPT-SoVITS 模型结构
        model_ref = self.base_dir / "LinXiaModel" / "reference_audios" / "Chinese" / "emotions"
        model_ref.mkdir(parents=True)
        (model_ref / "happy_hello.wav").write_bytes(make_wav_bytes())

        secret_settings = {
            "base_dir": str(self.base_dir),
            "cache_dir": str(self.cache_dir),
            "active_provider": "elevenlabs",
            "elevenlabs_tts": {
                "api_key": "SUPER_SECRET_ELEVEN_KEY_999",
                "voices": [{"id": "el_v1", "name": "LinXia Voice", "source": "remote", "api_key": "SHOULD_DROP"}],
            },
            "minimax_tts": {
                "enabled": True,
                "api_key": "SUPER_SECRET_MINIMAX_KEY_888",
                "group_id": "SECRET_GROUP_ID_777",
                "custom_voices": [{"id": "mm_custom", "name": "定制少女"}],
            },
            "fish_audio_tts": {
                "enabled": False,
                "api_key": "SUPER_SECRET_FISH_KEY_666",
                "custom_voices": [{"id": "fish_c1", "name": "清冷女声"}],
            },
            "doubao_tts": {
                "api_key": "SUPER_SECRET_DOUBAO_KEY_555",
                "voices": [{"id": "db_1", "name": "豆包女声"}],
            },
            "security": {
                "enabled": True,
                "admin_password": "SUPER_SECRET_ADMIN_PASS",
                "api_token": "SUPER_SECRET_API_TOKEN",
            },
        }
        mappings = {"林夏": "elevenlabs:el_v1", "旁白": "LinXiaModel"}

        with patch.object(open_api, "init_settings", return_value=secret_settings), \
             patch.object(open_api, "get_character_mappings", return_value=mappings), \
             patch.object(open_api.elevenlabs_service, "voices", return_value=secret_settings["elevenlabs_tts"]["voices"]), \
             patch.object(open_api.minimax_service, "get_preset_voices", return_value=[{"id": "female-shaonv", "name": "少女音", "api_key": "LEAK"}]), \
             patch.object(open_api.fish_audio_service, "get_preset_voices", return_value=[{"id": "fish_c1", "name": "清冷女声"}]):
            resp = self.client.get("/api/v1/voices")

        self.assertEqual(resp.status_code, 200)
        payload = resp.json()
        raw_text = json.dumps(payload, ensure_ascii=False)

        # 严禁泄露任何密钥或凭据字段
        for secret in (
            "SUPER_SECRET_ELEVEN_KEY_999",
            "SUPER_SECRET_MINIMAX_KEY_888",
            "SECRET_GROUP_ID_777",
            "SUPER_SECRET_FISH_KEY_666",
            "SUPER_SECRET_DOUBAO_KEY_555",
            "SUPER_SECRET_ADMIN_PASS",
            "SUPER_SECRET_API_TOKEN",
            "SHOULD_DROP",
            "LEAK",
            "api_key",
        ):
            self.assertNotIn(secret, raw_text)

        self.assertEqual(payload["active_provider"], "elevenlabs")
        self.assertEqual(payload["mappings"], mappings)
        self.assertEqual(payload["providers"]["gpt_sovits"][0]["id"], "LinXiaModel")
        self.assertEqual(payload["providers"]["elevenlabs"][0]["id"], "el_v1")
        self.assertEqual(payload["providers"]["minimax"][0]["id"], "female-shaonv")
        self.assertEqual(payload["providers"]["fish_audio"][0]["id"], "fish_c1")
        self.assertEqual(payload["providers"]["doubao"][0]["id"], "db_1")

    def test_speak_routes_across_providers_and_serves_audio(self):
        wav_data = make_wav_bytes()
        el_file = self.cache_dir / "eleven_mock123.wav"
        el_file.write_bytes(wav_data)
        mm_dir = self.cache_dir / "minimax"
        mm_dir.mkdir(parents=True)
        mm_file = mm_dir / "mm_mock456.wav"
        mm_file.write_bytes(wav_data)
        fish_dir = self.cache_dir / "fish_audio"
        fish_dir.mkdir(parents=True)
        fish_file = fish_dir / "fish_mock789.wav"
        fish_file.write_bytes(wav_data)

        mappings = {
            "林夏": "elevenlabs:voice_el",
            "周远": "minimax:male-qn-badao",
            "小鱼": "fish:fish_ref_1",
            "旁白": "NarratorModel",
        }

        mock_el = AsyncMock(return_value={"file_path": str(el_file), "filename": el_file.name, "cached": True})
        mock_mm = AsyncMock(return_value={"file_path": str(mm_file), "filename": mm_file.name, "cached": False})
        mock_fish = AsyncMock(return_value={"file_path": str(fish_file), "filename": fish_file.name, "cached": True})

        @asynccontextmanager
        async def fake_use_model(*args, **kwargs):
            yield True

        with patch.object(open_api, "get_character_mappings", return_value=mappings), \
             patch.object(open_api, "apply_text_replacements", side_effect=lambda t: t), \
             patch.object(open_api, "get_current_dirs", return_value=(str(self.base_dir), str(self.cache_dir))), \
             patch.object(open_api, "init_settings", return_value={"sovits_text_split_method": ""}), \
             patch.object(open_api.elevenlabs_service, "generate_audio", mock_el), \
             patch.object(open_api.minimax_service, "generate_audio", mock_mm), \
             patch.object(open_api.fish_audio_service, "generate_audio", mock_fish):
            # 1. ElevenLabs 自动路由
            r_el = self.client.post("/api/v1/tts/speak", json={"text": "别出声……", "speaker": "林夏", "emotion": "whisper"})
            self.assertEqual(r_el.status_code, 200)
            self.assertEqual(r_el.json(), {
                "status": "ok",
                "provider": "elevenlabs",
                "speaker": "林夏",
                "emotion": "whisper",
                "audio_url": "/api/v1/audio/elevenlabs/eleven_mock123.wav",
                "cache_hit": True,
            })
            # 验证返回的 audio_url 可实际 GET 拉取音频
            dl = self.client.get(r_el.json()["audio_url"])
            self.assertEqual(dl.status_code, 200)
            self.assertEqual(dl.content, wav_data)

            # 2. MiniMax 自动路由
            r_mm = self.client.post("/api/v1/tts/speak", json={"text": "收到。", "speaker": "周远", "speed": 1.1})
            self.assertEqual(r_mm.status_code, 200)
            self.assertEqual(r_mm.json()["provider"], "minimax")
            self.assertFalse(r_mm.json()["cache_hit"])
            self.assertEqual(mock_mm.call_args.kwargs["voice_id"], "male-qn-badao")

            # 3. Fish Audio 显式 provider + voice_id
            r_fish = self.client.post("/api/v1/tts/speak", json={"text": "测试", "provider": "fish_audio", "voice_id": "custom_f"})
            self.assertEqual(r_fish.status_code, 200)
            self.assertEqual(r_fish.json()["provider"], "fish_audio")
            self.assertEqual(mock_fish.call_args.kwargs["voice_id"], "custom_f")

            # 4. GPT-SoVITS 生成 + 二次命中本地缓存
            mock_sovits = AsyncMock(return_value=wav_data)
            with patch.object(open_api.EmotionService, "select_ref_audio", return_value={"path": "ref.wav", "text": "参考"}), \
                 patch.object(open_api.model_weight_service, "use_model", side_effect=fake_use_model), \
                 patch.object(open_api.TTSService, "generate_audio", mock_sovits):
                r_sv1 = self.client.post("/api/v1/tts/speak", json={"text": "旁白测试", "speaker": "旁白"})
                self.assertEqual(r_sv1.status_code, 200)
                self.assertEqual(r_sv1.json()["provider"], "gpt_sovits")
                self.assertFalse(r_sv1.json()["cache_hit"])
                self.assertEqual(mock_sovits.await_count, 1)

                r_sv2 = self.client.post("/api/v1/tts/speak", json={"text": "旁白测试", "speaker": "旁白"})
                self.assertEqual(r_sv2.status_code, 200)
                self.assertTrue(r_sv2.json()["cache_hit"])
                self.assertEqual(mock_sovits.await_count, 1)

            # 5. 错误分支校验
            self.assertEqual(self.client.post("/api/v1/tts/speak", json={"text": "缺说话人"}).status_code, 400)
            self.assertEqual(self.client.post("/api/v1/tts/speak", json={"text": "测试", "provider": "doubao", "voice_id": "v1"}).status_code, 501)
            self.assertEqual(self.client.post("/api/v1/tts/speak", json={"text": "测试", "provider": "unknown_x"}).status_code, 400)

    def test_explicit_local_voice_wins_and_failed_switch_never_renders(self):
        payload = {"text": "换声", "speaker": "同名", "voice_id": "sovits:新音色"}
        with patch.object(open_api, "get_character_mappings", return_value={"同名": "fish:旧音色"}), \
             patch.object(open_api, "get_current_dirs", return_value=(self.base_dir, self.cache_dir)), \
             patch.object(open_api, "init_settings", return_value={}), \
             patch.object(open_api.EmotionService, "select_ref_audio", return_value={"path":"ref.wav","text":"参考"}) as ref, \
             patch.object(open_api.model_weight_service, "switch_to_character", AsyncMock(return_value=False)) as switch, \
             patch.object(open_api.TTSService, "generate_audio", AsyncMock(return_value=make_wav_bytes())) as render:
            result = self.client.post("/api/v1/tts/speak", json=payload)
            self.assertEqual(result.status_code, 503, result.text)
            ref.assert_called_once_with("新音色", "default", prompt_lang=None, direct=True)
            switch.assert_awaited_once_with("新音色", direct=True)
            render.assert_not_awaited()
            self.assertEqual(list(self.cache_dir.iterdir()), [])
            switch.return_value = True
            result = self.client.post("/api/v1/tts/speak", json=payload)
            self.assertEqual(result.status_code, 200, result.text)
            self.assertEqual(result.json()["speaker"], "同名")
            self.assertFalse(result.json()["cache_hit"])
            render.assert_awaited_once()

    def test_fulltext_batch_status_validation_and_results(self):
        k1 = hashlib.sha256(b"exists").hexdigest()
        k2 = hashlib.sha256(b"missing").hexdigest()
        ft_dir = self.data_dir / "fulltext_audio"
        ft_dir.mkdir(parents=True)
        (ft_dir / f"{k1}.wav").write_bytes(make_wav_bytes())

        with patch.object(fulltext_audio, "DATA_DIR", str(self.data_dir)):
            resp = self.client.post("/api/fulltext-audio/batch-status", json={"keys": [k1, k2]})
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.json(), {"exists": {k1: True, k2: False}})

            # 非法 key 返回 400
            bad_key = self.client.post("/api/fulltext-audio/batch-status", json={"keys": ["not-a-valid-hex"]})
            self.assertEqual(bad_key.status_code, 400)

            # 超过 200 条返回 400
            too_many = self.client.post("/api/fulltext-audio/batch-status", json={"keys": [k1] * 201})
            self.assertEqual(too_many.status_code, 400)

    def test_recording_revision_and_removed_compose(self):
        base = "a" * 64
        script_id = "b" * 64
        revision = "2026-12-21T12:00:00.123456+00:00"
        updated = hashlib.sha256(f"{base}:{revision}".encode()).hexdigest()
        root = self.data_dir / "fulltext_audio"
        root.mkdir(exist_ok=True, parents=True)
        (root / f"{base}.wav").write_bytes(make_wav_bytes())
        with patch.object(fulltext_audio, "DATA_DIR", str(self.data_dir)), patch.object(
                fulltext_audio.DatabaseManager, "get_audio_script_versions", return_value={script_id: revision}):
            body = {"keys": [base], "scripts": {base: script_id}}
            first = self.client.post("/api/fulltext-audio/batch-status", json=body).json()
            self.assertFalse(first["exists"][base])
            self.assertEqual(first["resolved"][base], updated)
            (root / f"{updated}.wav").write_bytes(make_wav_bytes())
            self.assertTrue(self.client.post("/api/fulltext-audio/batch-status", json=body).json()["exists"][base])
        self.assertEqual(self.client.post(f"/api/fulltext-audio/{base}/compose").status_code, 404)

    def test_manager_app_registers_v1_and_fulltext_routes(self):
        import manager

        paths = {route.path for route in manager.app.routes}
        expected = {
            "/api/v1/health",
            "/api/v1/voices",
            "/api/v1/tts/speak",
            "/api/v1/director/segment",
            "/api/v1/director/plan",
            "/api/v1/director/scripts/{message_hash}",
            "/api/fulltext-audio/batch-status",
        }
        self.assertTrue(expected.issubset(paths), f"缺少路由: {expected - paths}")


if __name__ == "__main__":
    unittest.main()
