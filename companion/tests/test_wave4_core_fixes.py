"""Wave 4 core fixes regression tests: cron/webhook races, in-place job updates, trigger test,
resource leak zeroing (avatar_motion temp dirs, helper/group delete_chat, computer._used_by),
and CLI/deploy knowledge.db + bookmarks.db backup & doctor checks.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import shutil
import sqlite3
import tarfile
import tempfile
import threading
import time
import unittest
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from starlette.testclient import TestClient

from _loader import chat_store, load, temp_dir
from test_auth_devices import _companion_pkg


def _ws_mutation(ws, action: str, payload: dict, request_id: str) -> dict:
    ws.send_json(
        {
            "type": "webui_request",
            "request_id": request_id,
            "action": action,
            "payload": payload,
        }
    )
    while True:
        frame = ws.receive_json()
        if frame.get("event") == "webui_response" and frame.get("request_id") == request_id:
            return frame


class CronWebhookConcurrencyAndInPlaceUpdateTest(unittest.TestCase):
    def setUp(self):
        from muse.db import close_all
        from muse.paths import bind_muse_home, reset_muse_home
        from muse.runtime import close_all_shared_dbs

        self.home = temp_dir("w4-cron-")
        self._home_token = bind_muse_home(self.home)
        self.addCleanup(self._cleanup, close_all_shared_dbs, close_all, reset_muse_home)

    def _cleanup(self, close_shared, close_all, reset_home):
        close_shared()
        close_all()
        reset_home(self._home_token)

    def test_mark_job_run_preserves_newer_manual_run_at_for_once_and_cron_jobs(self):
        from muse.cron import jobs as cron_jobs
        from muse.time_utils import now as muse_now

        started = muse_now() - timedelta(seconds=2)
        cron_job = cron_jobs.create_job(prompt="check hook", schedule="0 4 * * 1", name="Hook")
        # Simulate a trigger_job arriving after run started
        trig = cron_jobs.trigger_job(cron_job["id"])
        self.assertIsNotNone(trig)
        after = cron_jobs.mark_job_run(
            cron_job["id"],
            success=True,
            output="first done",
            run_at=started + timedelta(seconds=1),
            run_started_at=started,
        )
        self.assertTrue(after["enabled"])
        self.assertEqual(after["state"], "scheduled")
        self.assertEqual(after["next_run_at"], trig["manual_run_at"])
        self.assertEqual(after["manual_run_at"], trig["manual_run_at"])

        # Even a 'once' job must remain enabled for the pending manual run before completing on the next finish
        once_job = cron_jobs.create_job(prompt="once", schedule="in 10m", name="Once")
        trig_once = cron_jobs.trigger_job(once_job["id"])
        after_once = cron_jobs.mark_job_run(
            once_job["id"],
            success=True,
            output="ok1",
            run_started_at=started,
        )
        self.assertTrue(after_once["enabled"])
        self.assertEqual(after_once["next_run_at"], trig_once["manual_run_at"])

        final_once = cron_jobs.mark_job_run(once_job["id"], success=True, output="ok2")
        self.assertFalse(final_once["enabled"])
        self.assertEqual(final_once["state"], "completed")
        self.assertIsNone(final_once["next_run_at"])

    def test_triggers_fifo_buffer_capacity_5_and_scheduler_in_flight_replay(self):
        from muse.cron import jobs as cron_jobs
        from muse.cron.scheduler import CronScheduler

        pkg = _companion_pkg()
        triggers_mod = importlib.import_module(f"{pkg}.modules.triggers")
        state_mod = importlib.import_module(f"{pkg}.modules.companion_state")

        state_mod.update_companion_state({"chat_id": "main-chat"})
        trig = triggers_mod.add_trigger("webhook", "订单通知", "汇总订单事件")
        tid, key = trig["id"], trig["key"]

        # 1) Direct FIFO cap = 5 (events 1..7 keep 3..7 in FIFO order)
        for i in range(1, 8):
            self.assertTrue(triggers_mod.receive(tid, key, f"evt-{i}"))
        stored = triggers_mod._read()[0]
        self.assertEqual(len(stored["payload"]), 5)
        self.assertEqual([e["body"] for e in stored["payload"]], [f"evt-{i}" for i in range(3, 8)])

        consumed = []
        for _ in range(5):
            consumed.append(triggers_mod.state(tid, key).splitlines()[-1])
        self.assertEqual(consumed, [f"evt-{i}" for i in range(3, 8)])
        # Empty queue keeps last payload so weekly heartbeat sees no_change
        self.assertEqual(triggers_mod.state(tid, key).splitlines()[-1], "evt-7")

        # 2) Live CronScheduler test: while event A runs, events B and C arrive -> zero dropped runs!
        from muse.paths import muse_home_override

        test_home = self.home

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                parts = self.path.split("?key=")
                req_key = parts[1] if len(parts) == 2 else ""
                req_tid = parts[0].rsplit("/", 2)[-2]
                with muse_home_override(test_home):
                    text = triggers_mod.state(req_tid, req_key)
                if text is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                body = text.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, fmt, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()

        base = f"http://127.0.0.1:{port}"
        triggers_mod.set_base_url("127.0.0.1", port)
        cron_jobs.update_job(
            trig["job_id"],
            monitor_url=f"{base}/api/webui/companion/triggers/{tid}/state?key={key}",
        )

        seen_prompts: list[str] = []
        done_all = asyncio.Event()

        async def fake_run(job: dict, prompt: str) -> str:
            seen_prompts.append(prompt)
            if len(seen_prompts) == 1:
                # Two webhooks arrive WHILE first run is in progress
                await asyncio.sleep(0.02)
                triggers_mod.receive(tid, key, "in-flight-B")
                triggers_mod.receive(tid, key, "in-flight-C")
            if len(seen_prompts) >= 3:
                done_all.set()
            return f"handled-{len(seen_prompts)}"

        async def scenario():
            sched = CronScheduler(run_job_fn=fake_run, poll_interval_s=30.0, self_base_url=base)
            await sched.start()
            try:
                triggers_mod.receive(tid, key, "initial-A")
                await asyncio.wait_for(done_all.wait(), timeout=15.0)
            finally:
                await sched.stop()

        with mock.patch.dict("os.environ", {"NO_PROXY": "127.0.0.1,localhost"}):
            asyncio.run(scenario())

        self.assertEqual(len(seen_prompts), 3)
        self.assertIn("initial-A", seen_prompts[0])
        self.assertIn("in-flight-B", seen_prompts[1])
        self.assertIn("in-flight-C", seen_prompts[2])

    def test_inplace_update_preserves_job_id_logs_and_monitor_state_across_triggers_plans_feed(self):
        from muse.cron import jobs as cron_jobs

        pkg = _companion_pkg()
        state_mod = importlib.import_module(f"{pkg}.modules.companion_state")
        triggers_mod = importlib.import_module(f"{pkg}.modules.triggers")
        plans_mod = importlib.import_module(f"{pkg}.modules.plans")
        feed_mod = importlib.import_module(f"{pkg}.modules.feed")

        state_mod.update_companion_state({"chat_id": "main-chat"})

        # A) update_job supports keyword arguments and preserves id + monitor_state + output logs
        with mock.patch.object(triggers_mod.net_safety, "is_safe_url_target", return_value=True):
            trig = triggers_mod.add_trigger("page", "发布监控", "看版本更新", url="https://example.com/rel", every=30)
        trig_jid = trig["job_id"]
        self.assertTrue(trig_jid)
        cron_jobs.update_job(
            trig_jid,
            {"monitor_state": {"last_output_hash": "hash-v1", "last_changed_at": "2026-11-28T10:00:00+08:00"}},
        )
        cron_jobs.mark_job_run(trig_jid, success=True, output="checked v1")

        # Pause and resume trigger -> same job_id, monitor_state intact, run history intact
        triggers_mod.set_paused(trig["id"], True)
        paused_job = cron_jobs.get_job(trig_jid)
        self.assertIsNotNone(paused_job)
        self.assertFalse(paused_job["enabled"])
        self.assertEqual(paused_job["monitor_state"]["last_output_hash"], "hash-v1")

        triggers_mod.set_paused(trig["id"], False)
        resumed_trig = triggers_mod.list_triggers()[0]
        self.assertEqual(resumed_trig["job_id"], trig_jid)
        self.assertEqual(resumed_trig["last_run"]["status"], "ok")
        self.assertEqual(resumed_trig["last_run"]["run_count"], 1)
        self.assertIsInstance(resumed_trig["last_run"]["at"], str)
        self.assertIsInstance(resumed_trig["last_run"]["at_ms"], int)
        self.assertIsNone(resumed_trig["last_run"]["error"])
        resumed_job = cron_jobs.get_job(trig_jid)
        self.assertTrue(resumed_job["enabled"])
        self.assertEqual(resumed_job["monitor_state"]["last_output_hash"], "hash-v1")
        out_dir = cron_jobs.get_cron_output_dir() / trig_jid
        self.assertEqual(len(list(out_dir.glob("*.md"))), 1)

        # B) plans.py update_goal (ticking step / add_step / remove_step / pause / resume) preserves job_id & logs
        goal = plans_mod.add_goal("学习 Rust", ["读手册", "写项目"], checkin="daily 09:00")
        goal_jid = goal["job_id"]
        self.assertTrue(goal_jid)
        cron_jobs.mark_job_run(goal_jid, success=True, output="跟进了")

        plans_mod.update_goal(goal["id"], {"step": 1, "status": "done"})
        plans_mod.update_goal(goal["id"], {"add_step": "做测试"})
        plans_mod.update_goal(goal["id"], {"remove_step": 2})
        plans_mod.update_goal(goal["id"], {"paused": True})
        self.assertFalse(cron_jobs.get_job(goal_jid)["enabled"])
        with self.assertRaisesRegex(ValueError, "暂停"):
            plans_mod.check_in_now(goal["id"])
        plans_mod.update_goal(goal["id"], {"paused": False, "checkin": "weekdays 08:30"})

        goal_now = plans_mod.list_goals()["goals"][0]
        self.assertEqual(goal_now["job_id"], goal_jid)
        self.assertEqual([s["text"] for s in goal_now["steps"]], ["读手册", "做测试"])
        self.assertEqual(cron_jobs.get_job(goal_jid)["schedule"]["expr"], "30 8 * * 1-5")
        self.assertEqual(len(list((cron_jobs.get_cron_output_dir() / goal_jid).glob("*.md"))), 1)

        # C) feed.py update & daily toggle preserves job_id & logs; write_now when daily=False stays one-off
        feed_mod.ensure_job()
        feed_jid = feed_mod._read()["job_id"]
        self.assertTrue(feed_jid)
        cron_jobs.mark_job_run(feed_jid, success=True, output="[SILENT]", silent=True)

        feed_mod.update({"instructions": "聚焦 AI 与 Rust", "time": "09:15"})
        self.assertEqual(feed_mod._read()["job_id"], feed_jid)
        self.assertEqual(cron_jobs.get_job(feed_jid)["schedule"]["expr"], "15 9 * * *")

        feed_mod.update({"daily": False})
        self.assertEqual(feed_mod._read()["job_id"], feed_jid)
        self.assertFalse(cron_jobs.get_job(feed_jid)["enabled"])

        feed_mod.write_now()
        self.assertFalse(cron_jobs.get_job(feed_jid)["enabled"])  # daily remains paused!

        feed_mod.update({"daily": True})
        self.assertEqual(feed_mod._read()["job_id"], feed_jid)
        self.assertTrue(cron_jobs.get_job(feed_jid)["enabled"])
        self.assertEqual(len(list((cron_jobs.get_cron_output_dir() / feed_jid).glob("*.md"))), 1)


class TriggerTestActionAndResourceLeakFixesTest(unittest.TestCase):
    def setUp(self):
        from muse.db import close_all
        from muse.paths import bind_muse_home, reset_muse_home
        from muse.runtime import close_all_shared_dbs

        self.home = temp_dir("w4-server-")
        self._home_token = bind_muse_home(self.home)
        pkg = _companion_pkg()
        auth_mod = importlib.import_module(f"{pkg}.auth")
        devices_mod = importlib.import_module(f"{pkg}.devices")
        media_mod = importlib.import_module(f"{pkg}.media")
        self.server_mod = importlib.import_module(f"{pkg}.server")
        self.state_mod = importlib.import_module(f"{pkg}.modules.companion_state")
        self.triggers_mod = importlib.import_module(f"{pkg}.modules.triggers")
        self.helpers_mod = importlib.import_module(f"{pkg}.modules.helpers")

        webui_dir = self.home / "companion"
        webui_dir.mkdir(parents=True, exist_ok=True)
        self.deleted_chats: list[str] = []
        self.adapter = SimpleNamespace(
            tokens=auth_mod.TokenIssuer("w4-secret"),
            devices=devices_mod.Devices(webui_dir),
            media=media_mod.MediaStore(webui_dir),
            store=chat_store(webui_dir),
            web_dist=webui_dir / "no-dist",
            socket_devices={},
            _turns={},
            attach=lambda *a: None,
            detach_all=lambda *a: None,
        )

        async def _del(cid: str) -> None:
            self.deleted_chats.append(cid)

        self.adapter.delete_chat = _del
        self.addCleanup(self._cleanup, close_all_shared_dbs, close_all, reset_muse_home)

    def _cleanup(self, close_shared, close_all, reset_home):
        close_shared()
        close_all()
        reset_home(self._home_token)

    def test_trigger_test_action_and_helper_group_delete_chat_cleanup(self):
        main_chat = self.adapter.store.create()
        self.state_mod.update_companion_state({"chat_id": main_chat})

        with mock.patch.object(self.triggers_mod.net_safety, "is_safe_url_target", return_value=True):
            page_trig = self.triggers_mod.add_trigger(
                "page", "文档监控", "有变动通知", url="https://example.com/docs", every=30
            )
        hook_trig = self.triggers_mod.add_trigger("webhook", "CI 通知", "汇报构建结果")

        h1 = self.helpers_mod.create(self.adapter.store, {"name": "甲帮手", "title": "写代码"})
        h2 = self.helpers_mod.create(self.adapter.store, {"name": "乙帮手", "title": "审代码"})
        grp_auto = self.helpers_mod.create_group(self.adapter.store, "协作群", [h1["id"], h2["id"]])
        grp_manual = self.helpers_mod.create_group(self.adapter.store, "评审群", [h1["id"], h2["id"]])

        app = self.server_mod.build_app(self.adapter)
        with TestClient(app, client=("127.0.0.1", 51234), base_url="http://127.0.0.1:8766") as client:
            ws_tok = client.get("/webui/bootstrap").json()["token"]
            with client.websocket_connect(f"/ws?token={ws_tok}") as ws:
                self.assertEqual(ws.receive_json()["event"], "ready")

                # 1) Page trigger test: safe fetch returns title + preview
                html_bytes = b"<html><head><title>Release Notes</title></head><body><h1>v4.0</h1><p>New API</p></body></html>"
                with mock.patch.object(
                    self.triggers_mod.net_safety,
                    "fetch_bytes",
                    return_value=(html_bytes, {"content-type": "text/html; charset=utf-8"}),
                ):
                    res_page = _ws_mutation(
                        ws, "companion.triggers.change", {"id": page_trig["id"], "action": "test"}, "t-page"
                    )
                self.assertTrue(res_page["ok"], res_page)
                tr_page = res_page["result"]["test_result"]
                self.assertTrue(tr_page["ok"])
                self.assertIn("Release Notes", tr_page["message"])
                self.assertIn("v4.0", tr_page["preview"])

                # Page trigger test error -> ok: False with redacted error message
                with mock.patch.object(
                    self.triggers_mod.net_safety,
                    "fetch_bytes",
                    side_effect=RuntimeError("fetch failed https://example.com?key=SECRET123"),
                ):
                    res_err = _ws_mutation(
                        ws, "companion.triggers.change", {"id": page_trig["id"], "action": "test"}, "t-page-err"
                    )
                self.assertTrue(res_err["ok"])
                self.assertFalse(res_err["result"]["test_result"]["ok"])
                self.assertNotIn("SECRET123", res_err["result"]["test_result"]["message"])

                # 2) Webhook trigger test -> injects event and schedules job
                res_hook = _ws_mutation(
                    ws, "companion.triggers.change", {"id": hook_trig["id"], "action": "test"}, "t-hook"
                )
                self.assertTrue(res_hook["ok"], res_hook)
                tr_hook = res_hook["result"]["test_result"]
                self.assertTrue(tr_hook["ok"])
                self.assertIn("测试事件", tr_hook["message"])
                self.assertIn("preview", tr_hook)
                hook_saved = next(t for t in self.triggers_mod._read() if t["id"] == hook_trig["id"])
                self.assertEqual(len(hook_saved["payload"]), 1)

                # Paused webhook test -> refuses safely without unpausing
                _ws_mutation(ws, "companion.triggers.change", {"id": hook_trig["id"], "action": "pause"}, "t-pause")
                res_paused = _ws_mutation(
                    ws, "companion.triggers.change", {"id": hook_trig["id"], "action": "test"}, "t-paused"
                )
                self.assertTrue(res_paused["ok"])
                self.assertFalse(res_paused["result"]["test_result"]["ok"])

                # 3) Deleting manual group invokes adapter.delete_chat(grp_manual.chat_id)
                del_grp = _ws_mutation(
                    ws, "companion.groups.change", {"action": "delete", "id": grp_manual["id"]}, "g-del"
                )
                self.assertTrue(del_grp["ok"], del_grp)
                self.assertIn(grp_manual["chat_id"], self.deleted_chats)

                # 4) Deleting h1 keeps grp_auto (1 member left), deleting h2 deletes BOTH grp_auto and h2 via delete_chat
                del_h1 = _ws_mutation(
                    ws, "companion.helpers.change", {"action": "delete", "id": h1["id"]}, "h1-del"
                )
                self.assertTrue(del_h1["ok"], del_h1)
                self.assertIn(h1["chat_id"], self.deleted_chats)
                self.assertNotIn(grp_auto["chat_id"], self.deleted_chats)

                del_h2 = _ws_mutation(
                    ws, "companion.helpers.change", {"action": "delete", "id": h2["id"]}, "h2-del"
                )
                self.assertTrue(del_h2["ok"], del_h2)
                self.assertIn(grp_auto["chat_id"], self.deleted_chats)
                self.assertIn(h2["chat_id"], self.deleted_chats)

    def test_avatar_motion_temp_dirs_cleaned_on_success_and_failure(self):
        from PIL import Image

        _, (motion, net_safety_mod) = load("avatar_motion", "net_safety")
        avatar_id = "abcdef123456"
        folder = motion.avatars.avatars_root() / avatar_id
        folder.mkdir(parents=True)
        (folder / "meta.json").write_text(json.dumps({"id": avatar_id, "name": "小狐"}), encoding="utf-8")
        Image.new("RGB", (64, 64), "white").save(folder / "image.webp")

        created_dirs: list[Path] = []
        orig_mkdtemp = tempfile.mkdtemp
        calls = {"n": 0}
        calls_lock = threading.Lock()

        def tracking_mkdtemp(*args, **kwargs):
            d = orig_mkdtemp(*args, **kwargs)
            if str(kwargs.get("prefix") or "").startswith("companion-motion-"):
                with calls_lock:
                    created_dirs.append(Path(d))
            return d

        def fake_loop_from(video: Path, side: int = 320) -> bytes:
            with calls_lock:
                calls["n"] += 1
                should_fail = calls["n"] >= 2
            if should_fail:
                raise RuntimeError("boom during ffmpeg")
            return b"WEBP-OK"

        with (
            mock.patch.object(motion.tempfile, "mkdtemp", side_effect=tracking_mkdtemp),
            mock.patch.object(motion, "video_model", return_value="mock-video"),
            mock.patch.object(motion.shutil, "which", return_value="/usr/bin/ffmpeg"),
            mock.patch("muse.media.video._handle_video_generate", return_value=json.dumps({"success": True, "video": "https://cdn.example.com/a.mp4"})),
            mock.patch.object(net_safety_mod, "fetch_bytes", return_value=(b"MP4DATA", {})),
            mock.patch.object(motion, "file_clip"),
            mock.patch.object(motion, "loop_from", side_effect=fake_loop_from),
        ):
            res = motion.animate(avatar_id, states=["idle", "thinking"])

        self.assertEqual(len(created_dirs), 2)
        self.assertEqual(len(res["made"]), 1)
        self.assertEqual(len(res["failed"]), 1)
        self.assertEqual(set(res["made"]) | set(res["failed"]), {"idle", "thinking"})
        for d in created_dirs:
            self.assertFalse(d.exists(), f"Leaked temp dir: {d}")

        # Non-temp local clip path returned by video provider must NOT be deleted
        local_dir = temp_dir("user-video-src-")
        local_clip = local_dir / "existing.mp4"
        local_clip.write_bytes(b"LOCALMP4")
        with (
            mock.patch.object(motion, "video_model", return_value="mock-video"),
            mock.patch.object(motion.shutil, "which", return_value="/usr/bin/ffmpeg"),
            mock.patch("muse.media.video._handle_video_generate", return_value=json.dumps({"success": True, "video": str(local_clip)})),
            mock.patch.object(motion, "file_clip"),
            mock.patch.object(motion, "loop_from", return_value=b"WEBP-LOCAL"),
        ):
            res_local = motion.animate(avatar_id, states=["idle"])
        self.assertEqual(res_local["made"], ["idle"])
        self.assertTrue(local_clip.is_file())

    def test_computer_used_by_concurrent_note_action_and_close_after_task(self):
        _, (comp,) = load("computer")
        comp._used_by.clear()
        closed_calls = 0

        def fake_close():
            nonlocal closed_calls
            with comp._LOCK:
                closed_calls += 1
                comp._used_by.clear()
            return True

        errors: list[BaseException] = []
        barrier = threading.Barrier(8)

        def worker(tid: int):
            try:
                barrier.wait(timeout=3)
                for i in range(60):
                    cid = f"chat-{tid}-{i % 4}"
                    comp.note_action("mcp__browser__navigate", {"url": "https://example.com"}, chat_id=cid)
                    comp.close_after_task(cid)
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        with (
            mock.patch.object(comp, "_has_pending_browser", return_value=False),
            mock.patch.object(comp, "close_browser", side_effect=fake_close),
        ):
            threads = [threading.Thread(target=worker, args=(idx,)) for idx in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=5)

        self.assertEqual(errors, [])
        self.assertEqual(comp._used_by, set())
        self.assertGreater(closed_calls, 0)


class CliPackAndDoctorKnowledgeBookmarksTest(unittest.TestCase):
    def tearDown(self):
        from muse.db import close_all
        from muse.runtime import close_all_shared_dbs

        close_all_shared_dbs()
        close_all()

    def test_pack_with_data_hot_backups_knowledge_and_bookmarks_and_doctor_checks_knowledge_db(self):
        from muse import cli as muse_cli

        with tempfile.TemporaryDirectory(prefix="w4-cli-pack-") as td:
            tmp = Path(td)
            home = tmp / "home"
            home.mkdir(parents=True)
            web_dist = tmp / "web"
            web_dist.mkdir()
            (web_dist / "companion.html").write_text("<html>Muse</html>", encoding="utf-8")

            for db_name, tag in (("knowledge.db", "kb-wal"), ("bookmarks.db", "bm-wal")):
                db_file = home / db_name
                conn = sqlite3.connect(str(db_file))
                conn.execute("PRAGMA journal_mode=WAL")
                conn.execute("CREATE TABLE items (v TEXT)")
                conn.execute("INSERT INTO items VALUES (?)", (tag,))
                conn.commit()
                conn.close()
                if os.name == "posix":
                    os.chmod(db_file, 0o600)

            archive = tmp / "priv.tar.gz"
            muse_cli.pack_server_bundle(
                output=archive,
                with_data=True,
                version="v2.0.0-w4",
                home=home,
                web_dist=web_dist,
            )
            with tarfile.open(archive, "r:gz") as tf:
                names = [m.name for m in tf.getmembers()]
                by_name = {m.name: m for m in tf.getmembers()}
                prefix = "musebot-server-v2.0.0-w4/data"
                for db_name, tag in (("knowledge.db", "kb-wal"), ("bookmarks.db", "bm-wal")):
                    full = f"{prefix}/{db_name}"
                    self.assertEqual(names.count(full), 1, f"Duplicate or missing {full}")
                    self.assertEqual(by_name[full].mode & 0o777, 0o600)
                    ext = tmp / f"out_{db_name}"
                    ext.write_bytes(tf.extractfile(by_name[full]).read())
                    c = sqlite3.connect(str(ext))
                    try:
                        self.assertEqual(c.execute("PRAGMA quick_check").fetchone()[0], "ok")
                        self.assertEqual(c.execute("SELECT v FROM items").fetchone()[0], tag)
                    finally:
                        c.close()

            sqlite_ok = {"version": "3.51.3", "meets_min_3_51_3": True, "fts5_trigram": True, "ok": True}
            with mock.patch.object(muse_cli, "_probe_sqlite_trigram", return_value=sqlite_ok):
                rep_ok = muse_cli.run_doctor(home=home)
                self.assertTrue(rep_ok["knowledge_db"]["exists"])
                self.assertTrue(rep_ok["knowledge_db"]["healthy"])
                self.assertTrue(rep_ok["ok"])

                # Corrupt knowledge.db -> doctor reports unhealthy and ok=False
                (home / "knowledge.db").write_bytes(b"not-a-sqlite-db")
                rep_bad = muse_cli.run_doctor(home=home)
                self.assertTrue(rep_bad["knowledge_db"]["exists"])
                self.assertFalse(rep_bad["knowledge_db"]["healthy"])
                self.assertFalse(rep_bad["ok"])


if __name__ == "__main__":
    unittest.main()
