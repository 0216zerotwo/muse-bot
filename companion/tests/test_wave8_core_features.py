"""Wave 8 PR 1 core tests: kernel SLOC slimming seams, tool-phase steer binding & cleanup, reasoning
store-only persistence, bounded concurrent cron scheduler, and side-chat folders / bulk management.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

from starlette.testclient import TestClient

from _loader import ROOT, chat_store, temp_dir
from test_auth_devices import _companion_pkg
from muse.db import MuseDB
from muse.interceptors import TurnExecutionContext
from muse.llm.types import ReasoningDelta, StreamDone, TextDelta, ToolCallComplete
from muse.paths import muse_home_override
from muse.streaming import MAX_PERSISTED_REASONING_CHARS, ChatSink, DraftSegmentStreamer
from muse.turn_actor import ChatTurnActor


def _sloc(path: Path) -> int:
    return sum(1 for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip() and not ln.lstrip().startswith("#"))


def _ws_mutation(ws, action: str, payload: dict, request_id: str) -> dict:
    ws.send_json({"type": "webui_request", "request_id": request_id, "action": action, "payload": payload})
    while True:
        frame = ws.receive_json()
        if frame.get("event") == "webui_response" and frame.get("request_id") == request_id:
            return frame


def _make_stub_adapter(folder: Path):
    pkg = _companion_pkg()
    auth_mod = importlib.import_module(f"{pkg}.auth")
    devices_mod = importlib.import_module(f"{pkg}.devices")
    media_mod = importlib.import_module(f"{pkg}.media")
    server_mod = importlib.import_module(f"{pkg}.server")
    web_dist = folder / "web-dist"
    web_dist.mkdir(parents=True, exist_ok=True)
    (web_dist / "companion.html").write_text("<!doctype html><title>Muse Bot</title>\n", encoding="utf-8")

    class StubAdapter:
        def __init__(self):
            self.tokens = auth_mod.TokenIssuer(None)
            self.devices = devices_mod.Devices(folder)
            self.media = media_mod.MediaStore(folder)
            self.store = chat_store(folder)
            self.web_dist = web_dist
            self.socket_devices = {}
            self._turns = {}

        def attach(self, chat_id, socket):
            pass

        def detach_all(self, socket):
            pass

    return server_mod, StubAdapter()


class _Sink(ChatSink):
    """Real `ChatStore`-backed sink keeping live WS frames apart from `.jsonl` store writes."""

    def __init__(self, store: Any) -> None:
        self.store = store
        self.ws: list[dict[str, Any]] = []
        self.store_writes: list[dict[str, Any]] = []

    async def emit(self, chat_id: str, event: dict[str, Any], *, persist: bool = False) -> dict[str, Any]:
        body = {**event, "chat_id": chat_id}
        if persist:
            body = self.store.append(chat_id, body)
            self.store_writes.append(body)
        self.ws.append({**body, "_persist": persist})
        return body

    def append_store(self, chat_id: str, event: dict[str, Any]) -> dict[str, Any]:
        body = self.store.append(chat_id, {**event, "chat_id": chat_id})
        self.store_writes.append(body)
        return body

    def remove_store_events(self, chat_id: str, predicate: Any) -> int:
        return self.store.remove_events(chat_id, predicate)

    def store_events(self, chat_id: str) -> list[dict[str, Any]]:
        return self.store.events(chat_id)


class KernelSlimmingSeamTest(unittest.TestCase):
    def test_kernel_sloc_budget_and_subpackage_reexports(self) -> None:
        muse_root = ROOT.parent / "muse"
        kernel = sorted(muse_root.glob("*.py"))
        self.assertLess(sum(_sloc(p) for p in kernel), 7750)
        self.assertLess(_sloc(muse_root / "turn_actor.py"), 920)
        for p in kernel:
            self.assertLess(_sloc(p), 980, p.name)
        self.assertEqual((muse_root / "security" / "__init__.py").read_text(encoding="utf-8"), "")
        self.assertEqual((muse_root / "turn" / "__init__.py").read_text(encoding="utf-8"), "")

        interceptors = importlib.import_module("muse.interceptors")
        log_privacy = importlib.import_module("muse.security.log_privacy")
        for name in ("_URL_QUERY_SECRET", "scrub_url_secrets", "LogPrivacyFilter", "install_privacy_hardening"):
            self.assertIs(getattr(interceptors, name), getattr(log_privacy, name))
        turn_actor = importlib.import_module("muse.turn_actor")
        helpers = importlib.import_module("muse.turn.helpers")
        for name in ("InboundMessage", "PendingClarify", "PendingSlashConfirm", "CANCELLED_TOOL_RESULT"):
            self.assertIs(getattr(turn_actor, name), getattr(helpers, name))
        fake_key = "sk-proj-" + "Q" * 24
        self.assertEqual(log_privacy.scrub_text_secrets(f"k={fake_key} https://a.io/?token=abc"),
                         "k=[REDACTED] https://a.io/?token=[REDACTED]")


class ReasoningPersistenceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.store = chat_store(temp_dir("w8-reason-"))
        self.chat_id = self.store.create()
        self.sink = _Sink(self.store)

    def test_reasoning_is_persisted_store_only_once_scrubbed_and_capped(self) -> None:
        fake_key = "sk-ant-" + "Z" * 30

        async def run() -> None:
            streamer = DraftSegmentStreamer(self.sink, self.chat_id, "t1")
            chunks = ["先想一想 ", f"密钥 {fake_key} ", "链接 https://x.io/a?token=abc 完毕"]
            for chunk in chunks:
                await streamer.push_reasoning(chunk)
            await streamer.push_delta("答案")
            await streamer.close_segment(final_raw="答案")

        asyncio.run(run())
        live = [f for f in self.sink.ws if f["event"] == "reasoning_delta"]
        self.assertEqual(len(live), 3)
        self.assertTrue(all(f["_persist"] is False for f in live))
        self.assertTrue(all(f.get("stream_id") for f in live))  # 实时帧仍是增量帧，不含合并全文
        events = self.store.events(self.chat_id)
        kinds = [e["event"] for e in events]
        self.assertEqual(kinds, ["reasoning_delta", "reasoning_end", "message"])
        merged = events[0]
        self.assertEqual(merged["turn_id"], "t1")
        self.assertNotIn(fake_key, merged["text"])
        self.assertIn("token=[REDACTED]", merged["text"])
        self.assertTrue(merged["text"].startswith("先想一想"))
        # The merged text never went out over the live socket.
        self.assertFalse(any(f["event"] == "reasoning_delta" and f.get("text") == merged["text"] for f in self.sink.ws))

    def test_reasoning_cap_twenty_thousand_chars(self) -> None:
        async def run() -> None:
            streamer = DraftSegmentStreamer(self.sink, self.chat_id, "t2")
            for _ in range(5):
                await streamer.push_reasoning("想" * 6000)
            await streamer.close_reasoning()

        asyncio.run(run())
        stored = [e for e in self.store.events(self.chat_id) if e["event"] == "reasoning_delta"]
        self.assertEqual(len(stored), 1)
        self.assertEqual(len(stored[0]["text"]), MAX_PERSISTED_REASONING_CHARS)


class SteerBindingTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = temp_dir("w8-steer-")
        self.store = chat_store(self.root)
        self.chat_id = self.store.create()
        self.sink = _Sink(self.store)
        self.db = MuseDB(self.root / "muse.db")
        self.addCleanup(self.db.close)

    def _actor(self, *, fail_tool: bool = False):
        in_tool, release = asyncio.Event(), asyncio.Event()
        calls = {"n": 0}

        async def llm(messages: list[dict[str, Any]], **_: Any):
            del messages
            calls["n"] += 1
            if calls["n"] == 1:
                yield ReasoningDelta("先查工具")
                yield ToolCallComplete(id="c1", name="search", arguments="{}")
                yield StreamDone(finish_reason="tool_calls")
            else:
                yield TextDelta(f"回答-{calls['n']}")
                yield StreamDone()

        async def exec_tool(tc: dict[str, Any], ctx: TurnExecutionContext) -> str:
            del tc, ctx
            in_tool.set()
            await release.wait()
            if fail_tool:
                raise RuntimeError("boom")
            return "tool-ok"

        actor = ChatTurnActor(self.chat_id, db=self.db, sink=self.sink, stream_llm=llm, execute_tool=exec_tool)
        return actor, in_tool, release

    def test_tool_phase_steer_binds_active_turn_and_regenerate_drops_it(self) -> None:
        async def run() -> None:
            actor, in_tool, release = self._actor()
            await actor.submit("查天气", "t1")
            await asyncio.wait_for(in_tool.wait(), timeout=2.0)
            await actor.submit("顺便查紫外线", "t-steer")
            self.assertEqual([m.turn_id for m in actor._steer_queue], ["t-steer"])
            self.assertEqual(len(actor.inbox), 0)
            release.set()
            await actor.wait_idle(timeout=3.0)

            events = self.store.events(self.chat_id)
            steer_ev = next(e for e in events if e["event"] == "user_message" and e.get("text") == "顺便查紫外线")
            self.assertEqual(steer_ev["turn_id"], "t1")
            self.assertFalse(steer_ev["starts_turn"])
            self.assertEqual(steer_ev["steered_from"], "t-steer")
            sid = self.db.get_active_session(self.chat_id)["id"]
            rows = self.db.get_messages(sid, active_only=True)
            steer_row = next(r for r in rows if r["role"] == "user" and r["content"] == "顺便查紫外线")
            self.assertEqual(steer_row["turn_id"], "t1")
            self.assertEqual(steer_row["extra"]["steered_turn_id"], "t-steer")
            # Reasoning from the tool round was persisted for refresh/export.
            self.assertTrue(any(e["event"] == "reasoning_delta" and e.get("text") == "先查工具" for e in events))

            # regenerate drops the tool-phase steer together with the reply; the opening message stays.
            await actor.regenerate("t1")
            await actor.wait_idle(timeout=3.0)
            after = self.store.events(self.chat_id)
            self.assertFalse(any(e.get("steered_from") for e in after))
            self.assertTrue(any(e["event"] == "user_message" and e.get("starts_turn") and e["turn_id"] == "t1" for e in after))

        asyncio.run(run())

    def test_busy_slash_control_command_is_intercepted_not_steered(self) -> None:
        async def run() -> None:
            actor, in_tool, release = self._actor()
            await actor.submit("查天气", "t1")
            await asyncio.wait_for(in_tool.wait(), timeout=2.0)
            await actor.submit("/new", "t-new")
            await actor.submit("/undo", "t-undo")
            self.assertEqual(actor._steer_queue, [])
            self.assertEqual(len(actor.inbox), 0)
            release.set()
            await actor.wait_idle(timeout=3.0)
            events = self.store.events(self.chat_id)
            for tid in ("t-new", "t-undo"):
                self.assertTrue(any(e["event"] == "turn_end" and e.get("turn_id") == tid and e.get("outcome") == "cancelled" for e in events))
            self.assertIsNone(actor._pending_confirm)
            sid = self.db.get_active_session(self.chat_id)["id"]
            self.assertFalse(any(r["content"] in ("/new", "/undo") for r in self.db.get_messages(sid, active_only=True)))

        asyncio.run(run())

    def test_unconsumed_steer_is_cancelled_on_failure_and_never_leaks(self) -> None:
        async def run() -> None:
            actor, in_tool, release = self._actor(fail_tool=True)
            await actor.submit("查天气", "t1")
            await asyncio.wait_for(in_tool.wait(), timeout=2.0)
            await actor.submit("插一句", "t-steer")
            release.set()
            await actor.wait_idle(timeout=3.0)
            self.assertEqual(actor._steer_queue, [])
            self.assertTrue(any(
                f["event"] == "turn_end" and f.get("turn_id") == "t-steer" and f.get("outcome") == "cancelled" and f.get("steered")
                for f in self.sink.ws
            ))
            sid = self.db.get_active_session(self.chat_id)["id"]
            self.assertFalse(any(r["content"] == "插一句" for r in self.db.get_messages(sid, active_only=True)))

        asyncio.run(run())

    def test_stop_cancels_pending_steers(self) -> None:
        async def run() -> None:
            actor, in_tool, _release = self._actor()
            await actor.submit("查天气", "t1")
            await asyncio.wait_for(in_tool.wait(), timeout=2.0)
            await actor.submit("插一句", "t-steer")
            await actor.handle_stop()
            await actor.wait_idle(timeout=3.0)
            self.assertEqual(actor._steer_queue, [])
            self.assertTrue(any(f["event"] == "turn_end" and f.get("turn_id") == "t-steer" for f in self.sink.ws))

        asyncio.run(run())


class BoundedCronSchedulerTest(unittest.TestCase):
    def test_semaphore_bound_timeout_delivery_isolation_and_stop(self) -> None:
        from muse.cron import jobs as cron_jobs
        from muse.cron.scheduler import CronScheduler

        async def run(tmp: Path) -> None:
            with muse_home_override(tmp):
                live, peak, delivered = {"n": 0}, {"n": 0}, []
                gate = asyncio.Event()

                async def fake_run(job: dict[str, Any], prompt: str) -> str:
                    live["n"] += 1
                    peak["n"] = max(peak["n"], live["n"])
                    try:
                        if job["name"] == "slow":
                            await asyncio.sleep(10)
                        await gate.wait()
                        return f"done-{job['name']}"
                    finally:
                        live["n"] -= 1

                async def fake_deliver(job: dict[str, Any], text: str) -> None:
                    if job["name"] == "bad":
                        raise RuntimeError("push down")
                    delivered.append(text)

                names = ["slow", "bad", "a", "b", "c"]
                for name in names:
                    job = cron_jobs.create_job(prompt=name, schedule="0 4 * * 1", name=name, deliver="companion:c1")
                    cron_jobs.trigger_job(job["id"])
                sched = CronScheduler(run_job_fn=fake_run, deliver_fn=fake_deliver, job_timeout_s=0.3)
                launched = await sched.tick_once()
                self.assertEqual(len(launched), 5)
                self.assertEqual(await sched.tick_once(), [])  # running jobs are never double-dispatched
                await asyncio.sleep(0.05)
                self.assertLessEqual(peak["n"], 3)
                gate.set()
                deadline = time.monotonic() + 5
                while sched._inflight and time.monotonic() < deadline:
                    await asyncio.sleep(0.02)
                self.assertLessEqual(peak["n"], 3)
                self.assertEqual(sorted(delivered), ["done-a", "done-b", "done-c"])
                by_name = {j["name"]: j for j in cron_jobs.list_jobs(include_disabled=True)}
                self.assertIn("超时", str(by_name["slow"].get("last_error") or ""))

                # stop() cancels in-flight work instead of hanging on it.
                hang = cron_jobs.create_job(prompt="hang", schedule="0 4 * * 1", name="hang")
                cron_jobs.trigger_job(hang["id"])
                gate.clear()
                sched2 = CronScheduler(run_job_fn=fake_run, job_timeout_s=60)
                await sched2.start()
                for _ in range(100):
                    if sched2._inflight:
                        break
                    await asyncio.sleep(0.01)
                started = time.monotonic()
                await asyncio.wait_for(sched2.stop(), timeout=3.0)
                self.assertLess(time.monotonic() - started, 3.0)
                self.assertFalse(sched2._inflight)

        asyncio.run(run(temp_dir("w8-cron-")))


class ChatFoldersAndBulkTest(unittest.TestCase):
    def setUp(self) -> None:
        self.folder = temp_dir("w8-folders-")
        self.server_mod, self.adapter = _make_stub_adapter(self.folder)
        self.store = self.adapter.store

    def test_store_folder_crud_limits_and_prune_skips_archived(self) -> None:
        f1 = self.store.create_folder("工作", "blue")
        self.assertRegex(f1["id"], r"^fld_[0-9a-f]{12}$")
        self.assertEqual(set(f1), {"id", "name", "color", "order", "created_at"})
        with self.assertRaises(ValueError):
            self.store.create_folder("x" * 25)
        with self.assertRaises(ValueError):
            self.store.create_folder("坏颜色", "pink")
        f2 = self.store.create_folder("生活")
        self.assertEqual(f2["color"], "slate")
        self.assertEqual([f["id"] for f in self.store.reorder_folders([f2["id"], f1["id"]])], [f2["id"], f1["id"]])
        raw = json.loads((self.folder / "chats" / "chat_folders.json").read_text(encoding="utf-8"))
        self.assertEqual(len(raw["folders"]), 2)

        archived_empty = self.store.create()
        self.store.set_archived(archived_empty, True)
        plain_empty = self.store.create()
        removed = self.store.prune_empty(set())
        self.assertIn(plain_empty, removed)
        self.assertNotIn(archived_empty, removed)

    def test_ws_folder_actions_move_bulk_and_sessions_listing(self) -> None:
        main_id = self.store.create()
        side = [self.store.create() for _ in range(3)]
        helper_chat = self.store.create()
        self.store.update_meta(helper_chat, helper="h1")
        for cid in side + [main_id]:
            self.store.append(cid, {"event": "user_message", "text": "hi", "turn_id": "t", "starts_turn": True, "chat_id": cid})
        app = self.server_mod.build_app(self.adapter)
        state_mod = self.server_mod.companion_state
        with mock.patch.object(state_mod, "read_companion_state", return_value={"chat_id": main_id}), \
                TestClient(app, client=("127.0.0.1", 51234), base_url="http://127.0.0.1:8766") as client:
            boot = client.get("/webui/bootstrap").json()
            with client.websocket_connect(f"/ws?token={boot['token']}") as ws:
                _ = ws.receive_json()
                created = _ws_mutation(ws, "companion.chats.change", {"action": "folder_create", "name": "项目", "color": "amber"}, "c1")
                self.assertTrue(created["ok"], created)
                fld = created["result"]["folder"]
                self.assertEqual(created["result"]["folders"][0]["id"], fld["id"])
                self.assertIn("sessions", created["result"])

                moved = _ws_mutation(ws, "companion.chats.change", {
                    "action": "move", "ids": [side[0], f"websocket:{side[1]}", main_id, helper_chat, "nope"], "folder_id": fld["id"],
                }, "m1")["result"]
                self.assertEqual(moved["changed"], [side[0], side[1]])
                self.assertEqual(sorted(moved["skipped"]), sorted([main_id, helper_chat, "nope"]))
                rows = {r["key"]: r for r in moved["sessions"]}
                self.assertEqual(rows[f"websocket:{side[0]}"]["folder_id"], fld["id"])
                self.assertIsNone(rows[f"websocket:{side[2]}"]["folder_id"])

                renamed = _ws_mutation(ws, "companion.chats.change", {"action": "folder_rename", "id": fld["id"], "name": "新项目"}, "r1")
                self.assertEqual(renamed["result"]["folder"]["name"], "新项目")
                self.assertEqual(renamed["result"]["folder"]["color"], "amber")
                missing = _ws_mutation(ws, "companion.chats.change", {"action": "folder_rename", "folder_id": "fld_000000000000", "name": "x"}, "r2")
                self.assertFalse(missing["ok"])

                bulk = _ws_mutation(ws, "companion.chats.change", {"action": "bulk", "ids": [side[0], main_id], "op": "archive"}, "b1")["result"]
                self.assertEqual((bulk["changed"], bulk["skipped"]), ([side[0]], [main_id]))
                self.assertIn("folders", bulk)
                self.assertTrue(self.store.meta(side[0]).get("archived"))
                bad_op = _ws_mutation(ws, "companion.chats.change", {"action": "bulk", "ids": [side[0]], "op": "explode"}, "b2")
                self.assertFalse(bad_op["ok"])

                deleted = _ws_mutation(ws, "companion.chats.change", {"action": "bulk", "ids": [side[2]], "op": "delete"}, "b3")["result"]
                self.assertEqual(deleted["changed"], [side[2]])
                self.assertFalse(self.store.exists(side[2]))

                gone = _ws_mutation(ws, "companion.chats.change", {"action": "folder_delete", "folder_id": fld["id"]}, "d1")["result"]
                self.assertEqual(gone["folders"], [])
                self.assertTrue(self.store.exists(side[1]))
                self.assertIsNone(next(r for r in gone["sessions"] if r["key"] == f"websocket:{side[1]}")["folder_id"])

                pinned = _ws_mutation(ws, "companion.chats.change", {"id": side[1], "action": "pin", "pinned": True}, "p1")["result"]
                self.assertIn("folders", pinned)

            headers = {"Authorization": f"Bearer {boot['api_token']}"}
            listing = client.get("/api/sessions", headers=headers).json()
            self.assertEqual(listing["folders"], [])
            self.assertTrue(all("folder_id" in r for r in listing["sessions"]))


if __name__ == "__main__":
    unittest.main()
