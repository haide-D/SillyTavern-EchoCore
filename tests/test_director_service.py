"""AI 自动导演服务、SQLite 剧本持久化与 /api/v1/director/* 路由单元测试。"""

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi import FastAPI
from fastapi.testclient import TestClient

import database as database_module
from database import DatabaseManager
from routers import director as director_router
from services import director_service


class DirectorSegmentationAndMergeTests(unittest.TestCase):
    def test_edited_script_retains_stage_mix(self):
        segment = {"id": "1", "speaker": "A", "text": "Hello", "pan": -0.6, "volume": 2,
                   "cues": [{"ambience": "rain", "fade_ms": 400}, {"sfx": "door", "offset_ms": 120}],
                   "after": [{"ambience": "stop"}]}
        saved = director_service.normalize_user_script("key", {"segments": [segment]})["segments"][0]
        self.assertEqual(saved["volume"], 1)
        for key in ("pan", "cues", "after"):
            self.assertEqual(saved[key], segment[key])

    def test_nested_hidden_regions_and_unclosed_tail(self):
        raw = ('<think><tts-body>隐藏</tts-body></think>正文'
               '<status><status>状态</status>仍然隐藏</status>'
               '<div hidden>隐藏</div><span class="foo_status">状态</span>'
               '&lt;think&gt;隐藏&lt;/think&gt;<input>结尾<custom>不完整')
        result = director_service.segment_text(raw, exclude_tags="custom")
        self.assertEqual(result["clean_text"], "正文结尾")

    def test_clean_exclude_tags_code_fences_and_bilingual_quotes_fidelity(self):
        raw = (
            "<think>这是内部思维链，绝不能出现在正文中</think>\n"
            "<status>HP: 100 | Mood: Calm</status>\n"
            "```python\nprint('should be stripped')\n```\n"
            "<tts-body>\n"
            "**夜雨**敲打着窗棂，林夏低声说：“别出声，门外有人。”\n"
            "周远皱眉：「真的吗？」随后他转向『走廊尽头』。\n"
            'Alice whispered, "Stay quiet." Bob said, "Got it."\n'
            "</tts-body>\n"
            "<options>1. 开门 2. 躲藏</options>\n"
            "<system>系统隐藏提示</system>"
        )

        result = director_service.segment_text(raw)
        segments = result["segments"]
        joined = result["clean_text"]

        # 非正文内容必须完全清除
        for forbidden in ("内部思维链", "HP: 100", "should be stripped", "开门", "系统隐藏提示", "<tts-body>"):
            self.assertNotIn(forbidden, joined)

        # 原文内容必须 100% 保留，且中英文各类引号正确分为 dialogue/narration
        self.assertTrue(len(segments) >= 6)
        self.assertEqual([s["id"] for s in segments], [f"s{i + 1}" for i in range(len(segments))])
        self.assertEqual([s["index"] for s in segments], list(range(len(segments))))

        dialogue_texts = [s["text"] for s in segments if s["type"] == "dialogue"]
        self.assertIn("别出声，门外有人。", dialogue_texts)
        self.assertIn("真的吗？", dialogue_texts)
        self.assertIn("走廊尽头", dialogue_texts)
        self.assertIn("Stay quiet.", dialogue_texts)
        self.assertIn("Got it.", dialogue_texts)

        narration_texts = " ".join(s["text"] for s in segments if s["type"] == "narration")
        self.assertIn("夜雨敲打着窗棂，林夏低声说：", narration_texts)

    def test_long_narration_splits_safely_without_losing_characters(self):
        sentences = [f"第{i}句长旁白用来验证超过二百四十字符时的确定性断句保真效果。" for i in range(1, 18)]
        raw = "".join(sentences)
        self.assertGreater(len(raw), 350)

        result = director_service.segment_text(raw, max_narration_chars=240)
        segs = result["segments"]
        self.assertGreaterEqual(len(segs), 2)
        for seg in segs:
            self.assertEqual(seg["type"], "narration")
            self.assertLessEqual(len(seg["text"]), 240)
        self.assertEqual("".join(seg["text"] for seg in segs), raw)

    def test_explicit_protocol_parsing_echo_say_brackets_and_stage(self):
        raw = (
            '<echo-stage bgm="rain_night" ambience="light_rain" mood="tense" sfx="knock" />\n'
            '<echo-voice speaker="林夏" gender="female" style="清冷" />\n'
            '<echo-say speaker="林夏" emotion="whisper" tone_hint="轻缓压低">别出声……</echo-say>\n'
            '[sfx: footsteps]\n'
            '[周远, angry] “是谁在外面？”\n'
            '[bgm: storm_climax]'
        )
        seg_info = director_service.segment_text(raw)
        self.assertEqual(seg_info["scene"]["bgm"], "storm_climax")
        self.assertEqual(seg_info["scene"]["ambience"], "light_rain")
        self.assertEqual(seg_info["scene"]["mood"], "tense")
        self.assertEqual(len(seg_info["segments"]), 2)
        self.assertNotIn("echo-voice", seg_info["clean_text"])
        self.assertNotIn("rain_night", seg_info["clean_text"])

        script = director_service.merge_assignments(
            raw,
            seg_info["segments"],
            None,
            meta=seg_info["meta"],
            scene_hints=seg_info["scene"],
        )
        self.assertEqual(script["source"], "protocol")
        s1, s2 = script["segments"]
        self.assertEqual(s1["speaker"], "林夏")
        self.assertEqual(s1["emotion"], "whisper")
        self.assertEqual(s1["tone_hint"], "轻缓压低")
        self.assertEqual(s1["sfx"], "knock")
        self.assertEqual(s1["text"], "别出声……")
        self.assertEqual(s2["speaker"], "周远")
        self.assertEqual(s2["emotion"], "angry")
        self.assertEqual(s2["sfx"], "footsteps")
        self.assertEqual(s2["text"], "是谁在外面？")

    def test_merge_locks_original_text_handles_fenced_json_and_fallbacks(self):
        raw = '林夏轻声说：“小心台阶。”\n“没事。”周远道。'
        seg_info = director_service.segment_text(raw)
        segments = seg_info["segments"]

        llm_reply = """好的，这是导演结果：
```json
{
  "scene": {"bgm": "quiet_hall", "ambience": "wind", "mood": "calm"},
  "assignments": [
    {"id": "s1", "speaker": "旁白", "emotion": "default", "text": "被恶意篡改的文本", "pause_ms": 180, "confidence": 0.95},
    {"id": "s2", "speaker": "林夏", "emotion": "invalid_emo", "text": "改写台词", "tone_hint": "轻柔", "pause_ms": 260, "confidence": 0.92},
    {"id": "s3", "speaker": "未知角色", "emotion": "angry", "confidence": 0.2},
    {"id": "s999", "speaker": "幻觉角色", "emotion": "happy", "confidence": 0.99}
  ]
}
```
"""
        script = director_service.merge_assignments(
            raw,
            segments,
            llm_reply,
            known_speakers=["林夏", "周远"],
            speaker_emotions={"林夏": ["default", "whisper", "sad"], "周远": ["default", "calm"]},
            narrator="旁白",
            meta=seg_info["meta"],
            scene_hints=seg_info["scene"],
        )

        self.assertEqual(script["source"], "ai_director")
        self.assertEqual(script["scene"]["bgm"], "quiet_hall")
        # 句段数量与原文严格锁定，不允许幻觉 s999 或改写原文
        self.assertEqual(len(script["segments"]), len(segments))
        for merged, orig in zip(script["segments"], segments):
            self.assertEqual(merged["text"], orig["text"])

        # s2 情绪不在允许列表内，应安全兜底回 default
        s2 = next(s for s in script["segments"] if s["id"] == "s2")
        self.assertEqual(s2["speaker"], "林夏")
        self.assertEqual(s2["emotion"], "default")
        self.assertEqual(s2["tone_hint"], "轻柔")

        # s3 置信度 < 0.4，应回退到上下文规则推断出的周远
        s3 = next(s for s in script["segments"] if s["id"] == "s3")
        self.assertEqual(s3["speaker"], "周远")

    def test_llm_config_fallback_order(self):
        req_cfg = {"api_url": "http://req.local/v1", "model": "req-model"}
        self.assertEqual(director_service.resolve_llm_config(req_cfg)["model"], "req-model")

        settings_1 = {
            "director": {"llm": {"api_url": "http://dir.local/v1", "model": "dir-model"}},
            "analysis_engine": {"llm": {"api_url": "http://ana.local/v1", "model": "ana-model"}},
            "phone_call": {"llm": {"api_url": "http://phone.local/v1", "model": "phone-model"}},
        }
        with patch.object(director_service, "init_settings", return_value=settings_1):
            self.assertEqual(director_service.resolve_llm_config(None)["model"], "dir-model")

        settings_2 = {
            "director": {"llm": {"api_url": ""}},
            "analysis_engine": {"llm": {"api_url": "http://ana.local/v1", "model": "ana-model"}},
            "phone_call": {"llm": {"api_url": "http://phone.local/v1", "model": "phone-model"}},
        }
        with patch.object(director_service, "init_settings", return_value=settings_2):
            self.assertEqual(director_service.resolve_llm_config(None)["model"], "ana-model")

        settings_3 = {
            "analysis_engine": {"llm": {"api_url": ""}},
            "phone_call": {"llm": {"api_url": "http://phone.local/v1", "model": "phone-model"}},
        }
        with patch.object(director_service, "init_settings", return_value=settings_3):
            self.assertEqual(director_service.resolve_llm_config(None)["model"], "phone-model")

        with patch.object(director_service, "init_settings", return_value={}):
            self.assertIsNone(director_service.resolve_llm_config(None))


class DirectorPersistenceAndRouterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db_path = str(Path(self.temp.name) / "test_director.db")

        self.db_patch = patch.object(database_module, "DB_FILE", self.db_path)
        self.db_patch.start()
        self.addCleanup(self.db_patch.stop)

        # 使用独立 DatabaseManager 实例并初始化隔离测试表
        self.test_db = object.__new__(DatabaseManager)
        self.test_db._init_db()

        self.router_db_patch = patch.object(director_router, "db", self.test_db)
        self.router_db_patch.start()
        self.addCleanup(self.router_db_patch.stop)

        app = FastAPI()
        app.include_router(director_router.router)
        self.client = TestClient(app)

    def test_sqlite_crud_and_single_segment_correction(self):
        msg_hash = "abc123def456"
        sample = {
            "version": "1.0",
            "script_id": msg_hash,
            "source": "ai_director",
            "chat_id": "chat_1",
            "message_id": 7,
            "narrator": "旁白",
            "scene": {"bgm": "rain", "ambience": None, "mood": "tense"},
            "segments": [
                {"id": "s1", "index": 0, "type": "dialogue", "speaker": "林夏", "source_speaker": "林夏", "text": "别动。"}
            ],
        }
        self.assertIsNone(self.test_db.get_audio_script(msg_hash))
        self.test_db.save_audio_script(msg_hash, sample, chat_id="chat_1", message_id=7, source="ai_director")

        loaded = self.test_db.get_audio_script(msg_hash)
        self.assertIsNotNone(loaded)
        self.assertEqual(loaded["script_id"], msg_hash)
        self.assertEqual(loaded["segments"][0]["speaker"], "林夏")

        # 覆盖更新（纠错）
        sample["segments"][0]["speaker"] = "周远"
        self.test_db.save_audio_script(msg_hash, sample, chat_id="chat_1", message_id=7, source="user_edited")
        updated = self.test_db.get_audio_script(msg_hash)
        self.assertEqual(updated["source"], "user_edited")
        self.assertEqual(updated["segments"][0]["speaker"], "周远")

        self.assertTrue(self.test_db.delete_audio_script(msg_hash))
        self.assertFalse(self.test_db.delete_audio_script(msg_hash))
        self.assertIsNone(self.test_db.get_audio_script(msg_hash))

    def test_director_routes_segment_plan_cache_fallback_put_delete(self):
        raw = '门外传来敲门声。林夏低声说：“别开灯。”'

        # 1. /segment
        seg_resp = self.client.post(
            "/api/v1/director/segment",
            json={"raw_text": raw, "known_speakers": ["林夏"], "narrator": "旁白"},
        )
        self.assertEqual(seg_resp.status_code, 200)
        seg_data = seg_resp.json()
        self.assertEqual(len(seg_data["segments"]), 2)
        self.assertIn("system_prompt", seg_data["prompt_payload"])
        self.assertIn("user_prompt", seg_data["prompt_payload"])
        msg_hash = seg_data["message_hash"]

        # 2. /plan 首次调用 LLM 成功 + 写入 SQLite
        llm_json = json.dumps({
            "scene": {"bgm": "midnight", "ambience": "rain", "mood": "tense"},
            "assignments": [
                {"id": "s1", "speaker": "旁白", "emotion": "tense", "pause_ms": 200, "confidence": 0.95},
                {"id": "s2", "speaker": "林夏", "emotion": "whisper", "sfx": "knock", "pause_ms": 250, "confidence": 0.96},
            ],
        }, ensure_ascii=False)
        mock_llm_call = AsyncMock(return_value=llm_json)
        llm_cfg = {"api_url": "http://mock-llm.local/v1", "api_key": "k", "model": "fast"}

        with patch.object(director_service.LLMService, "call", mock_llm_call):
            plan_1 = self.client.post(
                "/api/v1/director/plan",
                json={
                    "raw_text": raw,
                    "chat_id": "c1",
                    "message_id": 12,
                    "known_speakers": ["林夏"],
                    "speaker_emotions": {"林夏": ["default", "whisper"]},
                    "llm_config": llm_cfg,
                },
            )
            self.assertEqual(plan_1.status_code, 200)
            body_1 = plan_1.json()
            self.assertFalse(body_1["cached"])
            self.assertFalse(body_1["fallback"])
            self.assertNotEqual(body_1["script_id"], msg_hash)
            msg_hash = body_1["script_id"]
            self.assertEqual(body_1["segments"][1]["speaker"], "林夏")
            self.assertEqual(body_1["segments"][1]["emotion"], "whisper")
            self.assertEqual(mock_llm_call.await_count, 1)

            # 3. 再次调用 /plan -> 命中 SQLite 缓存，不再调用 LLM
            plan_2 = self.client.post(
                "/api/v1/director/plan",
                json={"raw_text": raw, "chat_id": "c1", "message_id": 12, "known_speakers": ["林夏"], "llm_config": llm_cfg},
            )
            self.assertEqual(plan_2.status_code, 200)
            self.assertTrue(plan_2.json()["cached"])
            self.assertEqual(mock_llm_call.await_count, 1)

            # 4. force_reanalyze=True + 坏 JSON -> 平滑降级为规则剧本，不崩溃
            mock_llm_call.return_value = "NOT VALID JSON AT ALL"
            plan_3 = self.client.post(
                "/api/v1/director/plan",
                json={
                    "raw_text": raw,
                    "known_speakers": ["林夏"],
                    "force_reanalyze": True,
                    "llm_config": llm_cfg,
                },
            )
            self.assertEqual(plan_3.status_code, 200)
            body_3 = plan_3.json()
            self.assertFalse(body_3["cached"])
            self.assertTrue(body_3["fallback"])
            self.assertTrue(body_3["warning"])
            # 规则推断依然精准识别出林夏与低声 whisper
            self.assertEqual(body_3["segments"][1]["speaker"], "林夏")
            self.assertEqual(body_3["segments"][1]["emotion"], "whisper")
            self.assertEqual(body_3["segments"][1]["text"], "别开灯。")

        # 5. GET /scripts/{hash}
        get_resp = self.client.get(f"/api/v1/director/scripts/{msg_hash}")
        self.assertEqual(get_resp.status_code, 200)
        self.assertEqual(get_resp.json()["script_id"], msg_hash)

        # 6. PUT /scripts/{hash} 参数校验 + 单句纠错落盘
        bad_put = self.client.put(
            f"/api/v1/director/scripts/{msg_hash}",
            json={"segments": [{"id": "s1", "text": "缺少 speaker"}]},
        )
        self.assertEqual(bad_put.status_code, 400)

        good_put = self.client.put(
            f"/api/v1/director/scripts/{msg_hash}",
            json={
                "source": "user_edited",
                "chat_id": "c1",
                "message_id": 12,
                "narrator": "旁白",
                "scene": {"bgm": "rain_night", "ambience": None, "mood": "tense"},
                "segments": [
                    {"id": "s1", "speaker": "旁白", "text": "门外传来敲门声。", "emotion": "tense"},
                    {"id": "s2", "speaker": "周远", "text": "别开灯。", "emotion": "whisper", "audio_url":"blob:preview"},
                ],
            },
        )
        self.assertEqual(good_put.status_code, 200)
        self.assertIsNone(good_put.json()["segments"][1]["audio_url"])
        versions = self.test_db.get_audio_script_versions([msg_hash])
        self.assertEqual(versions[msg_hash], good_put.json()["updated_at"])
        self.assertNotEqual(versions[msg_hash], body_1["updated_at"])
        self.assertEqual(good_put.json()["segments"][1]["speaker"], "周远")
        self.assertEqual(
            self.client.get(f"/api/v1/director/scripts/{msg_hash}").json()["segments"][1]["speaker"],
            "周远",
        )

        # 7. DELETE /scripts/{hash}
        del_resp = self.client.delete(f"/api/v1/director/scripts/{msg_hash}")
        self.assertEqual(del_resp.status_code, 200)
        self.assertTrue(del_resp.json()["deleted"])
        self.assertEqual(self.client.get(f"/api/v1/director/scripts/{msg_hash}").status_code, 404)

    def test_script_scope_and_fallback_retry(self):
        def plan(chat="a", swipe=0, **kw):
            return asyncio.run(director_service.plan_script(
                "Hi again!", chat_id=chat, message_id=1, swipe_id=swipe,
                db=self.test_db, **kw))
        with patch.object(director_service, "init_settings", return_value={}):
            first = plan()
            self.assertTrue(plan()["fallback"])
            edited = {**first, "source": "user_edited", "fallback": False}
            self.test_db.save_audio_script(first["script_id"], edited, "a", 1, "user_edited")
            self.assertTrue(plan()["cached"])
            for other in (plan("b"), plan(swipe=1)):
                self.assertNotEqual(other["script_id"], first["script_id"])
                self.assertNotEqual(other["source"], "user_edited")
            self.assertTrue(plan(force_reanalyze=True)["fallback"])
            self.assertEqual(plan()["source"], "user_edited")

    def test_tavern_assignments_are_verified_without_second_llm_call(self):
        with patch.object(director_service.LLMService, "call", AsyncMock()) as llm:
            resp = self.client.post("/api/v1/director/plan", json={
                "raw_text": "“原文”", "chat_id": "a", "message_id": 1,
                "known_speakers": ["甲"], "llm_output": json.dumps({"assignments": [
                    {"id":"s1","speaker":"甲","text":"改写","confidence":1}]})})
            llm.assert_not_awaited()
            self.assertEqual(resp.json()["segments"][0]["text"], "原文")
            self.assertEqual(resp.json()["segments"][0]["speaker"], "甲")
            self.assertFalse(resp.json()["fallback"])

    def test_invalid_assignment_does_not_replace_manual_script(self):
        with patch.object(director_service.LLMService, "call", AsyncMock()) as llm:
            raw = "“晚安，明天见。”"
            request = {"raw_text": raw, "chat_id": "one", "message_id": 8, "swipe_id": 1}
            path = "/api/v1/director/plan"
            good = self.client.post(path, json={**request, "llm_output": json.dumps({
                "assignments": [{"id": "s1", "speaker": "Alice"}]})}).json()
            key = good["script_id"]
            put = self.client.put("/api/v1/director/scripts/" + key, json={**good, "source": "user_edited"})
            self.assertEqual(put.status_code, 200)
            bad = self.client.post(path, json={**request, "force_reanalyze": True,
                "llm_output": json.dumps({"assignments": [{"id":"missing","speaker":"Bob"}]})}).json()
            self.assertTrue(bad["fallback"])
            again = self.client.post(path, json=request).json()
            self.assertTrue(again["cached"])
            self.assertEqual(again["source"], "user_edited")
            self.assertEqual(again["updated_at"], put.json()["updated_at"])
            # 酒馆模型返回了有效结果，但在等待期间用户已经手动修订。
            late = self.client.post(path, json={**request, "llm_output": json.dumps({
                "assignments": [{"id": "s1", "speaker": "Bob"}]})}).json()
            self.assertTrue(late["cached"])
            self.assertEqual(late["source"], "user_edited")
            self.assertEqual(late["updated_at"], put.json()["updated_at"])
            self.assertEqual(self.test_db.get_audio_script(key)["source"], "user_edited")
            llm.assert_not_awaited()

    def test_plan_without_llm_config_falls_back_gracefully(self):
        raw = '林夏问道：“你准备好了吗？”'
        with patch.object(director_service, "init_settings", return_value={}):
            result = asyncio.run(
                director_service.plan_script(
                    raw,
                    known_speakers=["林夏"],
                    db=self.test_db,
                )
            )
        self.assertTrue(result["fallback"])
        self.assertIn("未配置", result["warning"])
        self.assertEqual(result["segments"][1]["speaker"], "林夏")
        self.assertEqual(result["segments"][1]["text"], "你准备好了吗？")


if __name__ == "__main__":
    unittest.main()
