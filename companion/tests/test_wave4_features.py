"""Unit and integration tests for Wave 4 core backend features (PR #43):
1. NotebookLM-style `knowledge.ingest_url` + `knowledge_import_url` built-in tool + `source_ref` contract.
2. Creations `.history` version listing, diff reading, and undoable rollback (`creations.list_versions` / `read_version` / `restore_version`).
3. Cross-session curated message Bookmarks (`bookmarks.db` SQLite WAL + FTS5 trigram/unicode61 + CJK hybrid search).
"""

from __future__ import annotations

import asyncio
import contextvars
import json
import shutil
import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import httpx
from starlette.testclient import TestClient

from _loader import chat_store, load, temp_dir
from muse.paths import muse_home_override
from muse.tools import create_default_tool_registry
from muse.tools.knowledge import knowledge_import_url, knowledge_import_url_handler
from test_auth_devices import _companion_pkg


def _make_single_page_pdf(text: str) -> bytes:
    escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream_bytes = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("latin-1")
    objs = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        (
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n"
        ),
        (
            f"4 0 obj\n<< /Length {len(stream_bytes)} >>\nstream\n".encode("ascii")
            + stream_bytes
            + b"\nendstream\nendobj\n"
        ),
        b"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objs:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    )
    return bytes(out)


class KnowledgeUrlIngestTest(unittest.TestCase):
    def setUp(self) -> None:
        from companion.modules import knowledge

        self.kb = knowledge

    def test_source_ref_1024_cap_scrubbing_and_always_returned(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, muse_home_override(tmp):
            plain_doc = self.kb.ingest_bytes("plain.md", "# 标题\n\n普通上传文档。".encode("utf-8"))
            self.assertIn("source_ref", plain_doc)
            self.assertEqual(plain_doc["source_ref"], "")

            long_path = "a" * 980
            long_url = f"https://docs.example.com/{long_path}?api_key=SecretKey123&tail=" + ("z" * 200)
            url_doc = self.kb.ingest_bytes(
                "linked.md",
                "# 链接文档\n\n测试超长 source_ref。".encode("utf-8"),
                origin="url",
                source_ref=long_url,
            )
            self.assertGreater(len(url_doc["source_ref"]), 260)
            self.assertLessEqual(len(url_doc["source_ref"]), 1024)
            self.assertNotIn("SecretKey123", url_doc["source_ref"])
            self.assertIn("[REDACTED]", url_doc["source_ref"])

            listed = self.kb.list_knowledge()
            for item in listed["documents"]:
                self.assertIn("source_ref", item)
                self.assertIsInstance(item["source_ref"], str)

            detail = self.kb.get_document(plain_doc["id"])
            self.assertIn("source_ref", detail["document"])
            self.assertEqual(detail["document"]["source_ref"], "")

    def test_ingest_url_ssrf_redirects_max_bytes_formats_and_resync(self) -> None:
        html_state = {
            "html": (
                "<html><head><title>Muse Architecture V1</title><script>evil()</script></head>"
                "<body><h1>Core Engine</h1><p>VersionOneToken async pipeline details. "
                '<a href="/guide/actor">Actor Guide</a></p></body></html>'
            )
        }
        pdf_bytes = _make_single_page_pdf("NotebookLM Direct PDF Ingestion Works")

        def handler(request: httpx.Request) -> httpx.Response:
            url = str(request.url)
            if url == "https://93.184.216.34/short":
                return httpx.Response(302, headers={"Location": "/articles/arch?token=TopSecretUrlTok99&v=1"})
            if url.startswith("https://93.184.216.34/articles/arch"):
                return httpx.Response(
                    200,
                    headers={"content-type": "text/html; charset=utf-8"},
                    text=html_state["html"],
                )
            if url == "https://93.184.216.34/ssrf-hop":
                return httpx.Response(302, headers={"Location": "http://127.0.0.1:8766/webui/bootstrap"})
            if url.startswith("https://93.184.216.34/loop/"):
                step = int(url.rsplit("/", 1)[-1])
                return httpx.Response(302, headers={"Location": f"/loop/{step + 1}"})
            if url == "https://93.184.216.34/paper.pdf":
                return httpx.Response(200, headers={"content-type": "application/pdf"}, content=pdf_bytes)
            if url == "https://93.184.216.34/raw/README.md":
                return httpx.Response(
                    200,
                    headers={"content-type": "text/plain; charset=utf-8"},
                    text="# Raw Markdown Heading\n\nGitHub raw markdown body with RawMdToken.",
                )
            if url == "https://93.184.216.34/api/spec.json":
                return httpx.Response(
                    200,
                    headers={"content-type": "application/json"},
                    text='{"service": "muse-gateway", "feature": "JsonEndpointSpec"}',
                )
            if url == "https://93.184.216.34/src/worker.py":
                return httpx.Response(
                    200,
                    headers={"content-type": "text/plain"},
                    text="# comment line\ndef run_worker_pipeline():\n    return 'PyCodeIngested'\n",
                )
            if url == "https://93.184.216.34/huge.txt":
                return httpx.Response(200, headers={"content-type": "text/plain"}, content=b"A" * 4096)
            if url == "https://93.184.216.34/photo.png":
                return httpx.Response(200, headers={"content-type": "image/png"}, content=b"\x89PNG\r\n\x1a\n")
            return httpx.Response(404, text="not found")

        transport = httpx.MockTransport(handler)
        orig_client = httpx.Client
        captured_client_kwargs: list[dict] = []

        def patched_client(*args, **kwargs):
            captured_client_kwargs.append(dict(kwargs))
            kwargs["transport"] = transport
            return orig_client(*args, **kwargs)

        with tempfile.TemporaryDirectory() as tmp, muse_home_override(tmp):
            with mock.patch("httpx.Client", side_effect=patched_client):
                # 1) Unsafe URLs rejected before network call
                for bad_url in (
                    "",
                    "ftp://93.184.216.34/file.txt",
                    "file:///etc/passwd",
                    "javascript:alert(1)",
                    "https://user:pass@93.184.216.34/doc",
                    "http://127.0.0.1:8766/webui/bootstrap",
                    "http://localhost:8766/api",
                    "http://169.254.169.254/latest/meta-data/",
                    "http://100.64.0.10/internal",
                ):
                    with self.subTest(bad_url=bad_url):
                        with self.assertRaises(ValueError):
                            self.kb.ingest_url(bad_url)

                # 2) Redirect to loopback blocked by per-hop SSRF check
                with self.assertRaises(ValueError) as ctx_ssrf:
                    self.kb.ingest_url("https://93.184.216.34/ssrf-hop")
                self.assertIn("SSRF", str(ctx_ssrf.exception))

                # 3) > 5 redirects rejected
                with self.assertRaises(ValueError) as ctx_loop:
                    self.kb.ingest_url("https://93.184.216.34/loop/0")
                self.assertIn("重定向次数过多", str(ctx_loop.exception))

                # 4) Streaming max_bytes cap enforced
                with self.assertRaises(ValueError) as ctx_big:
                    self.kb.ingest_url("https://93.184.216.34/huge.txt", max_bytes=1024)
                self.assertIn("超过", str(ctx_big.exception))

                # 5) Binary image MIME rejected
                with self.assertRaises(ValueError):
                    self.kb.ingest_url("https://93.184.216.34/photo.png")

                # 6) HTML redirect -> extracts <title>, converts to Markdown, scrubs secret from source_ref
                doc_v1 = self.kb.ingest_url("https://93.184.216.34/short", collection="技术博客")
                self.assertEqual(doc_v1["origin"], "url")
                self.assertEqual(doc_v1["title"], "Muse Architecture V1")
                self.assertEqual(doc_v1["collection"], "技术博客")
                self.assertNotIn("TopSecretUrlTok99", doc_v1["source_ref"])
                self.assertIn("[REDACTED]", doc_v1["source_ref"])
                self.assertTrue(captured_client_kwargs[-1].get("trust_env") is False)
                self.assertTrue(captured_client_kwargs[-1].get("follow_redirects") is False)

                detail_v1 = self.kb.get_document(doc_v1["id"])
                chunk_text_v1 = detail_v1["chunks"][0]["content"]
                self.assertIn("VersionOneToken", chunk_text_v1)
                self.assertIn("https://93.184.216.34/guide/actor", chunk_text_v1)
                self.assertNotIn("evil()", chunk_text_v1)

                # 7) Re-sync same URL with updated webpage content (replace_existing=True) -> replaces old doc & FTS!
                html_state["html"] = (
                    "<html><head><title>Muse Architecture V2</title></head>"
                    "<body><h1>Core Engine</h1><p>VersionTwoToken refreshed content.</p></body></html>"
                )
                doc_v2 = self.kb.ingest_url(doc_v1["source_ref"], collection="技术博客", replace_existing=True)
                self.assertEqual(doc_v2["title"], "Muse Architecture V2")
                self.assertEqual(self.kb.list_knowledge(collection="技术博客")["stats"]["doc_count"], 1)
                self.assertEqual(self.kb.search_knowledge("VersionOneToken", collection="技术博客"), [])
                self.assertEqual(len(self.kb.search_knowledge("VersionTwoToken", collection="技术博客")), 1)

                # 8) PDF, Markdown, JSON, and Python code URLs
                doc_pdf = self.kb.ingest_url("https://93.184.216.34/paper.pdf", collection="论文")
                self.assertEqual(doc_pdf["mime"], "application/pdf")
                self.assertEqual(len(self.kb.search_knowledge("Direct PDF Ingestion", collection="论文")), 1)

                doc_md = self.kb.ingest_url("https://93.184.216.34/raw/README.md", collection="文档")
                self.assertEqual(doc_md["title"], "Raw Markdown Heading")
                self.assertEqual(len(self.kb.search_knowledge("RawMdToken", collection="文档")), 1)

                doc_json = self.kb.ingest_url("https://93.184.216.34/api/spec.json", title="网关契约", collection="文档")
                self.assertEqual(doc_json["title"], "网关契约")
                self.assertEqual(len(self.kb.search_knowledge("JsonEndpointSpec", collection="文档")), 1)

                doc_py = self.kb.ingest_url("https://93.184.216.34/src/worker.py", collection="代码")
                self.assertEqual(len(self.kb.search_knowledge("PyCodeIngested", collection="代码")), 1)
                self.assertTrue(doc_py["id"])

                # 9) Built-in tool `knowledge_import_url` registration & dispatch
                reg = create_default_tool_registry()
                self.assertIsNotNone(reg.get("knowledge_import_url"))
                tool_raw = asyncio.run(
                    reg.dispatch(
                        "knowledge_import_url",
                        {"url": "https://93.184.216.34/raw/README.md", "collection": "Agent导入", "title": "助手抓取README"},
                    )
                )
                tool_res = json.loads(tool_raw)
                self.assertTrue(tool_res["success"], tool_res)
                self.assertEqual(tool_res["document"]["title"], "助手抓取README")
                self.assertEqual(tool_res["document"]["origin"], "url")

                direct_fn = json.loads(knowledge_import_url("http://127.0.0.1:8766/secret"))
                self.assertFalse(direct_fn["success"])
                missing_arg = json.loads(knowledge_import_url_handler({}))
                self.assertFalse(missing_arg["success"])


class CreationHistoryVersionsTest(unittest.TestCase):
    def test_list_read_restore_undoable_and_security_guards(self) -> None:
        _, (creations,) = load("creations")

        # 1) Create initial creation V1, then update to V2 and V3
        cid = creations.save_artifact(title="状态机设计", content="# V1\n初始草案内容", fmt="md", prompt="写状态机")
        self.assertEqual(creations.list_versions(cid)["versions"], [])

        creations.save_artifact(title="状态机设计", content="# V2\n增加重连退避逻辑", fmt="md", creation_id=cid)
        creations.save_artifact(title="状态机设计", content="# V3\n补充心跳超时处理", fmt="md", creation_id=cid)

        listed = creations.list_versions(cid)
        self.assertEqual(listed["id"], cid)
        self.assertEqual(listed["title"], "状态机设计")
        self.assertTrue(listed["updated_at"])
        self.assertEqual(listed["current_content"], "# V3\n补充心跳超时处理")
        self.assertEqual(len(listed["versions"]), 2)

        # Versions are newest-first: [0] is V2, [1] is V1
        ver_v2, ver_v1 = listed["versions"][0], listed["versions"][1]
        read_v1 = creations.read_version(cid, ver_v1["version_id"])
        self.assertEqual(read_v1["content"], "# V1\n初始草案内容")
        self.assertEqual(read_v1["current_content"], "# V3\n补充心跳超时处理")

        read_v2 = creations.read_version(cid, ver_v2["version_id"])
        self.assertEqual(read_v2["content"], "# V2\n增加重连退避逻辑")

        # 2) Restore V1 -> snapshots V3 into .history first (so rollback is undoable!)
        restored = creations.restore_version(cid, ver_v1["version_id"])
        self.assertEqual(restored["restored_id"], cid)
        self.assertEqual(restored["content"], "# V1\n初始草案内容")
        self.assertEqual(len(restored["versions"]), 3)

        after_restore = creations.list_versions(cid)
        self.assertEqual(after_restore["current_content"], "# V1\n初始草案内容")
        # Latest snapshot in .history is now V3 -> restoring it undoes the rollback!
        latest_snap_id = after_restore["versions"][0]["version_id"]
        undo_res = creations.restore_version(cid, latest_snap_id)
        self.assertEqual(undo_res["content"], "# V3\n补充心跳超时处理")
        self.assertEqual(len(undo_res["versions"]), 4)

        # 3) Missing backup file on disk is gracefully filtered out from list_versions & list_creations
        root = creations.creations_root()
        (root / ".history" / ver_v2["version_id"]).unlink()
        filtered = creations.list_versions(cid)
        self.assertEqual(len(filtered["versions"]), 3)
        self.assertNotIn(ver_v2["version_id"], [v["version_id"] for v in filtered["versions"]])
        listing_items = creations.list_creations(lambda rel: f"/signed/{rel}")["items"]
        self.assertEqual(listing_items[0]["version_count"], 3)

        # 4) Traversal & cross-creation isolation checks
        other_cid = creations.save_artifact(title="另一篇文档", content="Other V1", fmt="md")
        creations.save_artifact(title="另一篇文档", content="Other V2", fmt="md", creation_id=other_cid)
        other_vid = creations.list_versions(other_cid)["versions"][0]["version_id"]

        # Cannot read or restore other_cid's version via cid!
        with self.assertRaises(ValueError):
            creations.read_version(cid, other_vid)
        with self.assertRaises(ValueError):
            creations.restore_version(cid, other_vid)

        for bad_cid in ("", "../secret.md", "/abs/path.md", ".history/" + other_vid, ".index.json"):
            with self.subTest(bad_cid=bad_cid):
                with self.assertRaises(ValueError):
                    creations.list_versions(bad_cid)

        for bad_vid in ("", "../.index.json", "sub/abc.md", "\\evil.md", ".hidden.md", "nonexistent123.md"):
            with self.subTest(bad_vid=bad_vid):
                with self.assertRaises(ValueError):
                    creations.read_version(cid, bad_vid)
                with self.assertRaises(ValueError):
                    creations.restore_version(cid, bad_vid)


class BookmarksModuleTest(unittest.TestCase):
    def test_wal_no_handle_leak_store_enrichment_scrubbing_and_fts_hybrid_search(self) -> None:
        from companion.modules import bookmarks, companion_state

        raw_tmp = Path(tempfile.mkdtemp(prefix="muse-bookmarks-win-"))
        try:
            with muse_home_override(raw_tmp):
                # Read-only list before any write does NOT create bookmarks.db on disk
                empty = bookmarks.list_bookmarks()
                self.assertEqual(empty, {"bookmarks": [], "tags": [], "count": 0})
                self.assertFalse((raw_tmp / "bookmarks.db").exists())

                store = chat_store(raw_tmp / "companion")
                main_chat = store.create()
                companion_state.update_companion_state({"chat_id": main_chat, "name": "小缪"})
                side_chat = store.create()
                store.set_title(side_chat, "SQLite 调优实战")

                store.append(
                    main_chat,
                    {
                        "event": "user_message",
                        "chat_id": main_chat,
                        "turn_id": "t-main-1",
                        "text": "帮我总结京都红叶旅行路线",
                        "created_at_ms": 1700000001000,
                    },
                )
                store.append(
                    main_chat,
                    {
                        "event": "message",
                        "chat_id": main_chat,
                        "turn_id": "t-main-1",
                        "text": (
                            "推荐上午去清水寺，下午去岚山喝手冲咖啡。\n\n"
                            "```card\n{\"type\":\"buttons\",\"items\":[]}\n```\n\n"
                            "预订链接：https://booking.example.com/kyoto?api_key=LeakSecret888&day=1"
                        ),
                        "created_at_ms": 1700000002000,
                    },
                )
                store.append(
                    side_chat,
                    {
                        "event": "message",
                        "chat_id": side_chat,
                        "turn_id": "t-side-1",
                        "text": "开启 `PRAGMA journal_mode=WAL` 与 `busy_timeout=5000` 可显著降低锁冲突。",
                        "source": {"kind": "helper", "label": "数据库专家"},
                        "created_at_ms": 1700000005000,
                    },
                )

                # 1) Toggle ON with store enrichment, card stripping, and URL secret scrubbing
                r1 = bookmarks.change_bookmark(
                    {
                        "action": "toggle",
                        "chat_id": main_chat,
                        "turn_id": "t-main-1",
                        "role": "assistant",
                        "note": "秋日旅行备忘 https://note.example.com/?token=NoteSecret777",
                        "tags": ["旅行", "京都"],
                    },
                    store=store,
                )
                self.assertTrue(r1["bookmarked"])
                item1 = r1["item"]
                self.assertIsNotNone(item1)
                self.assertEqual(item1["chat_title"], "主要聊天")
                self.assertEqual(item1["speaker"], "小缪")
                self.assertEqual(item1["key"], f"websocket:{main_chat}")
                self.assertEqual(item1["message_at_ms"], 1700000002000)
                self.assertTrue(item1["chat_exists"])
                self.assertNotIn("```card", item1["text"])
                self.assertNotIn("LeakSecret888", item1["text"])
                self.assertIn("[REDACTED]", item1["text"])
                self.assertNotIn("NoteSecret777", item1["note"])

                # Same turn_id with role='user' is stored independently via UNIQUE(chat_id, turn_id, role)
                r_user = bookmarks.change_bookmark(
                    {"action": "add", "chat_id": f"websocket:{main_chat}", "turn_id": "t-main-1", "role": "user"},
                    store=store,
                )
                self.assertTrue(r_user["bookmarked"])
                self.assertEqual(r_user["count"], 2)

                # Add side chat message
                r2 = bookmarks.change_bookmark(
                    {
                        "action": "add",
                        "chat_id": side_chat,
                        "turn_id": "t-side-1",
                        "role": "reply",
                        "tags": ["架构", "SQLite"],
                    },
                    store=store,
                )
                self.assertEqual(r2["item"]["chat_title"], "SQLite 调优实战")
                self.assertEqual(r2["item"]["speaker"], "数据库专家")
                self.assertEqual(r2["count"], 3)

                # Verify WAL mode on disk
                conn = sqlite3.connect(str(raw_tmp / "bookmarks.db"))
                try:
                    self.assertEqual(str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower(), "wal")
                finally:
                    conn.close()

                # 2) Hybrid FTS5 + CJK LIKE search & tag/chat_id filters
                self.assertEqual(bookmarks.list_bookmarks(query="京都", store=store)["count"], 2)
                self.assertEqual(bookmarks.list_bookmarks(query="红叶", store=store)["count"], 1)
                self.assertEqual(bookmarks.list_bookmarks(query="手冲咖啡", store=store)["count"], 1)
                self.assertEqual(bookmarks.list_bookmarks(query="busy_timeout", store=store)["count"], 1)
                self.assertEqual(bookmarks.list_bookmarks(query="秋日旅行备忘", store=store)["count"], 1)
                self.assertEqual(bookmarks.list_bookmarks(tag="SQLite", store=store)["count"], 1)
                self.assertEqual(bookmarks.list_bookmarks(chat_id=side_chat, store=store)["count"], 1)

                # 3) Update note & tags syncs FTS5 immediately
                upd = bookmarks.change_bookmark(
                    {
                        "action": "update",
                        "id": r2["item"]["id"],
                        "note": "生产环境必配参数Checklist",
                        "tags": ["数据库", "线上规范"],
                    },
                    store=store,
                )
                self.assertEqual(upd["item"]["note"], "生产环境必配参数Checklist")
                self.assertEqual(upd["item"]["tags"], ["数据库", "线上规范"])
                self.assertEqual(bookmarks.list_bookmarks(query="必配参数Checklist", store=store)["count"], 1)
                self.assertEqual(bookmarks.list_bookmarks(tag="SQLite", store=store)["count"], 0)

                # 4) Deleting source chat flips `chat_exists` to False while preserving snapshot & allowing toggle-off!
                store.delete(side_chat)
                after_del_chat = bookmarks.list_bookmarks(chat_id=side_chat, store=store)
                self.assertEqual(after_del_chat["count"], 1)
                self.assertFalse(after_del_chat["bookmarks"][0]["chat_exists"])
                self.assertIn("busy_timeout", after_del_chat["bookmarks"][0]["text"])

                toggled_off = bookmarks.change_bookmark(
                    {"action": "toggle", "chat_id": side_chat, "turn_id": "t-side-1", "role": "assistant"},
                    store=store,
                )
                self.assertFalse(toggled_off["bookmarked"])
                self.assertIsNone(toggled_off["item"])
                self.assertEqual(bookmarks.list_bookmarks(chat_id=side_chat, store=store)["count"], 0)

                # 5) Remove by id and by (chat_id, turn_id, role), and 404-ready ValueError when missing
                rem1 = bookmarks.change_bookmark({"action": "remove", "id": item1["id"]}, store=store)
                self.assertFalse(rem1["bookmarked"])
                rem2 = bookmarks.change_bookmark(
                    {"action": "remove", "chat_id": main_chat, "turn_id": "t-main-1", "role": "user"},
                    store=store,
                )
                self.assertEqual(rem2["count"], 0)
                with self.assertRaises(ValueError):
                    bookmarks.change_bookmark({"action": "remove", "id": item1["id"]}, store=store)

                # 6) Concurrent writes across threads + unicode61 fallback verification
                def _worker(idx: int) -> None:
                    bookmarks.add_bookmark(
                        chat_id="concurrent-chat",
                        turn_id=f"turn-{idx}",
                        role="assistant",
                        text=f"并发写入测试条目 {idx} Keyword_{idx}",
                        chat_title="并发会话",
                    )

                with ThreadPoolExecutor(max_workers=4) as pool:
                    futs = [pool.submit(contextvars.copy_context().run, _worker, idx) for idx in range(12)]
                    for fut in futs:
                        fut.result()
                self.assertEqual(bookmarks.list_bookmarks(chat_id="concurrent-chat")["count"], 12)
        finally:
            # Must succeed cleanly on Windows without PermissionError (proves zero leaked SQLite file handles!)
            shutil.rmtree(raw_tmp)

        # Verify unicode61 fallback works identically for CJK & ASCII queries
        with tempfile.TemporaryDirectory() as tmp_u61, muse_home_override(tmp_u61):
            def _force_u61(conn: sqlite3.Connection) -> str:
                conn.execute(
                    "CREATE VIRTUAL TABLE IF NOT EXISTS bookmarks_fts "
                    "USING fts5(chat_title, speaker, content, note, tags_text, tokenize='unicode61')"
                )
                return "unicode61"

            with mock.patch.object(bookmarks, "_ensure_fts_table", side_effect=_force_u61):
                bookmarks.add_bookmark(
                    chat_id="c-u61",
                    turn_id="t1",
                    role="assistant",
                    text="降级分词器手冲咖啡与 AsyncEngine 检索测试",
                    note="重要架构结论",
                )
                self.assertEqual(bookmarks.list_bookmarks(query="手冲咖啡")["count"], 1)
                self.assertEqual(bookmarks.list_bookmarks(query="AsyncEngine")["count"], 1)
                self.assertEqual(bookmarks.list_bookmarks(query="重要架构")["count"], 1)


class Wave4ServerEndpointsAndMutationsTest(unittest.TestCase):
    def setUp(self) -> None:
        import importlib

        pkg = _companion_pkg()
        auth_mod = importlib.import_module(f"{pkg}.auth")
        devices_mod = importlib.import_module(f"{pkg}.devices")
        media_mod = importlib.import_module(f"{pkg}.media")
        self.server_mod = importlib.import_module(f"{pkg}.server")
        self.state_mod = importlib.import_module(f"{pkg}.modules.companion_state")

        self.folder = temp_dir("w4-server-e2e-")
        self.adapter = SimpleNamespace(
            tokens=auth_mod.TokenIssuer("w4-secret"),
            devices=devices_mod.Devices(self.folder),
            media=media_mod.MediaStore(self.folder),
            store=chat_store(self.folder),
            web_dist=self.folder / "no-dist",
            socket_devices={},
            _turns={},
            attach=lambda *a: None,
            detach_all=lambda *a: None,
        )
        self.api_token = self.adapter.tokens.issue("dev-w4", purpose="api")
        self.ws_token = self.adapter.tokens.issue("dev-w4", purpose="ws")
        self.app = self.server_mod.build_app(self.adapter)

    @staticmethod
    def _ws_call(ws, action: str, payload: dict, req_id: str) -> dict:
        ws.send_json({"type": "webui_request", "request_id": req_id, "action": action, "payload": payload})
        while True:
            frame = ws.receive_json()
            if frame.get("event") == "webui_response" and frame.get("request_id") == req_id:
                return frame

    def test_server_knowledge_url_list_collection_creation_versions_and_bookmarks_api(self) -> None:
        html_page = (
            "<html><head><title>Server URL Page</title></head>"
            "<body><h1>Gateway</h1><p>ServerUrlKeyword99 documentation.</p></body></html>"
        )
        transport = httpx.MockTransport(
            lambda req: httpx.Response(200, headers={"content-type": "text/html; charset=utf-8"}, text=html_page)
        )
        orig_client = httpx.Client

        def patched_client(*args, **kwargs):
            kwargs["transport"] = transport
            return orig_client(*args, **kwargs)

        raw_home = Path(tempfile.mkdtemp(prefix="w4-srv-home-"))
        try:
            with muse_home_override(raw_home), mock.patch("httpx.Client", side_effect=patched_client):
                main_cid = self.adapter.store.create()
                self.state_mod.update_companion_state({"chat_id": main_cid, "name": "伴侣"})
                self.adapter.store.append(
                    main_cid,
                    {
                        "event": "message",
                        "chat_id": main_cid,
                        "turn_id": "turn-42",
                        "text": "这是一段值得跨会话收藏的核心架构建议。",
                        "created_at_ms": 1700000099000,
                    },
                )

                headers = {"Authorization": f"Bearer {self.api_token}"}
                with TestClient(self.app, client=("127.0.0.1", 51234), base_url="http://127.0.0.1:8766") as client:
                    # 1) Bookmarks HTTP auth check
                    self.assertEqual(client.get("/api/webui/companion/bookmarks").status_code, 401)
                    init_bm = client.get("/api/webui/companion/bookmarks", headers=headers)
                    self.assertEqual(init_bm.status_code, 200)
                    self.assertEqual(init_bm.json(), {"bookmarks": [], "tags": [], "count": 0})

                    # 2) Knowledge upload with `list_collection` filter (multipart & query param)
                    up_a = client.post(
                        "/api/webui/companion/knowledge/upload?filename=a.md&collection=Alpha",
                        content="# Alpha\n\nAlphaGroupDoc".encode("utf-8"),
                        headers=headers,
                    )
                    self.assertEqual(up_a.status_code, 200)
                    up_b = client.post(
                        "/api/webui/companion/knowledge/upload",
                        files={"file": ("b.md", "# Beta\n\nBetaGroupDoc".encode("utf-8"), "text/markdown")},
                        data={"collection": "Beta", "list_collection": "Alpha"},
                        headers=headers,
                    )
                    self.assertEqual(up_b.status_code, 200)
                    up_b_json = up_b.json()
                    self.assertEqual(up_b_json["added"]["collection"], "Beta")
                    # Filtered list only returns Alpha documents while preserving global collections!
                    self.assertEqual([d["collection"] for d in up_b_json["documents"]], ["Alpha"])
                    self.assertEqual(set(up_b_json["collections"]), {"Alpha", "Beta"})

                    with client.websocket_connect(f"/ws?token={self.ws_token}") as ws:
                        self.assertEqual(ws.receive_json()["event"], "ready")

                        # 3) WS `companion.knowledge.change` -> `ingest_url` & `import_url` with `list_collection`
                        ing = self._ws_call(
                            ws,
                            "companion.knowledge.change",
                            {
                                "action": "ingest_url",
                                "url": "https://93.184.216.34/docs/gateway",
                                "collection": "Beta",
                                "list_collection": "Beta",
                            },
                            "kb-url-1",
                        )
                        self.assertTrue(ing["ok"], ing)
                        self.assertEqual(ing["result"]["added"]["origin"], "url")
                        self.assertEqual(ing["result"]["added"]["title"], "Server URL Page")
                        self.assertEqual(ing["result"]["added"]["source_ref"], "https://93.184.216.34/docs/gateway")
                        self.assertTrue(all(d["collection"] == "Beta" for d in ing["result"]["documents"]))

                        bad_url = self._ws_call(
                            ws,
                            "companion.knowledge.change",
                            {"action": "import_url", "url": "http://127.0.0.1:8766/webui/bootstrap"},
                            "kb-url-ssrf",
                        )
                        self.assertFalse(bad_url["ok"])
                        self.assertEqual(bad_url["error"]["status"], 400)

                        # 4) WS `companion.creations.versions` -> `list` (default), `read`, `restore`
                        saved_v1 = self._ws_call(
                            ws,
                            "companion.creations.save",
                            {"title": "部署手册", "content": "Deploy Version 1", "fmt": "md"},
                            "cr-s1",
                        )
                        self.assertTrue(saved_v1["ok"], saved_v1)
                        cid = saved_v1["result"]["saved_id"]

                        self._ws_call(
                            ws,
                            "companion.creations.save",
                            {"id": cid, "title": "部署手册", "content": "Deploy Version 2", "fmt": "md"},
                            "cr-s2",
                        )
                        v_list = self._ws_call(ws, "companion.creations.versions", {"id": cid}, "cr-vl")
                        self.assertTrue(v_list["ok"], v_list)
                        self.assertEqual(v_list["result"]["current_content"], "Deploy Version 2")
                        self.assertEqual(len(v_list["result"]["versions"]), 1)
                        vid_1 = v_list["result"]["versions"][0]["version_id"]

                        v_read = self._ws_call(
                            ws,
                            "companion.creations.versions",
                            {"id": cid, "action": "read", "version_id": vid_1},
                            "cr-vr",
                        )
                        self.assertTrue(v_read["ok"], v_read)
                        self.assertEqual(v_read["result"]["content"], "Deploy Version 1")
                        self.assertEqual(v_read["result"]["current_content"], "Deploy Version 2")

                        v_rest = self._ws_call(
                            ws,
                            "companion.creations.versions",
                            {"id": cid, "action": "restore", "version_id": vid_1},
                            "cr-vrest",
                        )
                        self.assertTrue(v_rest["ok"], v_rest)
                        self.assertEqual(v_rest["result"]["restored_id"], cid)
                        self.assertEqual(v_rest["result"]["content"], "Deploy Version 1")
                        self.assertEqual(len(v_rest["result"]["versions"]), 2)
                        self.assertTrue(any(it["id"] == cid for it in v_rest["result"]["items"]))

                        v_404 = self._ws_call(
                            ws,
                            "companion.creations.versions",
                            {"id": cid, "action": "read", "version_id": "missing.md"},
                            "cr-v404",
                        )
                        self.assertFalse(v_404["ok"])
                        self.assertEqual(v_404["error"]["status"], 404)

                        # 5) WS `companion.bookmarks.change` + HTTP `GET /api/webui/companion/bookmarks`
                        bm_tog = self._ws_call(
                            ws,
                            "companion.bookmarks.change",
                            {
                                "action": "toggle",
                                "chat_id": main_cid,
                                "turn_id": "turn-42",
                                "role": "assistant",
                                "note": "关键架构",
                                "tags": ["精选", "后端"],
                            },
                            "bm-1",
                        )
                        self.assertTrue(bm_tog["ok"], bm_tog)
                        self.assertTrue(bm_tog["result"]["bookmarked"])
                        bm_id = bm_tog["result"]["item"]["id"]
                        self.assertEqual(bm_tog["result"]["item"]["text"], "这是一段值得跨会话收藏的核心架构建议。")
                        self.assertEqual(bm_tog["result"]["item"]["key"], f"websocket:{main_cid}")

                        http_q = client.get(
                            f"/api/webui/companion/bookmarks?q=%E6%A0%B8%E5%BF%83%E6%9E%B6%E6%9E%84&chat_id={main_cid}&tag=%E7%B2%BE%E9%80%89&limit=10",
                            headers=headers,
                        )
                        self.assertEqual(http_q.status_code, 200)
                        q_body = http_q.json()
                        self.assertEqual(q_body["count"], 1)
                        self.assertEqual(q_body["bookmarks"][0]["id"], bm_id)
                        self.assertTrue(q_body["bookmarks"][0]["chat_exists"])

                        bm_upd = self._ws_call(
                            ws,
                            "companion.bookmarks.change",
                            {"action": "update", "id": bm_id, "note": "已审阅备注", "tags": ["归档"]},
                            "bm-2",
                        )
                        self.assertTrue(bm_upd["ok"], bm_upd)
                        self.assertEqual(bm_upd["result"]["item"]["note"], "已审阅备注")

                        bm_rem = self._ws_call(
                            ws,
                            "companion.bookmarks.change",
                            {"action": "remove", "id": bm_id},
                            "bm-3",
                        )
                        self.assertTrue(bm_rem["ok"], bm_rem)
                        self.assertFalse(bm_rem["result"]["bookmarked"])
                        self.assertEqual(bm_rem["result"]["count"], 0)
        finally:
            shutil.rmtree(raw_home)


if __name__ == "__main__":
    unittest.main()
