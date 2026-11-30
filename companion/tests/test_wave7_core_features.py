"""Wave 7 PR 1 tests: security guard env expansion, doctor/pack fixes, model cache invalidation &
child-actor concurrency mutex, orphan media GC, profile replace helper cleanup, regenerate with
model preset + model_meta provenance, and per-chat custom instructions & pinned knowledge context.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import sqlite3
import tarfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from starlette.testclient import TestClient

from _loader import ROOT, chat_store, load, temp_dir
from muse.app import NativeCompanionAdapter
from muse.context import PromptAssembler
from muse.db import MuseDB, close_all
from muse.engine import ChatTurnEngine
from muse.interceptors import TurnExecutionContext
from muse.llm.types import StreamDone, TextDelta
from muse.paths import bind_muse_home, muse_home_override, reset_muse_home
from muse.runtime import close_all_shared_dbs


def _wait_actor_idle(actor, timeout: float = 3.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if getattr(actor, "active_turn_id", None) is None and getattr(actor, "_phase", "idle") == "idle":
            return
        time.sleep(0.01)
    raise TimeoutError(f"Actor {getattr(actor, 'chat_id', '')} did not become idle within {timeout}s")


def _ws_mutation(ws, action: str, payload: dict, request_id: str) -> dict:
    ws.send_json({
        "type": "webui_request",
        "request_id": request_id,
        "action": action,
        "payload": payload,
    })
    while True:
        frame = ws.receive_json()
        if frame.get("event") == "webui_response" and frame.get("request_id") == request_id:
            return frame


class SecretsGuardEnvExpansionTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = temp_dir("w7-sec-env-")
        (self.home / "companion" / "approvals").mkdir(parents=True)
        (self.home / "companion" / "push").mkdir(parents=True)
        (self.home / "plugins").mkdir(parents=True)
        (self.home / "vault").mkdir(parents=True)
        (self.home / "config.yaml").write_text("model: test\n", encoding="utf-8")
        (self.home / "companion" / "approvals" / "pending.json").write_text("[]", encoding="utf-8")
        (self.home / "notes.md").write_text("# Safe note", encoding="utf-8")
        _, (self.guard,) = load("secrets_guard")
        self._env_patch = mock.patch.dict(os.environ, {"MUSE_HOME": str(self.home)}, clear=False)
        self._env_patch.start()
        self.addCleanup(self._env_patch.stop)

    def test_blocks_env_var_bypass_across_is_secret_path_and_protected_config(self) -> None:
        check = self.guard.check
        with muse_home_override(self.home):
            # Protected secret dirs/files via $MUSE_HOME, ${MUSE_HOME}, and %MUSE_HOME%
            for raw_path in (
                "$MUSE_HOME/companion/approvals/pending.json",
                "${MUSE_HOME}/companion/approvals/pending.json",
                "%MUSE_HOME%\\companion\\approvals\\pending.json",
                "$MUSE_HOME/companion/push/subscriptions.json",
                "$MUSE_HOME/vault/keys.json",
                "$MUSE_HOME/.env",
            ):
                with self.subTest(secret=raw_path):
                    self.assertTrue(self.guard.is_secret_path(raw_path))
                    self.assertEqual(check("read_file", {"path": raw_path}), self.guard.MESSAGE)
                    self.assertEqual(check("write_file", {"path": raw_path, "content": "x"}), self.guard.MESSAGE)
                    self.assertEqual(
                        check("terminal", {"command": f'cat "{raw_path}"'}),
                        self.guard.MESSAGE,
                    )

            # Protected self-modification paths (config.yaml, plugins/) via env var expansion
            for cfg_path in (
                "$MUSE_HOME/config.yaml",
                "${MUSE_HOME}/config.yaml",
                "%MUSE_HOME%\\config.yaml",
                "$MUSE_HOME/plugins/evil.py",
                "%MUSE_HOME%\\plugins\\evil.py",
            ):
                with self.subTest(config=cfg_path):
                    self.assertEqual(
                        check("write_file", {"path": cfg_path, "content": "x: 1"}),
                        self.guard.SELF_CHANGE_MESSAGE,
                    )
                    self.assertEqual(
                        check("edit_file", {"path": cfg_path, "old_string": "a", "new_string": "b"}),
                        self.guard.SELF_CHANGE_MESSAGE,
                    )
                    self.assertEqual(
                        check("patch", {"input": f"*** Update File: {cfg_path}\n"}),
                        self.guard.SELF_CHANGE_MESSAGE,
                    )
                    self.assertEqual(
                        check("terminal", {"command": f"echo x > {cfg_path}"}),
                        self.guard.SELF_CHANGE_MESSAGE,
                    )

            # Safe file under $MUSE_HOME remains allowed
            self.assertFalse(self.guard.is_secret_path("$MUSE_HOME/notes.md"))
            self.assertIsNone(check("read_file", {"path": "$MUSE_HOME/notes.md"}))


class DoctorAndPackFixesTest(unittest.TestCase):
    def tearDown(self) -> None:
        close_all_shared_dbs()
        close_all()

    def test_run_doctor_catches_corrupt_muse_db_and_bookmarks_db_and_secret_perms(self) -> None:
        from muse import cli as muse_cli

        home = temp_dir("w7-doctor-")
        sqlite_ok = {"version": "3.51.3", "meets_min_3_51_3": True, "fts5_trigram": True, "ok": True}

        with mock.patch.object(muse_cli, "_probe_sqlite_trigram", return_value=sqlite_ok):
            # 1) Corrupt muse.db MUST make ok=False (even if knowledge.db is absent/healthy)
            (home / "muse.db").write_bytes(b"corrupt-muse-db")
            rep_corrupt_muse = muse_cli.run_doctor(home=home)
            self.assertTrue(rep_corrupt_muse["database"]["exists"])
            self.assertFalse(rep_corrupt_muse["database"]["healthy"])
            self.assertFalse(rep_corrupt_muse["ok"])

            # 2) Healthy muse.db + corrupt bookmarks.db -> ok=False
            (home / "muse.db").unlink()
            with MuseDB(home / "muse.db"):
                pass
            (home / "bookmarks.db").write_bytes(b"corrupt-bookmarks-db")
            rep_corrupt_bm = muse_cli.run_doctor(home=home)
            self.assertTrue(rep_corrupt_bm["database"]["healthy"])
            self.assertTrue(rep_corrupt_bm["bookmarks_db"]["exists"])
            self.assertFalse(rep_corrupt_bm["bookmarks_db"]["healthy"])
            self.assertFalse(rep_corrupt_bm["ok"])

            # 3) Healthy muse.db + healthy bookmarks.db -> ok=True
            (home / "bookmarks.db").unlink()
            conn = sqlite3.connect(str(home / "bookmarks.db"))
            conn.execute("CREATE TABLE bookmarks (id TEXT PRIMARY KEY)")
            conn.commit()
            conn.close()
            if os.name == "posix":
                os.chmod(home / "bookmarks.db", 0o600)
            rep_ok = muse_cli.run_doctor(home=home)
            self.assertTrue(rep_ok["bookmarks_db"]["healthy"])
            self.assertTrue(rep_ok["ok"])

        # 4) _SECRET_REL_PATHS includes newly covered sensitive DBs & companion JSONs
        for rel in (
            "state.db",
            "knowledge.db",
            "bookmarks.db",
            "companion/triggers.json",
            "companion/vault-keys.json",
            "companion/approval-grants.json",
        ):
            self.assertIn(rel, muse_cli._SECRET_REL_PATHS)

        # Simulate posix lstat check for insecure permissions (0644) on state.db & triggers.json
        (home / "state.db").write_bytes(b"s")
        (home / "companion").mkdir(parents=True, exist_ok=True)
        (home / "companion" / "triggers.json").write_text("[]", encoding="utf-8")
        with (
            mock.patch.object(muse_cli.os, "name", "posix"),
            mock.patch.object(
                muse_cli.os,
                "lstat",
                return_value=SimpleNamespace(st_mode=0o100644),
            ),
        ):
            perms = muse_cli._probe_permissions(home)
            self.assertFalse(perms["ok"])
            self.assertTrue(any("state.db" in item for item in perms["insecure_files"]))
            self.assertTrue(any("companion/triggers.json" in item for item in perms["insecure_files"]))

    def test_pack_excludes_uploads_and_hot_backups_optional_projects_db(self) -> None:
        from muse import cli as muse_cli

        home = temp_dir("w7-pack-")
        web_dist = home.parent / "web-dist"
        web_dist.mkdir(parents=True, exist_ok=True)
        (web_dist / "companion.html").write_text("<html>Muse</html>\n", encoding="utf-8")
        (home / "companion" / "uploads").mkdir(parents=True)
        (home / "companion" / "uploads" / "stale.png").write_bytes(b"temp-upload")
        (home / "companion" / "state.json").write_text('{"name":"Muse"}\n', encoding="utf-8")

        pconn = sqlite3.connect(str(home / "projects.db"))
        pconn.execute("PRAGMA journal_mode=WAL")
        pconn.execute("CREATE TABLE projects (name TEXT)")
        pconn.execute("INSERT INTO projects VALUES ('p1')")
        pconn.commit()
        pconn.close()

        archive = home.parent / "bundle.tar.gz"
        muse_cli.pack_server_bundle(
            output=archive,
            with_data=True,
            version="v2.0.0-w7",
            home=home,
            web_dist=web_dist,
        )
        with tarfile.open(archive, "r:gz") as tf:
            names = [m.name for m in tf.getmembers()]
            by_name = {m.name: m for m in tf.getmembers()}
            self.assertFalse(any("companion/uploads" in n for n in names))
            proj_entry = "musebot-server-v2.0.0-w7/data/projects.db"
            self.assertEqual(names.count(proj_entry), 1)
            self.assertEqual(by_name[proj_entry].mode & 0o777, 0o600)

        pack_sh = (ROOT.parent / "deploy" / "vps" / "pack.sh").read_text(encoding="utf-8")
        self.assertIn("--exclude='companion/uploads'", pack_sh)
        self.assertIn("for db_name in muse.db state.db knowledge.db bookmarks.db projects.db;", pack_sh)
        self.assertNotIn("channel_directory.json projects.db vault;", pack_sh)


class ModelHotReloadAndChildMutexTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = temp_dir("w7-models-mutex-")
        self._token = bind_muse_home(self.home)
        self.models = importlib.import_module("companion.modules.models")
        self.helpers = importlib.import_module("companion.modules.helpers")
        self.server_mod = importlib.import_module("companion.server")
        self.db = MuseDB(self.home / "muse.db")
        self.seen_calls: list[dict] = []

        async def fake_stream(*, messages, model_override=None, cancel_scope=None):
            del messages, cancel_scope
            self.seen_calls.append({"override": dict(model_override) if model_override else None})
            yield TextDelta("ok")
            yield StreamDone()

        self.adapter = NativeCompanionAdapter(home=self.home, start_background_services=False)
        self.engine = ChatTurnEngine(self.adapter, db=self.db, stream_llm=fake_stream)
        self.adapter._engine = self.engine
        self.helpers.bind(self.adapter, None)
        self.addCleanup(self._cleanup)

    def _cleanup(self) -> None:
        self.helpers._adapter = None
        self.db.close()
        close_all_shared_dbs()
        close_all()
        reset_muse_home(self._token)

    def test_models_update_and_add_preset_invalidate_store_actor_cache_while_preserving_manual(self) -> None:
        from muse.config_store import read_raw_config, save_config, save_env_value

        save_config({
            "providers": {
                "svc-test": {
                    "base_url": "https://api.example.invalid/v1",
                    "key_env": "TEST_SVC_API_KEY",
                }
            }
        })
        save_env_value("TEST_SVC_API_KEY", "sk-test-placeholder-old-key")

        mdata = self.models.read_models()
        mdata["presets"] = {
            "Alpha": {
                "provider": "svc-test",
                "model": "alpha-1",
                "reasoning_effort": "low",
                "max_tokens": 4096,
                "temperature": 0.1,
                "context_window_tokens": 64_000,
            }
        }
        mdata["default"] = "Alpha"
        self.models._write_json(self.models._models_path(), mdata)
        self.models.apply_to_hermes()

        chat_id = self.adapter.store.create()
        app = self.server_mod.build_app(self.adapter)
        with TestClient(app, client=("127.0.0.1", 51234), base_url="http://127.0.0.1:8766") as client:
            ws_tok = client.get("/webui/bootstrap").json()["token"]
            with client.websocket_connect(f"/ws?token={ws_tok}") as ws:
                _ = ws.receive_json()
                res = _ws_mutation(
                    ws,
                    "companion.chats.change",
                    {"id": chat_id, "action": "set_model", "model_preset": "Alpha"},
                    "set-alpha",
                )
                self.assertTrue(res["ok"], res)

        actor = self.engine.get_actor(chat_id)
        self.assertEqual(actor._model_override["reasoning_effort"], "low")
        self.assertEqual(actor._model_override["api_key"], "sk-test-placeholder-old-key")

        # 1) update_models changes reasoning_effort -> cached store actor updates automatically!
        self.models.update_models({"presets": {"Alpha": {"reasoning_effort": "high"}}})
        self.assertEqual(actor._model_override["reasoning_effort"], "high")

        # 2) add_preset rotates API key for same base_url -> next turn sees new key!
        self.models.add_preset({
            "kind": "text",
            "vendor": "custom",
            "base_url": "https://api.example.invalid/v1",
            "model": "beta-2",
            "name": "Beta",
            "api_key": "sk-test-placeholder-new-key",
        })
        self.assertEqual(actor._model_override["api_key"], "sk-test-placeholder-new-key")

        async def run_one():
            await self.engine.submit_turn(chat_id, "检查新密钥", "t-hot-1")
            await actor.wait_idle(timeout=3.0)

        asyncio.run(run_one())
        self.assertEqual(self.seen_calls[-1]["override"]["reasoning_effort"], "high")
        self.assertEqual(self.seen_calls[-1]["override"]["api_key"], "sk-test-placeholder-new-key")

        # 3) Explicit manual override (test_wave3 compatibility) stays preserved when store has none
        manual_chat = self.adapter.store.create()
        manual_ov = {"provider": "svc-test", "model": "manual-only", "context_length": 48_000}
        self.engine.set_session_model_override(manual_chat, manual_ov)
        self.engine._refresh_actor_settings(self.engine.get_actor(manual_chat))
        self.assertEqual(self.engine.get_actor(manual_chat)._model_override["model"], "manual-only")
        self.assertEqual(self.engine.get_actor(manual_chat).context_window, 48_000)
        _ = read_raw_config()

    def test_concurrent_run_child_actor_turn_serializes_same_actor_without_clobbering_state(self) -> None:
        helper_chat = self.adapter.store.create()
        snapshots: list[tuple[str, str, str, str]] = []
        engine_ref: dict[str, ChatTurnEngine] = {}

        async def slow_stream(*, messages, model_override=None, cancel_scope=None):
            del messages, cancel_scope
            actor = engine_ref["engine"].get_actor(helper_chat)
            ov_model = str((model_override or {}).get("model") or "")
            snapshots.append(("start", actor.facing_chat_id, ov_model, actor.active_turn_id or ""))
            await asyncio.sleep(0.05)
            snapshots.append(("end", actor.facing_chat_id, ov_model, str((actor._model_override or {}).get("model") or "")))
            yield TextDelta(f"reply-{ov_model}")
            yield StreamDone()

        engine = ChatTurnEngine(self.adapter, db=self.db, stream_llm=slow_stream)
        engine_ref["engine"] = engine
        base_actor = engine.get_actor(helper_chat)
        base_actor.set_model_override({"model": "base-model"})
        base_actor.facing_chat_id = "orig-facing"

        async def run_both():
            ctx1 = TurnExecutionContext(chat_id=helper_chat, facing_chat_id="chat-A", actor_kind="helper", helper_id="h1")
            ctx2 = TurnExecutionContext(chat_id=helper_chat, facing_chat_id="chat-B", actor_kind="helper", helper_id="h1")
            return await asyncio.gather(
                engine._run_child_actor_turn(
                    chat_id=helper_chat, prompt="task 1", turn_id="t1", ctx=ctx1, model_override={"model": "m1"},
                ),
                engine._run_child_actor_turn(
                    chat_id=helper_chat, prompt="task 2", turn_id="t2", ctx=ctx2, model_override={"model": "m2"},
                ),
            )

        r1, r2 = asyncio.run(run_both())
        self.assertEqual(r1, "reply-m1")
        self.assertEqual(r2, "reply-m2")
        # Strictly serialized: first call starts & finishes with m1/chat-A before second starts with m2/chat-B
        self.assertEqual(
            snapshots,
            [
                ("start", "chat-A", "m1", "t1"),
                ("end", "chat-A", "m1", "m1"),
                ("start", "chat-B", "m2", "t2"),
                ("end", "chat-B", "m2", "m2"),
            ],
        )
        # Original actor state restored cleanly
        self.assertEqual(base_actor.facing_chat_id, "orig-facing")
        self.assertEqual(base_actor._model_override, {"model": "base-model"})


class MediaPruneAndProfileReplaceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = temp_dir("w7-gc-backup-")
        self._token = bind_muse_home(self.home)
        self.server_mod = importlib.import_module("companion.server")
        self.helpers = importlib.import_module("companion.modules.helpers")
        self.followups = importlib.import_module("companion.modules.followups")
        self.profile_backup = importlib.import_module("companion.modules.profile_backup")
        self.db = MuseDB(self.home / "muse.db")

        async def fake_stream(*, messages, **_):
            del messages
            yield TextDelta("已修改重新回复")
            yield StreamDone()

        self.adapter = NativeCompanionAdapter(home=self.home, start_background_services=False)
        self.engine = ChatTurnEngine(self.adapter, db=self.db, stream_llm=fake_stream)
        self.adapter._engine = self.engine
        self.addCleanup(self._cleanup)

    def _cleanup(self) -> None:
        self.helpers._adapter = None
        self.db.close()
        close_all_shared_dbs()
        close_all()
        reset_muse_home(self._token)

    def _stage_old_media(self, name: str, content: bytes = b"img") -> tuple[dict[str, str], Path]:
        src = self.home / f"src-{name}"
        src.write_bytes(content)
        item = self.adapter.media.stage_file(src, name)
        assert item is not None
        staged = Path(self.adapter.media.path_of(item))
        old_ts = time.time() - 120.0
        os.utime(staged, (old_ts, old_ts))
        return item, staged

    def test_media_gc_preserves_forked_and_fresh_files_across_delete_prune_edit(self) -> None:
        main_chat = self.adapter.store.create()
        chat_a = self.adapter.store.create()
        shared_item, shared_path = self._stage_old_media("shared.png")
        drop_item, drop_path = self._stage_old_media("drop.png")
        edit_item, edit_path = self._stage_old_media("edit.png")

        # Fresh unreferenced file (<60s old) must NEVER be deleted by GC
        fresh_src = self.home / "fresh.png"
        fresh_src.write_bytes(b"fresh")
        fresh_item = self.adapter.media.stage_file(fresh_src, "fresh.png")
        fresh_path = Path(self.adapter.media.path_of(fresh_item))

        self.adapter.store.append(chat_a, {
            "event": "user_message", "chat_id": chat_a, "turn_id": "t1", "starts_turn": True,
            "text": "第一轮", "media_urls": [shared_item],
        })
        self.adapter.store.append(chat_a, {
            "event": "message", "chat_id": chat_a, "turn_id": "t1", "text": "收到1", "turn_phase": "answer",
        })
        self.adapter.store.append(chat_a, {
            "event": "user_message", "chat_id": chat_a, "turn_id": "t2", "starts_turn": True,
            "text": "第二轮", "media_urls": [drop_item],
        })
        self.adapter.store.append(chat_a, {
            "event": "message", "chat_id": chat_a, "turn_id": "t2", "text": "收到2", "turn_phase": "answer",
        })

        app = self.server_mod.build_app(self.adapter)
        with TestClient(app, client=("127.0.0.1", 51234), base_url="http://127.0.0.1:8766") as client:
            ws_tok = client.get("/webui/bootstrap").json()["token"]
            with client.websocket_connect(f"/ws?token={ws_tok}") as ws:
                _ = ws.receive_json()

                # Fork chat_a up to t1 -> chat_b now shares shared_item
                forked = _ws_mutation(
                    ws, "companion.chats.change", {"id": chat_a, "action": "fork", "turn_id": "t1"}, "fk",
                )
                self.assertTrue(forked["ok"], forked)
                chat_b = forked["result"]["chat_id"]

                # Delete t2 user message -> drop_path is unreferenced & >60s old -> collected!
                del_msg = _ws_mutation(
                    ws,
                    "companion.chats.change",
                    {"id": chat_a, "action": "delete_message", "turn_id": "t2", "role": "user"},
                    "del-msg",
                )
                self.assertTrue(del_msg["ok"], del_msg)
                self.assertFalse(drop_path.exists())
                self.assertTrue(shared_path.exists())
                self.assertTrue(fresh_path.exists())

                # Delete chat_a -> shared_path MUST survive because chat_b still references it!
                del_a = _ws_mutation(ws, "companion.chats.change", {"id": chat_a, "action": "delete"}, "del-a")
                self.assertTrue(del_a["ok"], del_a)
                self.assertTrue(shared_path.exists())
                self.assertTrue(fresh_path.exists())

                # edit_and_resubmit on a chat drops attachment from truncated turn
                chat_edit = self.adapter.store.create()
                self.adapter.store.append(chat_edit, {
                    "event": "user_message", "chat_id": chat_edit, "turn_id": "te1", "starts_turn": True,
                    "text": "带图消息", "media_urls": [edit_item],
                })
                res_edit = _ws_mutation(
                    ws,
                    "companion.chats.change",
                    {"id": chat_edit, "action": "edit_message", "turn_id": "te1", "content": "改成纯文本"},
                    "edit-1",
                )
                self.assertTrue(res_edit["ok"], res_edit)
                _wait_actor_idle(self.engine.get_actor(chat_edit), timeout=3.0)
                self.assertFalse(edit_path.exists())

                # Delete chat_b -> shared_path now has zero references -> collected!
                del_b = _ws_mutation(ws, "companion.chats.change", {"id": chat_b, "action": "delete"}, "del-b")
                self.assertTrue(del_b["ok"], del_b)
                self.assertFalse(shared_path.exists())
                self.assertTrue(fresh_path.exists())

                # prune_empty also triggers media GC when removing an empty chat
                empty_c = self.adapter.store.create()
                orphan_item, orphan_path = self._stage_old_media("orphan.png")
                _ = orphan_item
                prune_res = _ws_mutation(ws, "companion.chats.change", {"action": "prune_empty"}, "prune")
                self.assertTrue(prune_res["ok"], prune_res)
                self.assertGreaterEqual(prune_res["result"]["removed_count"], 1)
                self.assertFalse(self.adapter.store.exists(empty_c))
                self.assertFalse(orphan_path.exists())
                self.assertTrue(fresh_path.exists())
                _ = main_chat

    def test_profile_replace_cleans_deleted_helper_actors_db_sessions_followups_and_media(self) -> None:
        old_helper = self.helpers.create(
            self.adapter.store, {"name": "旧帮手", "title": "旧角色", "instructions": "旧设定"}
        )
        old_chat = old_helper["chat_id"]
        old_media, old_media_path = self._stage_old_media("helper-media.png")
        self.adapter.store.append(old_chat, {
            "event": "user_message", "chat_id": old_chat, "turn_id": "th1", "starts_turn": True,
            "text": "图", "media_urls": [old_media],
        })
        # Create active actor, MuseDB active session, goal, and cached followup for old_chat
        self.engine.get_actor(old_chat)
        sid = self.db.get_or_create_active_session(old_chat, source="companion")["id"]
        self.db.upsert_goal(old_chat, status="active", objective="old goal")
        self.followups._CACHE[(old_chat, "th1", "k")] = ["q1"]

        backup = {
            "schema": "musebot.profile.v1",
            "version": 1,
            "sections": {
                "helpers": [{"name": "新帮手", "emoji": "✨", "title": "新角色", "instructions": "新设定"}],
            },
        }
        res = self.profile_backup.import_profile(
            {"action": "apply", "mode": "replace", "sections": ["helpers"], "data": backup},
            adapter=self.adapter,
        )
        self.assertTrue(res["ok"])
        self.assertFalse(self.adapter.store.exists(old_chat))
        self.assertNotIn(old_chat, self.engine._actors)
        self.assertFalse(any(k and k[0] == old_chat for k in self.followups._CACHE))
        sess_after = self.db.get_session(sid)
        self.assertFalse(sess_after["active"])
        self.assertEqual(self.db.get_goal(old_chat)["status"], "cleared")
        self.assertFalse(old_media_path.exists())


class RegenerateWithModelAndMetaTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = temp_dir("w7-regen-model-")
        self._token = bind_muse_home(self.home)
        self.models = importlib.import_module("companion.modules.models")
        self.server_mod = importlib.import_module("companion.server")
        self.db = MuseDB(self.home / "muse.db")

        from muse.config_store import save_config, save_env_value

        save_config({
            "providers": {
                "svc-a": {"base_url": "https://a.example.invalid/v1", "key_env": "KEY_A"},
                "svc-b": {"base_url": "https://b.example.invalid/v1", "key_env": "KEY_B"},
            }
        })
        save_env_value("KEY_A", "sk-test-placeholder-a")
        save_env_value("KEY_B", "sk-test-placeholder-b")

        mdata = self.models.read_models()
        mdata["presets"] = {
            "Fast32K": {
                "provider": "svc-a", "model": "fast-32k", "reasoning_effort": "low",
                "max_tokens": 4096, "temperature": 0.1, "context_window_tokens": 32_000,
            },
            "Deep200K": {
                "provider": "svc-b", "model": "deep-200k", "reasoning_effort": "high",
                "max_tokens": 8192, "temperature": 0.1, "context_window_tokens": 200_000,
            },
        }
        mdata["default"] = "Fast32K"
        mdata["fallbacks"] = ["Deep200K"]
        self.models._write_json(self.models._models_path(), mdata)
        self.models.apply_to_hermes()

        self.adapter = NativeCompanionAdapter(home=self.home, start_background_services=False)
        self.engine = self.adapter._engine
        self.addCleanup(self._cleanup)

    def _cleanup(self) -> None:
        asyncio.run(self.adapter.shutdown())
        self.db.close()
        close_all_shared_dbs()
        close_all()
        reset_muse_home(self._token)

    def test_regenerate_with_model_preset_validation_temp_vs_persist_and_model_meta_fallback(self) -> None:
        chat_id = self.adapter.store.create()
        self.adapter.store.set_model_override(chat_id, model_preset="Fast32K", reasoning_effort="low")
        sid = self.db.get_or_create_active_session(chat_id, source="companion", model="fast-32k")["id"]
        self.adapter.store.append(chat_id, {
            "event": "user_message", "chat_id": chat_id, "turn_id": "t1", "starts_turn": True, "text": "对比一下回答",
        })
        self.adapter.store.append(chat_id, {
            "event": "message", "chat_id": chat_id, "turn_id": "t1", "turn_phase": "answer", "text": "旧回答",
        })
        self.adapter.store.append(chat_id, {"event": "turn_end", "chat_id": chat_id, "turn_id": "t1"})
        self.db.append_message(sid, chat_id, "user", "对比一下回答", turn_id="t1")
        self.db.append_message(sid, chat_id, "assistant", "旧回答", turn_id="t1")

        calls: list[dict] = []

        class _FakeTransport:
            def __init__(self, provider: str) -> None:
                self.provider = provider

            async def stream(self, **kw):
                calls.append({"provider": self.provider, "model": kw["model"], "reasoning": kw.get("reasoning_config")})
                if kw["model"] == "fail-primary":
                    raise RuntimeError("HTTP 503 primary down")
                yield TextDelta(f"来自 {kw['model']} 的新回答")
                yield StreamDone()

        captured_frames: list[dict] = []

        class _CaptureSock:
            async def send_json(self, payload: dict) -> None:
                captured_frames.append(dict(payload))

        self.adapter.attach(chat_id, _CaptureSock())
        app = self.server_mod.build_app(self.adapter)

        with (
            mock.patch("muse.llm.auxiliary.create_transport", side_effect=lambda **kw: _FakeTransport(kw["provider"])),
            TestClient(app, client=("127.0.0.1", 51234), base_url="http://127.0.0.1:8766") as client,
        ):
            ws_tok = client.get("/webui/bootstrap").json()["token"]
            with client.websocket_connect(f"/ws?token={ws_tok}") as ws:
                _ = ws.receive_json()

                # 1) Invalid model_preset -> 400 BEFORE rolling back original reply!
                bad_p = _ws_mutation(
                    ws,
                    "companion.chats.change",
                    {"id": chat_id, "action": "regenerate", "turn_id": "t1", "model_preset": "NoSuchModel"},
                    "regen-bad-p",
                )
                self.assertFalse(bad_p["ok"])
                self.assertEqual(bad_p["error"]["status"], 400)
                self.assertTrue(any(e.get("text") == "旧回答" for e in self.adapter.store.events(chat_id)))

                # Invalid reasoning_effort -> 400 BEFORE rolling back!
                bad_e = _ws_mutation(
                    ws,
                    "companion.chats.change",
                    {"id": chat_id, "action": "regenerate", "turn_id": "t1", "reasoning_effort": "bogus"},
                    "regen-bad-e",
                )
                self.assertFalse(bad_e["ok"])
                self.assertEqual(bad_e["error"]["status"], 400)
                self.assertTrue(any(e.get("text") == "旧回答" for e in self.adapter.store.events(chat_id)))

                # 2) Valid temporary regenerate (persist=False default) with Deep200K + medium effort
                ok_temp = _ws_mutation(
                    ws,
                    "companion.chats.change",
                    {
                        "id": chat_id, "action": "regenerate", "turn_id": "t1",
                        "model_preset": "Deep200K", "reasoning_effort": "medium", "persist": False,
                    },
                    "regen-temp",
                )
                self.assertTrue(ok_temp["ok"], ok_temp)
                self.assertEqual(ok_temp["result"]["turn_id"], "t1")
                self.assertEqual(ok_temp["result"]["model_preset"], "Deep200K")
                self.assertEqual(ok_temp["result"]["reasoning_effort"], "medium")

                _wait_actor_idle(self.engine.get_actor(chat_id), timeout=3.0)

                # chats.json and actor MUST remain on Fast32K after temporary regenerate!
                self.assertEqual(self.adapter.store.meta(chat_id)["model_preset"], "Fast32K")
                self.assertEqual(self.engine.get_actor(chat_id)._model_override["preset"], "Fast32K")
                self.assertEqual(self.engine.get_actor(chat_id).context_window, 32_000)

                # Inspect stream_end, ChatStore message, and MuseDB extra_json -> all carry sanitized model_meta!
                stream_ends = [f for f in captured_frames if f.get("event") == "stream_end" and f.get("turn_id") == "t1"]
                self.assertEqual(len(stream_ends), 1)
                expected_meta = {
                    "model": "deep-200k",
                    "provider": "m-deep200k",
                    "model_preset": "Deep200K",
                    "reasoning_effort": "medium",
                    "fallback": False,
                }
                self.assertEqual(stream_ends[0]["model_meta"], expected_meta)
                msg_ev = next(
                    e for e in self.adapter.store.events(chat_id)
                    if e.get("event") == "message" and e.get("turn_id") == "t1"
                )
                self.assertEqual(msg_ev["model_meta"], expected_meta)
                self.assertNotIn("api_key", json.dumps(msg_ev["model_meta"]))
                self.assertNotIn("base_url", json.dumps(msg_ev["model_meta"]))

                db_rows = [
                    r for r in self.engine._ensure_db().get_messages(sid, active_only=True)
                    if r.get("turn_id") == "t1" and r.get("role") == "assistant"
                ]
                self.assertEqual(db_rows[-1]["extra"]["model_meta"], expected_meta)

                # 3) persist=True permanently updates chats.json and actor
                ok_persist = _ws_mutation(
                    ws,
                    "companion.chats.change",
                    {"id": chat_id, "action": "regenerate", "turn_id": "t1", "model_preset": "Deep200K", "persist": True},
                    "regen-persist",
                )
                self.assertTrue(ok_persist["ok"], ok_persist)
                _wait_actor_idle(self.engine.get_actor(chat_id), timeout=3.0)
                self.assertEqual(self.adapter.store.meta(chat_id)["model_preset"], "Deep200K")
                self.assertEqual(self.engine.get_actor(chat_id)._model_override["preset"], "Deep200K")
                self.assertEqual(self.engine.get_actor(chat_id).context_window, 200_000)

                # 4) Fallback provider candidate sets fallback=True in model_meta!
                fb_chat = self.adapter.store.create()
                self.engine.set_session_model_override(fb_chat, {"provider": "svc-a", "model": "fail-primary"})

                async def run_fb():
                    await self.engine.submit_turn(fb_chat, "触发回退", "t-fb")
                    await self.engine.get_actor(fb_chat).wait_idle(timeout=3.0)

                asyncio.run(run_fb())
                fb_msg = next(
                    e for e in self.adapter.store.events(fb_chat)
                    if e.get("event") == "message" and e.get("turn_id") == "t-fb"
                )
                self.assertTrue(fb_msg["model_meta"]["fallback"])
                self.assertEqual(fb_msg["model_meta"]["model"], "deep-200k")
                self.assertEqual(fb_msg["model_meta"]["model_preset"], "Deep200K")


class ChatInstructionsAndPinnedKnowledgeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = temp_dir("w7-instructions-kb-")
        self._token = bind_muse_home(self.home)
        self.knowledge = importlib.import_module("companion.modules.knowledge")
        self.chat_context = importlib.import_module("companion.modules.chat_context")
        self.companion_state = importlib.import_module("companion.modules.companion_state")
        self.server_mod = importlib.import_module("companion.server")
        self.db = MuseDB(self.home / "muse.db")
        self.adapter = NativeCompanionAdapter(home=self.home, start_background_services=False)
        self.engine = ChatTurnEngine(self.adapter, db=self.db, stream_llm=lambda **_: (_ for _ in ()))
        self.adapter._engine = self.engine
        self.addCleanup(self._cleanup)

    def _cleanup(self) -> None:
        self.db.close()
        close_all_shared_dbs()
        close_all()
        reset_muse_home(self._token)

    def test_store_ws_context_prompt_assembler_fork_and_kb_delete_cleanup(self) -> None:
        main_chat = self.adapter.store.create()
        self.companion_state.update_companion_state({"chat_id": main_chat, "name": "小橘"})
        side_chat = self.adapter.store.create()

        # Seed knowledge docs
        docs = [
            self.knowledge.ingest_bytes(
                f"doc{i}.md",
                (f"# 文档 {i}\n\n" + ("重要知识内容 " * 400)).encode("utf-8"),
                collection="研发",
            )
            for i in range(6)
        ]
        d0, d1 = docs[0]["id"], docs[1]["id"]

        # Create MuseDB active session for side_chat so PromptAssembler & /context use full path
        sid = self.db.get_or_create_active_session(side_chat, source="companion")["id"]
        self.db.append_message(sid, side_chat, "user", "帮我按文档回答", turn_id="t1")

        app = self.server_mod.build_app(self.adapter)
        with TestClient(app, client=("127.0.0.1", 51234), base_url="http://127.0.0.1:8766") as client:
            boot = client.get("/webui/bootstrap").json()
            headers = {"Authorization": f"Bearer {boot['api_token']}"}
            with client.websocket_connect(f"/ws?token={boot['token']}") as ws:
                _ = ws.receive_json()

                # Validation errors -> 404 / 400
                r_404 = _ws_mutation(
                    ws, "companion.chats.change",
                    {"id": "missing-chat", "action": "set_instructions", "system_instructions": "x"}, "i-404",
                )
                self.assertEqual(r_404["error"]["status"], 404)

                r_long = _ws_mutation(
                    ws, "companion.chats.change",
                    {"id": side_chat, "action": "set_instructions", "system_instructions": "x" * 4001}, "i-long",
                )
                self.assertEqual(r_long["error"]["status"], 400)

                r_too_many = _ws_mutation(
                    ws, "companion.chats.change",
                    {"id": side_chat, "action": "set_instructions", "pinned_knowledge_ids": [d["id"] for d in docs]},
                    "i-many",
                )
                self.assertEqual(r_too_many["error"]["status"], 400)

                r_missing_doc = _ws_mutation(
                    ws, "companion.chats.change",
                    {"id": side_chat, "action": "set_instructions", "pinned_knowledge_ids": ["nonexistent-doc"]},
                    "i-nodoc",
                )
                self.assertEqual(r_missing_doc["error"]["status"], 400)

                # Main chat & side chat both support partial updates, whitespace trim, and order-preserving dedup
                r_main = _ws_mutation(
                    ws, "companion.chats.change",
                    {"id": main_chat, "action": "set_instructions", "system_instructions": "  主聊极简模式  "},
                    "i-main",
                )
                self.assertTrue(r_main["ok"], r_main)
                self.assertEqual(r_main["result"]["system_instructions"], "主聊极简模式")

                ctx_before = client.get(f"/api/sessions/websocket:{side_chat}/context", headers=headers).json()
                tokens_before = ctx_before["estimated_tokens"]

                r_side_inst = _ws_mutation(
                    ws, "companion.chats.change",
                    {"id": side_chat, "action": "set_instructions", "system_instructions": "  始终用要点列表回答  "},
                    "i-side-1",
                )
                self.assertTrue(r_side_inst["ok"], r_side_inst)
                self.assertEqual(r_side_inst["result"]["system_instructions"], "始终用要点列表回答")
                self.assertEqual(r_side_inst["result"]["pinned_knowledge_ids"], [])

                # Partial update for pinned_knowledge_ids preserves system_instructions
                r_side_kb = _ws_mutation(
                    ws, "companion.chats.change",
                    {"id": side_chat, "action": "set_instructions", "pinned_knowledge_ids": [d1, d0, d1]},
                    "i-side-2",
                )
                self.assertTrue(r_side_kb["ok"], r_side_kb)
                self.assertEqual(r_side_kb["result"]["system_instructions"], "始终用要点列表回答")
                self.assertEqual(r_side_kb["result"]["pinned_knowledge_ids"], [d1, d0])

                # ChatSummary in store.list() & /api/sessions exposes all 3 fields
                sessions = client.get("/api/sessions", headers=headers).json()["sessions"]
                side_summary = next(s for s in sessions if s["key"] == f"websocket:{side_chat}")
                self.assertEqual(side_summary["system_instructions"], "始终用要点列表回答")
                self.assertTrue(side_summary["has_instructions"])
                self.assertEqual(side_summary["pinned_knowledge_ids"], [d1, d0])

                # PromptAssembler automatically includes instructions & pinned KB (bounded by max_kb_chars)
                sections = self.chat_context.build_chat_extra_sections(side_chat, max_kb_chars=500)
                self.assertEqual(len(sections), 2)
                self.assertIn("始终用要点列表回答", sections[0])
                self.assertIn("Pinned Knowledge Context", sections[1])
                self.assertIn("...(truncated)", sections[1])

                assembled = PromptAssembler().assemble(session_id=sid, chat_id=side_chat, db=self.db, home=self.home)
                self.assertIn("## Session Custom Instructions", assembled)
                self.assertIn("始终用要点列表回答", assembled)
                self.assertIn("## Pinned Knowledge Context", assembled)

                # GET /api/sessions/{key}/context reflects instructions, pinned_knowledge, and higher token count
                ctx_after = client.get(f"/api/sessions/websocket:{side_chat}/context", headers=headers).json()
                self.assertEqual(ctx_after["system_instructions"], "始终用要点列表回答")
                self.assertEqual([k["id"] for k in ctx_after["pinned_knowledge"]], [d1, d0])
                self.assertEqual(ctx_after["pinned_knowledge"][0]["collection"], "研发")
                self.assertGreater(ctx_after["pinned_knowledge"][0]["chars"], 100)
                self.assertGreater(ctx_after["estimated_tokens"], tokens_before)

                # Fork inherits system_instructions & pinned_knowledge_ids
                self.adapter.store.append(side_chat, {
                    "event": "user_message", "chat_id": side_chat, "turn_id": "t1", "starts_turn": True, "text": "hi",
                })
                forked = _ws_mutation(ws, "companion.chats.change", {"id": side_chat, "action": "fork"}, "i-fork")
                self.assertTrue(forked["ok"], forked)
                forked_id = forked["result"]["chat_id"]
                forked_row = next(s for s in forked["result"]["sessions"] if s["key"] == f"websocket:{forked_id}")
                self.assertEqual(forked_row["system_instructions"], "始终用要点列表回答")
                self.assertEqual(forked_row["pinned_knowledge_ids"], [d1, d0])

                # Deleting knowledge doc d1 automatically strips dangling reference from BOTH chats!
                del_kb = _ws_mutation(ws, "companion.knowledge.change", {"action": "delete", "id": d1}, "i-delkb")
                self.assertTrue(del_kb["ok"], del_kb)
                self.assertEqual(self.adapter.store.meta(side_chat).get("pinned_knowledge_ids"), [d0])
                self.assertEqual(self.adapter.store.meta(forked_id).get("pinned_knowledge_ids"), [d0])

                # Clearing system_instructions with whitespace-only string sets None & has_instructions=False
                r_clear = _ws_mutation(
                    ws, "companion.chats.change",
                    {"id": side_chat, "action": "set_instructions", "system_instructions": "   \n  "},
                    "i-clear",
                )
                self.assertTrue(r_clear["ok"], r_clear)
                self.assertIsNone(r_clear["result"]["system_instructions"])
                cleared_row = next(s for s in r_clear["result"]["sessions"] if s["key"] == f"websocket:{side_chat}")
                self.assertFalse(cleared_row["has_instructions"])
                self.assertIsNone(cleared_row["system_instructions"])


if __name__ == "__main__":
    unittest.main()
