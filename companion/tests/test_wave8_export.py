"""Wave 8：对话导出（签名链接清洗、思考过程/模型铭牌、HTML 导出与 CSP）与朗读缓存键回归测试。"""

from __future__ import annotations

import base64
import importlib
import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from starlette.testclient import TestClient

from _loader import chat_store, temp_dir
from muse.paths import bind_muse_home, reset_muse_home
from test_auth_devices import _companion_pkg

_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:"


def _b64(text: str) -> str:
    return base64.urlsafe_b64encode(text.encode("utf-8")).rstrip(b"=").decode("ascii")


class Wave8ExportTest(unittest.TestCase):
    def setUp(self):
        self.home = temp_dir("companion-wave8-export-")
        self._home_token = bind_muse_home(self.home)
        self.addCleanup(reset_muse_home, self._home_token)
        pkg = _companion_pkg()
        auth_mod = importlib.import_module(f"{pkg}.auth")
        devices_mod = importlib.import_module(f"{pkg}.devices")
        media_mod = importlib.import_module(f"{pkg}.media")
        server_mod = importlib.import_module(f"{pkg}.server")
        self.export_mod = importlib.import_module(f"{pkg}.modules.chat_export")
        self.html_mod = importlib.import_module(f"{pkg}.modules.chat_export_html")
        self.state_mod = importlib.import_module(f"{pkg}.modules.companion_state")
        webui_dir = self.home / "companion"
        webui_dir.mkdir(parents=True, exist_ok=True)

        class StubAdapter:
            def __init__(self):
                self.tokens = auth_mod.TokenIssuer("secret-pass")
                self.devices = devices_mod.Devices(webui_dir)
                self.media = media_mod.MediaStore(webui_dir)
                self.store = chat_store(webui_dir)
                self.web_dist = webui_dir / "no-dist"
                self.socket_devices = {}
                self._turns = {}

            def attach(self, chat_id, socket):
                pass

            def detach_all(self, socket):
                pass

        self.adapter = StubAdapter()
        self.app = server_mod.build_app(self.adapter)
        self.state_mod.update_companion_state({"name": "阿缪"})
        self.signed_media = self.adapter.media.sign("/api/media", "a1b2c3d4e5-秘密照片.png")
        self.signed_creation = self.adapter.media.sign("/api/webui/companion/creations/file", "图片/海报.svg")
        self.signed_tts = "/api/webui/companion/tts/file/" + _b64("x" * 16) + "/" + _b64("tts_abc.mp3")
        self.chat_id = self._seed_chat()

    def _seed_chat(self) -> str:
        store = self.adapter.store
        chat_id = store.create()
        store.set_title(chat_id, "<b>测试</b> ?token=leakt1")
        store.append(chat_id, {
            "event": "user_message", "chat_id": chat_id, "turn_id": "t1",
            "text": "看看这张图 <script>alert(1)</script>",
            "media_urls": [{"url": self.signed_media, "kind": "image"}],
            "created_at_ms": 1700000001000,
        })
        store.append(chat_id, {"event": "reasoning_delta", "turn_id": "t1", "text": "第一段思考 https://r.example.invalid/?api_key=reasonsecret"})
        store.append(chat_id, {"event": "reasoning_end", "turn_id": "t1"})
        store.append(chat_id, {"event": "reasoning_delta", "turn_id": "t1", "text": "第二段思考 <img src=x onerror=alert(2)>"})
        store.append(chat_id, {"event": "reasoning_end", "turn_id": "t1"})
        reply = (
            f"已生成海报：![海报]({self.signed_creation})\n\n"
            f"朗读音频：https://muse.example.invalid{self.signed_tts}\n\n"
            "```python\nprint('<tag>')\n```\n\n"
            "数据库：postgres://admin:hunter2@db.example.invalid/x"
        )
        store.append(chat_id, {
            "event": "message", "chat_id": chat_id, "turn_id": "t1", "turn_phase": "answer",
            "text": reply,
            "model_meta": {
                "provider": "deepseek", "model": "deepseek-reasoner", "model_preset": "推理",
                "reasoning_effort": "high", "fallback": False,
                "base_url": "https://api.example.invalid/v1?key=basesecret", "api_key": "sk-test-placeholder",
            },
            "sources": [
                {"title": "恶意 <i>来源</i>", "url": "javascript:alert(3)"},
                {"title": "正常来源 ?token=srcsecret&x=1", "url": "https://docs.example.invalid/p?api_key=leak9"},
                {"title": "签名来源", "url": self.signed_media},
            ],
            "created_at_ms": 1700000002000,
        })
        store.append(chat_id, {"event": "turn_end", "chat_id": chat_id, "turn_id": "t1"})
        # 旧数据：没有思考与模型铭牌事件
        store.append(chat_id, {"event": "user_message", "chat_id": chat_id, "turn_id": "t2", "text": "第二问"})
        store.append(chat_id, {"event": "message", "chat_id": chat_id, "turn_id": "t2", "turn_phase": "answer", "text": "第二答"})
        return chat_id

    def _assert_no_leak(self, text: str) -> None:
        for secret in ("/api/media/", "/creations/file/", "/tts/file/", "leakt1", "srcsecret", "leak9",
                       "basesecret", "hunter2", "api.example.invalid", "a1b2c3d4e5"):
            self.assertNotIn(secret, text)

    def _client_get(self, query: str):
        with TestClient(self.app, client=("127.0.0.1", 51234), base_url="http://127.0.0.1:8766") as client:
            boot = client.get("/webui/bootstrap").json()
            headers = {"Authorization": f"Bearer {boot['api_token']}"}
            return client.get(f"/api/sessions/websocket:{self.chat_id}/export{query}", headers=headers)

    def test_markdown_export_scrubs_signed_links_and_carries_reasoning_and_model(self):
        resp = self._client_get("?format=md")
        self.assertEqual(resp.status_code, 200)
        self.assertIn("text/markdown", resp.headers["content-type"])
        md = resp.text
        self._assert_no_leak(md)
        self.assertIn("[附件: 秘密照片.png]", md)
        self.assertIn("[附件: 海报]", md)
        self.assertIn("[附件: tts_abc.mp3]", md)
        self.assertIn("_模型：deepseek · deepseek-reasoner_", md)
        self.assertIn("> **思考过程**", md)
        self.assertIn("第一段思考", md)
        self.assertIn("> 第二段思考", md)
        self.assertNotIn("reasonsecret", md)
        self.assertNotIn("sk-test-placeholder", md)
        self.assertIn("[正常来源 ?token=[REDACTED]&x=1](https://docs.example.invalid/p?api_key=[REDACTED])", md)
        self.assertNotIn("javascript:", md)
        self.assertIn("1. 恶意 <i>来源</i>\n", md)
        self.assertIn("postgres://db.example.invalid/x", md)

    def test_json_export_is_utf8_and_has_reasoning_model_without_urls(self):
        resp = self._client_get("?format=json")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers["content-type"], "application/json; charset=utf-8")
        self.assertIn("阿缪".encode("utf-8"), resp.content)  # ensure_ascii=False
        self.assertNotIn(b"\\u", resp.content)
        self._assert_no_leak(resp.text)
        payload = json.loads(resp.content.decode("utf-8"))
        t1, t2 = payload["turns"]
        self.assertEqual(t1["reasoning"].count("\n\n"), 1)
        self.assertTrue(t1["reasoning"].startswith("第一段思考"))
        self.assertEqual(t1["model"], {
            "provider": "deepseek", "model": "deepseek-reasoner", "model_preset": "推理", "reasoning_effort": "high",
        })
        self.assertEqual(t1["media"], [{"kind": "image", "label": "图片", "name": "秘密照片.png"}])
        self.assertEqual([s["url"] for s in t1["sources"]][2], "")
        self.assertNotIn("reasoning", t2)
        self.assertNotIn("model", t2)
        self.assertEqual(payload["title"], "<b>测试</b> ?token=[REDACTED]")

    def test_html_export_has_strict_csp_no_script_and_escapes_everything(self):
        resp = self._client_get("?format=html")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers["content-type"], "text/html; charset=utf-8")
        self.assertEqual(resp.headers["content-security-policy"], _CSP)
        self.assertEqual(resp.headers["x-content-type-options"], "nosniff")
        self.assertEqual(resp.headers["cache-control"], "no-store")
        disposition = resp.headers["content-disposition"]
        self.assertTrue(disposition.startswith("attachment;"))
        self.assertIn(f'filename="chat-{self.chat_id[:8]}.html"', disposition)
        self.assertIn(".html", disposition.split("filename*=")[1])
        page = resp.text
        self._assert_no_leak(page)
        self.assertNotIn("<script", page.lower())
        self.assertNotIn("<img", page.lower())
        self.assertNotIn("<b>测试", page)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", page)
        self.assertIn("&lt;img src=x onerror=alert(2)&gt;", page)
        self.assertNotIn("javascript:", page)
        self.assertIn("<li>恶意 &lt;i&gt;来源&lt;/i&gt;</li>", page)
        self.assertIn('href="https://docs.example.invalid/p?api_key=[REDACTED]"', page)
        self.assertIn("<pre><code class=\"language-python\">print(&#x27;&lt;tag&gt;&#x27;)</code></pre>", page)
        self.assertIn('<details class="reasoning"><summary>思考过程</summary>', page)
        self.assertNotIn("<details open", page)
        self.assertIn('<span class="model">deepseek · deepseek-reasoner</span>', page)
        self.assertIn("prefers-color-scheme:dark", page)
        self.assertIn(f'content="{_CSP.replace(chr(39), "&#x27;")}"', page)
        self.assertIn("[附件: 秘密照片.png]", page)
        self.assertEqual(page.count('class="turn"'), 2)

    def test_unknown_format_is_rejected(self):
        resp = self._client_get("?format=pdf")
        self.assertEqual(resp.status_code, 400)

    def test_scrub_helpers_and_renderer_unit(self):
        self.assertEqual(
            self.export_mod.scrub_signed_urls(f"见 [下载]({self.signed_media}) 与 {self.signed_media}?x=1"),
            "见 [附件: 下载] 与 [附件: 秘密照片.png]",
        )
        widget = "/api/webui/companion/widgets/" + _b64("s" * 16) + "/" + _b64("clock.html")
        self.assertEqual(self.export_mod.scrub_signed_urls(widget), "[附件: clock.html]")
        avatar = self.adapter.media.sign("/api/webui/companion/avatars/file", "ava/meta.png")
        self.assertEqual(self.export_mod.scrub_signed_urls(avatar), "[附件: meta.png]")
        self.assertIsNone(self.export_mod.sanitize_model_meta({"base_url": "https://x"}))
        html = self.html_mod.render_html({
            "title": "<x>", "chat_id": "c", "exported_at": "2026-01-01T00:00:00",
            "turns": [{"user": "", "assistant": "a", "speaker": "<s>", "sources": [
                {"title": "data", "url": "data:text/html,<script>"},
                {"title": "空格", "url": "https://ok.example.invalid/ x"},
                {"title": "大写", "url": "JavaScript:alert(1)"},
            ]}],
        })
        self.assertNotIn("<a ", html)
        self.assertNotIn("<script", html)
        self.assertIn("&lt;s&gt;", html)


class Wave8TtsCacheKeyTest(unittest.TestCase):
    def setUp(self):
        self.home = temp_dir("companion-wave8-tts-")
        self._home_token = bind_muse_home(self.home)
        self.addCleanup(reset_muse_home, self._home_token)
        pkg = _companion_pkg()
        self.tts_api = importlib.import_module(f"{pkg}.modules.tts_api")
        media_mod = importlib.import_module(f"{pkg}.media")
        self.adapter = SimpleNamespace(media=media_mod.MediaStore(self.home / "companion"))

    def test_cache_key_includes_effective_model(self):
        a = self.tts_api._cache_key("openai", "alloy", "你好", model="gpt-4o-mini-tts")
        b = self.tts_api._cache_key("openai", "alloy", "你好", model="tts-1-hd")
        self.assertNotEqual(a, b)
        with mock.patch("muse.media._common.load_media_section", return_value={"openai": {"model": "tts-1"}}):
            self.assertEqual(self.tts_api._effective_model("openai", None), "tts-1")
            self.assertEqual(self.tts_api._effective_model("openai", "tts-1-hd"), "tts-1-hd")
            self.assertEqual(self.tts_api._effective_model("edge", "tts-1-hd"), "")
        with mock.patch("muse.media._common.load_media_section", return_value={}):
            self.assertEqual(self.tts_api._effective_model("nous", None), "gpt-4o-mini-tts")

    def test_switching_model_misses_old_cache(self):
        calls: list[str | None] = []

        def fake_tts(text, *, voice=None, model=None, speed=None, output_path=None, provider=None):
            calls.append(model)
            Path(output_path).write_bytes(b"ID3-FAKE")
            return {"success": True, "file_path": output_path, "provider": provider}

        cfg = {"provider": "openai", "openai": {"api_key": "sk-test-placeholder"}}
        with (
            mock.patch("muse.media._common.load_media_section", return_value=cfg),
            mock.patch("muse.media.tts.text_to_speech", side_effect=fake_tts),
        ):
            first = self.tts_api.synthesize(self.adapter, {"text": "朗读测试", "model": "tts-1"})
            again = self.tts_api.synthesize(self.adapter, {"text": "朗读测试", "model": "tts-1"})
            other = self.tts_api.synthesize(self.adapter, {"text": "朗读测试", "model": "tts-1-hd"})
        self.assertFalse(first["cached"])
        self.assertTrue(again["cached"])
        self.assertFalse(other["cached"])
        self.assertNotEqual(first["url"], other["url"])
        self.assertEqual(calls, ["tts-1", "tts-1-hd"])


if __name__ == "__main__":
    unittest.main()
