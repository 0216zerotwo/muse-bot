"""Wave 8：审批卡过期/授权时机/历史裁剪，以及知识库文档正文编辑（update_content）。"""

from __future__ import annotations

import asyncio
import hashlib
import importlib
import json
import sqlite3
import tempfile
import time
import unittest
import uuid
import zipfile
from pathlib import Path
from unittest import mock

from starlette.testclient import TestClient

from _loader import chat_store, temp_dir  # noqa: E402
from muse.paths import muse_home_override
from test_auth_devices import _companion_pkg


def _minimal_docx(text: str) -> bytes:
    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"
    )
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "doc.docx"
        with zipfile.ZipFile(out, "w") as zf:
            zf.writestr("word/document.xml", doc_xml.encode("utf-8"))
        return out.read_bytes()


class _FakeAdapter:
    """审批测试用的最小 adapter：记录 WS 推送与回报到聊天的内容。"""

    def __init__(self) -> None:
        self.loop = None
        self.emitted: list[tuple[str, str]] = []
        self.reports: list[tuple[str, str]] = []

    def companion_name(self) -> str:
        return "伙伴"

    async def emit_approval_updated(self, record) -> None:
        self.emitted.append((record.id, record.status))

    async def submit_internal(self, chat_id: str, text: str) -> str:
        self.reports.append((chat_id, text))
        return "t-internal"


class ApprovalExpiryAndGrantTests(unittest.TestCase):
    def setUp(self):
        pkg = _companion_pkg()
        self.mod = importlib.import_module(f"{pkg}.approvals")
        self.folder = temp_dir("companion-w8-apv-")
        self.adapter = _FakeAdapter()
        self.approvals = self.mod.Approvals(self.adapter, self.folder)
        # 关掉创建时的节流裁剪，单独验证认领路径上的过期处理。
        self.approvals.store._last_prune_ms = int(time.time() * 1000)
        patcher = mock.patch.object(self.mod.Approvals, "_notify", lambda _self, _record: None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _mail_card(self, *, expires_at_ms=None):
        extra = {} if expires_at_ms is None else {"expires_at_ms": expires_at_ms}
        return self.approvals.store.create(
            session_key="websocket:main", call_id=f"c-{uuid.uuid4().hex[:6]}",
            tool_name="mcp__gmail__send_mail", action="send_email",
            arguments={"to": "alice@example.invalid", "subject": "你好"}, extra=extra,
        )

    def _granted(self) -> bool:
        return self.approvals.granted("send_email", {"to": "alice@example.invalid"})

    def test_defer_adds_default_24h_expiry_and_keeps_existing(self):
        before = int(time.time() * 1000)
        msg = self.approvals.defer("main", "call-1", "mcp__gmail__send_mail", {"to": "a@example.invalid"}, "send_email")
        self.assertTrue(msg.startswith(self.mod.DEFERRED_PREFIX))
        record = self.approvals.store.list_for_session("websocket:main")[0]
        expires = record.public()["expires_at_ms"]
        self.assertIsInstance(expires, int)
        self.assertGreaterEqual(expires, before + self.mod.DEFAULT_CARD_TTL_MS)
        self.assertLessEqual(expires, int(time.time() * 1000) + self.mod.DEFAULT_CARD_TTL_MS)

        # 已有过期时间的卡保持原值（例如原生 exec 卡）。
        held = self.approvals.hold_exec("main", "ls", "risky", "sess", ["once"], expires_in_s=5)
        self.assertLess(held.extra["expires_at_ms"], before + 60_000)

    def test_expired_card_is_rejected_marked_and_never_writes_grant(self):
        record = self._mail_card(expires_at_ms=int(time.time() * 1000) - 1000)
        executed = mock.AsyncMock(return_value='{"ok": true}')
        with mock.patch.object(self.approvals, "_execute_record", executed):
            decided = asyncio.run(self.approvals.decide(record.id, True, "24h"))
        self.assertIsNone(decided)
        executed.assert_not_called()
        self.assertFalse(self._granted())
        stored = self.approvals.store.get(record.id)
        self.assertEqual(stored.status, self.mod.EXPIRED)
        self.assertEqual(stored.result, self.mod.EXPIRED_RESULT)
        self.assertIsNotNone(stored.decided_at_ms)
        # 过期关闭也推送了 WS 状态；再次决定仍然被拒绝。
        self.assertIn((record.id, self.mod.EXPIRED), self.adapter.emitted)
        self.assertIsNone(asyncio.run(self.approvals.decide(record.id, False, "once")))
        self.assertEqual(self.adapter.reports, [])

    def test_system_timeout_claim_still_allowed_on_expired_card(self):
        record = self._mail_card(expires_at_ms=int(time.time() * 1000) - 1000)
        claimed = self.approvals.store.claim_pending(record.id, self.mod.FAILED)
        self.assertIsNotNone(claimed)
        self.assertEqual(self.approvals.store.get(record.id).status, self.mod.FAILED)

    def test_grant_written_only_after_successful_execution(self):
        # 执行失败：不写授权。
        failing = self._mail_card()
        with mock.patch.object(self.approvals, "_execute_record", mock.AsyncMock(return_value="Error: boom")):
            decided = asyncio.run(self.approvals.decide(failing.id, True, "24h"))
        self.assertEqual(decided.status, self.mod.FAILED)
        self.assertFalse(self._granted())

        # 被拒绝：不写授权。
        rejected = self._mail_card()
        decided = asyncio.run(self.approvals.decide(rejected.id, False, "24h"))
        self.assertEqual(decided.status, self.mod.REJECTED)
        self.assertFalse(self._granted())

        # 执行成功：写入 24h 授权。
        ok = self._mail_card()
        with mock.patch.object(self.approvals, "_execute_record", mock.AsyncMock(return_value='{"ok": true}')):
            decided = asyncio.run(self.approvals.decide(ok.id, True, "24h"))
        self.assertEqual(decided.status, self.mod.EXECUTED)
        self.assertEqual(decided.scope, "24h")
        self.assertTrue(self._granted())

    def test_history_prune_keeps_pending_and_caps_finished(self):
        store = self.approvals.store
        now = int(time.time() * 1000)
        day = 24 * 3600 * 1000
        for idx in range(3):
            store.save(self.mod.ApprovalRecord(
                id=f"apv_pend{idx:08d}", session_key="websocket:main", call_id=f"p{idx}",
                tool_name="t", arguments={}, created_at_ms=now - 40 * day,
            ))
        for idx in range(5):
            store.save(self.mod.ApprovalRecord(
                id=f"apv_old0{idx:07d}", session_key="websocket:main", call_id=f"o{idx}", tool_name="t",
                arguments={}, status=self.mod.EXECUTED, created_at_ms=now - 31 * day, decided_at_ms=now - 31 * day,
            ))
        for idx in range(12):
            store.save(self.mod.ApprovalRecord(
                id=f"apv_new0{idx:07d}", session_key="websocket:main", call_id=f"n{idx}", tool_name="t",
                arguments={}, status=self.mod.REJECTED, created_at_ms=now - idx * 1000, decided_at_ms=now - idx * 1000,
            ))
        removed = store.prune(now, max_records=10)
        remaining = {r.id for r in store.list_all()}
        self.assertEqual(removed, 5 + 5)
        self.assertEqual(len(remaining), 10)
        self.assertTrue(all(f"apv_pend{idx:08d}" in remaining for idx in range(3)))
        self.assertFalse(any(rid.startswith("apv_old0") for rid in remaining))
        # 保留的是最新的 7 条已完结记录。
        self.assertEqual({f"apv_new0{idx:07d}" for idx in range(7)}, remaining - {f"apv_pend{i:08d}" for i in range(3)})

        # 默认上限：500 条 / 30 天。
        self.assertEqual(self.mod.HISTORY_MAX_RECORDS, 500)
        self.assertEqual(self.mod.HISTORY_MAX_AGE_MS, 30 * day)

    def test_prune_closes_expired_pending_cards(self):
        record = self._mail_card(expires_at_ms=int(time.time() * 1000) - 1)
        announced = []
        self.approvals.store.on_expired = announced.append
        self.approvals.store.prune()
        self.assertEqual(self.approvals.store.get(record.id).status, self.mod.EXPIRED)
        self.assertEqual([r.id for r in announced], [record.id])

    def test_list_cache_tracks_external_changes_and_async_listing(self):
        store = self.approvals.store
        record = self._mail_card()
        self.assertEqual([r.id for r in store.list_all()], [record.id])
        # 外部直接改写文件：缓存按签名失效。
        path = store.root / f"{record.id}.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["status"] = "rejected"
        data["result"] = "外部修改"
        path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(store.list_all()[0].status, "rejected")
        # 返回的是副本，修改它不会污染缓存。
        listed = store.list_all()[0]
        listed.status = "pending"
        self.assertEqual(store.list_all()[0].status, "rejected")
        path.unlink()
        self.assertEqual(store.list_all(), [])
        again = self._mail_card()
        listed_async = asyncio.run(store.list_for_session_async("websocket:main"))
        self.assertEqual([r.id for r in listed_async], [again.id])
        self.assertEqual(len(asyncio.run(store.list_all_async())), 1)

    def test_expired_browser_card_does_not_hold_browser(self):
        self.approvals.store.create(
            session_key="websocket:main", call_id="c-b", tool_name="mcp__browser__browser_click",
            action="browser_submit", arguments={"element": "提交"},
            extra={"expires_at_ms": int(time.time() * 1000) - 1},
        )
        self.assertFalse(self.approvals.has_pending_browser("main"))


class ApprovalServerExpiryTests(unittest.TestCase):
    def test_decide_expired_card_returns_explicit_409(self):
        pkg = _companion_pkg()
        approvals_mod = importlib.import_module(f"{pkg}.approvals")
        server_mod = importlib.import_module(f"{pkg}.server")
        adapter = _FakeAdapter()
        adapter.approvals = approvals_mod.Approvals(adapter, temp_dir("companion-w8-srv-apv-"))
        record = adapter.approvals.store.create(
            session_key="websocket:main", call_id="c1", tool_name="mcp__gmail__send_mail", action="send_email",
            arguments={"to": "a@example.invalid"}, extra={"expires_at_ms": int(time.time() * 1000) - 5},
        )
        with self.assertRaises(server_mod.ApiError) as ctx:
            asyncio.run(server_mod._approval_decide(adapter, {"id": record.id, "decision": "approve", "scope": "24h"}))
        self.assertEqual(ctx.exception.status, 409)
        self.assertIn("过期", ctx.exception.message)
        with self.assertRaises(server_mod.ApiError) as missing:
            asyncio.run(server_mod._approval_decide(adapter, {"id": "apv_missing0000", "decision": "reject"}))
        self.assertEqual(missing.exception.status, 409)
        self.assertNotIn("过期", missing.exception.message)

        adapter.approvals.grants.add(["send_email:a@example.invalid"], "24h")
        listed = asyncio.run(server_mod._grants_revoke(adapter, {"key": None}))
        self.assertEqual(listed, {"grants": []})


class KnowledgeContentEditTests(unittest.TestCase):
    def setUp(self):
        from companion.modules import knowledge

        self.kb = knowledge

    def test_update_content_rechunks_and_reindexes_fts(self):
        with tempfile.TemporaryDirectory() as tmp, muse_home_override(tmp):
            doc = self.kb.ingest_bytes("notes.md", "# 旧章节\n\n旧词ALPHAQX 只在旧版本里出现。".encode("utf-8"))
            self.assertTrue(self.kb.search_knowledge("ALPHAQX"))
            paragraphs = [f"第{idx}段：新词BRAVOZK 的详细说明，" + "补充描述内容。" * 40 for idx in range(8)]
            new_text = "# 新章节\n\n" + "\n\n".join(paragraphs)
            time.sleep(0.01)
            updated = self.kb.update_content(doc["id"], new_text, title="新标题")
            self.assertEqual(updated["id"], doc["id"])
            self.assertEqual(updated["title"], "新标题")
            self.assertTrue(updated["editable"])
            self.assertEqual(updated["content_sha256"], hashlib.sha256(new_text.encode("utf-8")).hexdigest())
            self.assertEqual(updated["char_count"], len(new_text))
            self.assertGreater(updated["chunk_count"], 1)
            self.assertGreater(updated["updated_at"], doc["updated_at"])

            self.assertEqual(self.kb.search_knowledge("ALPHAQX"), [])
            hits = self.kb.search_knowledge("BRAVOZK")
            self.assertTrue(hits)
            detail = self.kb.get_document(doc["id"])
            self.assertEqual(len(detail["chunks"]), updated["chunk_count"])
            self.assertEqual(detail["document"]["content"], new_text)
            self.assertTrue(detail["document"]["editable"])

            # FTS 行数与 chunk 行数一致（旧行被触发器清掉）。
            conn = sqlite3.connect(str(Path(tmp) / "knowledge.db"))
            try:
                n_chunks = conn.execute("SELECT COUNT(*) FROM kb_chunks").fetchone()[0]
                n_fts = conn.execute("SELECT COUNT(*) FROM kb_chunks_fts").fetchone()[0]
            finally:
                conn.close()
            self.assertEqual(n_chunks, n_fts)
            self.assertEqual(n_chunks, updated["chunk_count"])

    def test_update_content_validation_errors(self):
        with tempfile.TemporaryDirectory() as tmp, muse_home_override(tmp):
            doc = self.kb.ingest_bytes("plain.txt", "原始文本内容".encode("utf-8"))
            with self.assertRaisesRegex(ValueError, "不能为空"):
                self.kb.update_content(doc["id"], "   \n\t  ")
            with self.assertRaisesRegex(ValueError, "找不到"):
                self.kb.update_content("missing-doc-id", "内容")
            with mock.patch.object(self.kb, "MAX_DOCUMENT_BYTES", 16):
                with self.assertRaisesRegex(ValueError, "上限"):
                    self.kb.update_content(doc["id"], "超过上限的内容" * 4)

            other = self.kb.ingest_bytes("other.txt", "另一篇文档".encode("utf-8"))
            with self.assertRaisesRegex(ValueError, "已存在"):
                self.kb.update_content(other["id"], "原始文本内容")

            docx = self.kb.ingest_bytes("report.docx", _minimal_docx("办公文档正文"))
            detail = self.kb.get_document(docx["id"])
            self.assertFalse(detail["document"]["editable"])
            self.assertIn("办公文档正文", detail["document"]["content"])
            with self.assertRaisesRegex(ValueError, "不支持直接编辑"):
                self.kb.update_content(docx["id"], "试图改写")

    def test_update_content_scrubs_url_secrets(self):
        with tempfile.TemporaryDirectory() as tmp, muse_home_override(tmp):
            doc = self.kb.ingest_bytes("links.md", "链接备忘".encode("utf-8"))
            updated = self.kb.update_content(
                doc["id"], "接口 https://api.example.invalid/v1?api_key=PLACEHOLDERVALUE123 备忘"
            )
            content = self.kb.get_document(doc["id"])["document"]["content"]
            self.assertNotIn("PLACEHOLDERVALUE123", content)
            self.assertIn("[REDACTED]", content)
            self.assertEqual(updated["content_sha256"], hashlib.sha256(content.encode("utf-8")).hexdigest())

    def test_read_reconstructs_legacy_documents_without_body(self):
        with tempfile.TemporaryDirectory() as tmp, muse_home_override(tmp):
            paragraphs = [f"段落{idx}：" + "可检索的知识正文。" * 30 for idx in range(6)]
            text = "# 总标题\n\n" + "\n\n".join(paragraphs)
            doc = self.kb.ingest_bytes("legacy.md", text.encode("utf-8"))
            conn = sqlite3.connect(str(Path(tmp) / "knowledge.db"))
            try:
                conn.execute("UPDATE kb_documents SET body = '' WHERE id = ?", (doc["id"],))
                conn.commit()
            finally:
                conn.close()
            detail = self.kb.get_document(doc["id"])
            self.assertGreater(len(detail["chunks"]), 1)
            content = detail["document"]["content"]
            self.assertTrue(content.startswith("# 总标题"))
            for para in paragraphs:
                self.assertEqual(content.count(para), 1, para[:10])


class KnowledgeContentWsTests(unittest.TestCase):
    def setUp(self):
        pkg = _companion_pkg()
        auth_mod = importlib.import_module(f"{pkg}.auth")
        devices_mod = importlib.import_module(f"{pkg}.devices")
        media_mod = importlib.import_module(f"{pkg}.media")
        approvals_mod = importlib.import_module(f"{pkg}.approvals")
        self.server_mod = importlib.import_module(f"{pkg}.server")
        folder = temp_dir("companion-w8-kb-ws-")

        class Adapter:
            def __init__(self, folder_path: Path):
                self.tokens = auth_mod.TokenIssuer("kb-secret")
                self.devices = devices_mod.Devices(folder_path)
                self.store = chat_store(folder_path)
                self.media = media_mod.MediaStore(folder_path)
                self.approvals = approvals_mod.Approvals(self, folder_path)
                self.socket_devices = {}
                self._turns = {}
                self._subs = {}
                self.web_dist = folder_path / "no-dist"

            def attach(self, chat_id, socket):
                self._subs.setdefault(chat_id, set()).add(socket)

            def detach_all(self, socket):
                for s in self._subs.values():
                    s.discard(socket)

        self.adapter = Adapter(folder)
        self.ws_token = self.adapter.tokens.issue("dev-kb", purpose="ws")
        self.app = self.server_mod.build_app(self.adapter)

    def _call(self, ws, request_id: str, payload: dict) -> dict:
        ws.send_json({
            "type": "webui_request",
            "request_id": request_id,
            "action": "companion.knowledge.change",
            "payload": payload,
        })
        return ws.receive_json()

    def test_ws_update_content_and_read(self):
        from companion.modules import knowledge

        with tempfile.TemporaryDirectory() as tmp, muse_home_override(tmp):
            doc = knowledge.ingest_bytes("memo.md", "# 备忘\n\n旧内容CHARLIEWQ".encode("utf-8"))
            docx = knowledge.ingest_bytes("sheet.docx", _minimal_docx("不可编辑的正文"))
            with TestClient(self.app, client=("127.0.0.1", 51234), base_url="http://127.0.0.1:8766") as client:
                with client.websocket_connect(f"ws://127.0.0.1:8766/ws?token={self.ws_token}") as ws:
                    self.assertEqual(ws.receive_json()["event"], "ready")

                    read = self._call(ws, "r1", {"action": "read", "id": doc["id"]})
                    self.assertTrue(read["ok"], read)
                    self.assertEqual(read["result"]["document"]["content"], "# 备忘\n\n旧内容CHARLIEWQ")
                    self.assertTrue(read["result"]["document"]["editable"])

                    res = self._call(ws, "u1", {"action": "update_content", "id": doc["id"], "content": "# 备忘\n\n新内容DELTAPV"})
                    self.assertTrue(res["ok"], res)
                    self.assertEqual(res["result"]["document"]["id"], doc["id"])
                    self.assertIn("documents", res["result"])
                    self.assertIn("stats", res["result"])
                    self.assertEqual(knowledge.search_knowledge("CHARLIEWQ"), [])
                    self.assertTrue(knowledge.search_knowledge("DELTAPV"))

                    # 兼容：action=update 携带 content 字段。
                    res2 = self._call(ws, "u2", {
                        "action": "update", "id": doc["id"], "content": "# 备忘\n\n第三版ECHOMN", "collection": "归档",
                    })
                    self.assertTrue(res2["ok"], res2)
                    self.assertEqual(res2["result"]["document"]["collection"], "归档")
                    self.assertTrue(knowledge.search_knowledge("ECHOMN"))

                    empty = self._call(ws, "u3", {"action": "update_content", "id": doc["id"], "content": "  "})
                    self.assertFalse(empty["ok"])
                    self.assertIn("不能为空", json.dumps(empty, ensure_ascii=False))

                    binary = self._call(ws, "u4", {"action": "update_content", "id": docx["id"], "content": "改写"})
                    self.assertFalse(binary["ok"])
                    self.assertIn("不支持直接编辑", json.dumps(binary, ensure_ascii=False))

                    missing = self._call(ws, "u5", {"action": "update_content", "id": doc["id"]})
                    self.assertFalse(missing["ok"])

                    read_docx = self._call(ws, "r2", {"action": "read", "id": docx["id"]})
                    self.assertTrue(read_docx["ok"], read_docx)
                    self.assertFalse(read_docx["result"]["document"]["editable"])


if __name__ == "__main__":
    unittest.main()
