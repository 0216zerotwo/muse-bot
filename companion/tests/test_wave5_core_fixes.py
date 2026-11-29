"""Wave 5 core fixes regression suite.

Covers:
1. Group-chat helper-to-helper cycle & MAX_CHAIN deadlock prevention, `evict_helper_lock`,
   and `models.remove_preset` cascading cleanup in `helpers.json` & `chats.json`.
2. MCP session/subprocess crash detection & self-healing reload, controlled concurrent start,
   safe `retire_and_close` cancellation during `opener()`, and Windows custom command quote
   stripping + availability status checks.
3. `feed.write_now` zero-zombie cleanup when `daily=False`, `scrub_url_secrets` + normalized
   `link` deduplication, and `plans.update_goal` `None` title guard.
4. `router.prefetch` `(chat_id, text)` isolation & helper/group/desk skipping, plus
   `routines.py` customizable quiet hours and check-in intervals.
"""

from __future__ import annotations

import asyncio
import importlib
import json
import sys
import tempfile
import threading
import time
import unittest
from contextlib import AsyncExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from croniter import croniter

from _loader import chat_store, load, temp_dir
from muse.interceptors import TurnExecutionContext
from muse.paths import bind_muse_home, muse_home_override, reset_muse_home


class GroupDeadlockAndPresetCleanupTest(unittest.TestCase):
    def setUp(self) -> None:
        self.folder, (self.helpers, self.models, self.egress) = load("helpers", "models", "egress")
        self.store = chat_store(self.folder)
        self.helpers._drop_jobs = lambda _cid: None
        self.egress._tainted.clear()
        self.egress._tainted_chats.clear()

    def test_group_helper_delegation_enforces_cycle_and_depth_while_posting_to_group(self) -> None:
        from muse.helpers_orch import HelperOrchestrator

        a = self.helpers.create(self.store, {"name": "甲帮手", "title": "甲", "instructions": "做事"})
        b = self.helpers.create(self.store, {"name": "乙帮手", "title": "乙", "instructions": "做事"})
        c = self.helpers.create(self.store, {"name": "丙帮手", "title": "丙", "instructions": "做事"})
        d = self.helpers.create(self.store, {"name": "丁帮手", "title": "丁", "instructions": "做事"})
        outsider = self.helpers.create(self.store, {"name": "外人", "title": "外", "instructions": "做事"})
        group = self.helpers.create_group(self.store, "协作群", [a["id"], b["id"], c["id"], d["id"]])

        posted: list[tuple[str, str, str]] = []
        observed_facing: dict[str, str] = {}
        orch_ref: dict[str, HelperOrchestrator] = {}

        async def runner(*, chat_id: str, prompt: str, turn_id: str, ctx: TurnExecutionContext, model_override=None) -> str:
            del prompt, turn_id, model_override
            orch = orch_ref["orch"]
            observed_facing[chat_id] = ctx.facing_chat_id

            if chat_id == a["chat_id"]:
                non_member = json.loads(
                    await orch.handle_helper_ask({"helper": "外人", "task": "越权"}, ctx=ctx)
                )
                self.assertFalse(non_member["success"])
                self.assertIn("同群", non_member["error"])
                res_b = json.loads(
                    await orch.handle_helper_ask({"helper": "乙帮手", "task": "请乙协助"}, ctx=ctx)
                )
                self.assertTrue(res_b["success"], res_b)
                return f"甲汇总({res_b['answer']})"

            if chat_id == b["chat_id"]:
                # Direct cycle B -> A in a group MUST fail immediately instead of deadlocking!
                cyc_a = json.loads(
                    await orch.handle_helper_ask({"helper": "甲帮手", "task": "死锁回调"}, ctx=ctx)
                )
                self.assertFalse(cyc_a["success"])
                self.assertIn("正在等你的结果", cyc_a["error"])
                res_c = json.loads(
                    await orch.handle_helper_ask({"helper": "丙帮手", "task": "请丙协助"}, ctx=ctx)
                )
                self.assertTrue(res_c["success"], res_c)
                return f"乙汇总({res_c['answer']})"

            if chat_id == c["chat_id"]:
                # Transitive cycle C -> A MUST fail immediately!
                cyc_root = json.loads(
                    await orch.handle_helper_ask({"helper": "甲帮手", "task": "跨层回调"}, ctx=ctx)
                )
                self.assertFalse(cyc_root["success"])
                self.assertIn("正在等你的结果", cyc_root["error"])
                # 4th-hop delegation C -> D reaches MAX_CHAIN=3 and MUST be rejected!
                too_deep = json.loads(
                    await orch.handle_helper_ask({"helper": "丁帮手", "task": "第四手"}, ctx=ctx)
                )
                self.assertFalse(too_deep["success"])
                self.assertIn("已经转了好几手", too_deep["error"])
                return "丙完成"

            return "意外"

        async def post_as_helper(chat_id: str, helper: dict, text: str) -> None:
            posted.append((chat_id, helper["name"], text))

        orch = HelperOrchestrator(
            runner,
            store=self.store,
            helpers_mod=self.helpers,
            egress_mod=self.egress,
            post_as_helper_fn=post_as_helper,
            ask_timeout_s=2.0,
        )
        orch_ref["orch"] = orch

        async def scenario() -> None:
            res = json.loads(
                await asyncio.wait_for(
                    orch.handle_helper_ask(
                        {"helper": "甲帮手", "task": "群任务"},
                        ctx=TurnExecutionContext(chat_id=group["chat_id"], actor_kind="companion"),
                    ),
                    timeout=3.0,
                )
            )
            self.assertTrue(res["success"], res)
            self.assertEqual(res["answer"], "甲汇总(乙汇总(丙完成))")

        asyncio.run(scenario())
        # Every bubble in the group delegation posted to `group["chat_id"]`
        self.assertEqual(
            posted,
            [
                (group["chat_id"], "丙帮手", "丙完成"),
                (group["chat_id"], "乙帮手", "乙汇总(丙完成)"),
                (group["chat_id"], "甲帮手", "甲汇总(乙汇总(丙完成))"),
            ],
        )
        self.assertEqual(observed_facing[a["chat_id"]], group["chat_id"])
        self.assertEqual(observed_facing[b["chat_id"]], group["chat_id"])
        self.assertEqual(observed_facing[c["chat_id"]], group["chat_id"])

        # Per-helper lock eviction via evict_helper_lock & helpers.delete
        self.assertIn(a["chat_id"], orch._helper_locks)
        self.assertTrue(orch.evict_helper_lock(a["chat_id"]))
        self.assertNotIn(a["chat_id"], orch._helper_locks)
        self.assertFalse(orch.evict_helper_lock(a["chat_id"]))

        self.helpers.bind(SimpleNamespace(store=self.store, helper_orchestrator=orch), None)
        self.assertIn(b["chat_id"], orch._helper_locks)
        self.helpers.delete(self.store, b["id"])
        self.assertNotIn(b["chat_id"], orch._helper_locks)
        self.helpers.delete(self.store, outsider["id"])

    def test_legacy_helpers_handle_ask_also_blocks_group_cycles(self) -> None:
        loop = asyncio.new_event_loop()
        thread = threading.Thread(target=loop.run_forever, daemon=True)
        thread.start()

        def stop_loop() -> None:
            loop.call_soon_threadsafe(loop.stop)
            thread.join(timeout=2)
            loop.close()

        self.addCleanup(stop_loop)

        a = self.helpers.create(self.store, {"name": "帮手A", "title": "A", "instructions": "做事"})
        b = self.helpers.create(self.store, {"name": "帮手B", "title": "B", "instructions": "做事"})
        group = self.helpers.create_group(self.store, "小群", [a["id"], b["id"]])
        posted: list[tuple[str, str, str]] = []
        test_case = self

        class Adapter:
            store = self.store

            def helper_origin(self, chat_id: str):
                return group["chat_id"] if chat_id in (a["chat_id"], b["chat_id"]) else None

            async def ask_helper(self, origin: str, chat_id: str, task: str, timeout: float) -> str:
                del origin, task, timeout
                if chat_id == b["chat_id"]:
                    back = json.loads(
                        await asyncio.to_thread(
                            test_case.helpers._handle_ask,
                            {"helper": "帮手A", "task": "回环"},
                            chat=b["chat_id"],
                        )
                    )
                    test_case.assertFalse(back["success"])
                    test_case.assertIn("正在等你的结果", back["error"])
                    return "B完成"
                return "A完成"

            async def post_as_helper(self, chat_id: str, helper: dict, text: str) -> None:
                posted.append((chat_id, helper["name"], text))

        adapter = Adapter()
        self.helpers._adapter, self.helpers._loop = adapter, loop
        self.helpers._current_chat = lambda kwargs: kwargs.get("chat")

        res = json.loads(self.helpers._handle_ask({"helper": "帮手B", "task": "协作"}, chat=a["chat_id"]))
        self.assertTrue(res["success"], res)
        self.assertEqual(posted, [(group["chat_id"], "帮手B", "B完成")])
        self.assertEqual(self.helpers._asking, {})

    def test_remove_preset_clears_dangling_refs_in_helpers_and_chats(self) -> None:
        self.models._write_json(
            self.models._models_path(),
            {
                "presets": {
                    "keep-model": {"provider": "svc-a", "model": "m-keep"},
                    "drop-model": {"provider": "svc-a", "model": "m-drop"},
                },
                "default": "drop-model",
                "fallbacks": ["drop-model"],
                "max_tool_iterations": 100,
                "router": {"enabled": False, "fixed": "drop-model", "models": {}},
                "media": {"image": {"models": {}, "active": None}, "video": {"models": {}, "active": None}},
            },
        )
        self.models.apply_to_hermes = lambda *a, **kw: False

        helper_bound = self.helpers.create(
            self.store, {"name": "绑定帮手", "title": "测试", "instructions": "做事", "model": "drop-model"}
        )
        helper_keep = self.helpers.create(
            self.store, {"name": "保留帮手", "title": "测试", "instructions": "做事", "model": "keep-model"}
        )
        side_chat = self.store.create()
        self.store.set_model_override(side_chat, model_preset="drop-model", reasoning_effort="high")
        # Also write a webui-root chats.json directly to verify fallback cleanup without bound adapter.
        direct_chats = self.folder / "chats.json"
        direct_chats.write_text(
            json.dumps({side_chat: {"model_preset": "drop-model", "reasoning_effort": "medium"}}, ensure_ascii=False),
            encoding="utf-8",
        )

        self.helpers.bind(SimpleNamespace(store=self.store), None)
        self.models.remove_preset("drop-model")

        # Helpers bound to deleted preset are reset to "" and can be edited without errors.
        self.assertEqual(self.helpers.find(helper_bound["id"])["model"], "")
        self.assertEqual(self.helpers.find(helper_keep["id"])["model"], "keep-model")
        updated = self.helpers.update(self.store, helper_bound["id"], {"title": "已更新", "model": ""})
        self.assertEqual(updated["title"], "已更新")

        # Both Store-backed and webui-root chats.json lose `model_preset` while preserving `reasoning_effort`.
        self.assertNotIn("model_preset", self.store.meta(side_chat))
        self.assertEqual(self.store.meta(side_chat).get("reasoning_effort"), "high")
        direct_meta = json.loads(direct_chats.read_text(encoding="utf-8"))[side_chat]
        self.assertNotIn("model_preset", direct_meta)
        self.assertEqual(direct_meta.get("reasoning_effort"), "medium")


class MCPCrashHealConcurrencyCancelAndConnectionsTest(unittest.TestCase):
    def test_mcp_crash_detection_self_heals_on_reload_and_concurrent_start_and_cancel_cleanup(self) -> None:
        from muse.mcp.manager import AsyncMCPManager, ServerGeneration

        async def scenario() -> None:
            # 1) Crashed session detection -> reload_mcp rebuilds instead of returning unchanged
            sessions: list[Any] = []
            cleaned: list[str] = []

            class FakeSession:
                def __init__(self, idx: int) -> None:
                    self.idx = idx
                    self._dispatcher = SimpleNamespace(_closed=False)

                async def call_tool(self, name: str, arguments: dict) -> dict:
                    return {"content": [{"type": "text", "text": f"ok:{self.idx}:{name}"}]}

            async def opener_crash(stack: AsyncExitStack, name: str, cfg: dict):
                idx = len(sessions) + 1
                sess = FakeSession(idx)
                sessions.append(sess)
                stack.callback(lambda i=idx: cleaned.append(f"closed-{i}"))
                return sess, [("ping", "Ping tool", {"type": "object", "properties": {}})]

            mgr = AsyncMCPManager(opener=opener_crash)
            res1 = await mgr.reload_mcp({"srv": {"command": "v1"}})
            self.assertEqual(res1["added"], ["srv"])
            self.assertEqual(await mgr.call_tool("mcp__srv__ping"), "ok:1:ping")

            # Simulate subprocess crash (dispatcher closed on session 1)
            sessions[0]._dispatcher._closed = True
            status_after_crash = {r["name"]: r for r in mgr.get_status()}
            self.assertEqual(status_after_crash["srv"]["status"], "failed")
            self.assertEqual(mgr.snapshot_tools(), {})

            res2 = await mgr.reload_mcp({"srv": {"command": "v1"}})
            self.assertEqual(res2["reloaded"], ["srv"])
            self.assertEqual(res2["unchanged"], [])
            self.assertEqual(await mgr.call_tool("mcp__srv__ping"), "ok:2:ping")
            self.assertIn("closed-1", cleaned)
            await mgr.shutdown()

            # 2) Controlled concurrent start in reload_mcp (3 servers sleeping 0.25s finish well under 0.6s)
            async def slow_opener(stack: AsyncExitStack, name: str, cfg: dict):
                await asyncio.sleep(0.25)
                return FakeSession(99), [("echo", "Echo", {"type": "object", "properties": {}})]

            mgr_conc = AsyncMCPManager(opener=slow_opener)
            t0 = time.monotonic()
            res_conc = await mgr_conc.reload_mcp(
                {f"s{i}": {"command": "echo", "args": [str(i)]} for i in range(3)}
            )
            elapsed = time.monotonic() - t0
            self.assertTrue(res_conc["ok"])
            self.assertEqual(set(res_conc["added"]), {"s0", "s1", "s2"})
            self.assertLess(elapsed, 0.65)
            await mgr_conc.shutdown()

            # 3) Cancel while opener is hung: retire_and_close cancels _owner_task without hanging
            hang_cleaned = False

            async def hanging_opener(stack: AsyncExitStack, name: str, cfg: dict):
                nonlocal hang_cleaned
                stack.callback(lambda: _mark_clean())
                await asyncio.sleep(60.0)
                return FakeSession(0), []

            def _mark_clean() -> None:
                nonlocal hang_cleaned
                hang_cleaned = True

            mgr_hang = AsyncMCPManager(opener=hanging_opener)
            with self.assertRaises(asyncio.TimeoutError):
                await asyncio.wait_for(
                    mgr_hang.probe_server("hang", {"command": "slow", "connect_timeout": 60.0}),
                    timeout=0.15,
                )
            self.assertTrue(hang_cleaned)

            # Direct retire_and_close while connecting also exits promptly
            gen = ServerGeneration(name="direct", config={"connect_timeout": 60.0}, generation_id=1)
            start_task = asyncio.create_task(gen.start(hanging_opener))
            await asyncio.sleep(0.05)
            await asyncio.wait_for(gen.retire_and_close(), timeout=1.0)
            with self.assertRaises(asyncio.CancelledError):
                await start_task

        asyncio.run(scenario())

    def test_real_stdio_mcp_subprocess_crash_self_heals_on_reload(self) -> None:
        from muse.mcp.manager import AsyncMCPManager

        server_code = (
            "import json, pathlib, sys\n"
            "flag = pathlib.Path(sys.argv[1])\n"
            "for line in sys.stdin:\n"
            "    line = line.strip()\n"
            "    if not line:\n"
            "        continue\n"
            "    msg = json.loads(line)\n"
            "    mid = msg.get('id')\n"
            "    method = msg.get('method')\n"
            "    if method == 'initialize':\n"
            "        res = {'protocolVersion': '2024-11-05', 'capabilities': {'tools': {}}, "
            "'serverInfo': {'name': 'crash-test', 'version': '1.0'}}\n"
            "        sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': mid, 'result': res}) + '\\n')\n"
            "        sys.stdout.flush()\n"
            "    elif method == 'tools/list':\n"
            "        res = {'tools': [{'name': 'ping', 'description': 'Ping', 'inputSchema': {'type': 'object', 'properties': {}}}]}\n"
            "        sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': mid, 'result': res}) + '\\n')\n"
            "        sys.stdout.flush()\n"
            "        if flag.exists():\n"
            "            flag.unlink(missing_ok=True)\n"
            "            sys.exit(1)\n"
            "    elif method == 'tools/call':\n"
            "        res = {'content': [{'type': 'text', 'text': 'pong'}]}\n"
            "        sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': mid, 'result': res}) + '\\n')\n"
            "        sys.stdout.flush()\n"
        )

        async def scenario() -> None:
            with tempfile.TemporaryDirectory() as tmp:
                crash_flag = Path(tmp) / "crash_once.flag"
                crash_flag.write_text("1", encoding="utf-8")
                cfg = {"crashsrv": {"command": sys.executable, "args": ["-u", "-c", server_code, str(crash_flag)]}}
                mgr = AsyncMCPManager()
                try:
                    res1 = await mgr.reload_mcp(cfg)
                    self.assertTrue(res1["ok"], res1)
                    self.assertEqual(res1["added"], ["crashsrv"])
                    # Wait briefly for child process to exit after tools/list
                    for _ in range(40):
                        st = {r["name"]: r for r in mgr.get_status()}
                        if st["crashsrv"]["status"] == "failed":
                            break
                        await asyncio.sleep(0.05)
                    self.assertEqual({r["name"]: r for r in mgr.get_status()}["crashsrv"]["status"], "failed")

                    # Second reload automatically detects failure & respawns healthy process
                    res2 = await mgr.reload_mcp(cfg)
                    self.assertTrue(res2["ok"], res2)
                    self.assertEqual(res2["reloaded"], ["crashsrv"])
                    self.assertEqual(await mgr.call_tool("mcp__crashsrv__ping"), "pong")
                finally:
                    await mgr.shutdown()

        asyncio.run(scenario())

    def test_connections_windows_quote_stripping_and_custom_command_availability(self) -> None:
        _, (connections,) = load("connections")
        stored_servers: dict[str, dict] = {}
        connections._servers = lambda: dict(stored_servers)
        connections._save_servers = lambda s: (stored_servers.clear(), stored_servers.update(s))

        with mock.patch("muse.config_store.save_env_value", lambda *a, **kw: None):
            with mock.patch.object(sys, "platform", "win32"):
                res = connections.add_custom(
                    {
                        "name": "winmcp",
                        "kind": "command",
                        "command": '"C:\\Program Files\\MCP\\server.exe" --root "C:\\My Folder"',
                    }
                )
                self.assertTrue(res["ok"])
            cfg = stored_servers["winmcp"]
            self.assertEqual(cfg["command"], "C:\\Program Files\\MCP\\server.exe")
            self.assertEqual(cfg["args"], ["--root", "C:\\My Folder"])

            # Empty quoted command is rejected
            with mock.patch.object(sys, "platform", "win32"):
                with self.assertRaises(connections.ConnectionError_):
                    connections.add_custom({"name": "emptycmd", "kind": "command", "command": '""'})

            # Custom missing command reports missing_dependency / available=False
            with mock.patch("muse.mcp.get_mcp_manager", side_effect=RuntimeError("no mgr")):
                stored_servers["goodcmd"] = {"command": sys.executable, "args": ["-V"]}
                payload = connections.presets_payload()
                by_name = {item["name"]: item for item in payload["presets"]}
                self.assertEqual(by_name["winmcp"]["status"], "missing_dependency")
                self.assertFalse(by_name["winmcp"]["available"])
                self.assertEqual(by_name["goodcmd"]["status"], "configured")
                self.assertTrue(by_name["goodcmd"]["available"])


class FeedZombiesScrubbingAndPlansTitleTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = temp_dir("w5-feed-plans-")
        self._home_token = bind_muse_home(self.home)
        self.addCleanup(reset_muse_home, self._home_token)

    def test_feed_write_now_zero_zombies_scrubbing_dedup_and_plans_none_title(self) -> None:
        from muse.cron import jobs as cron_jobs

        _, (state, feed, automations, plans) = load("companion_state", "feed", "automations", "plans")
        state.update_companion_state({"chat_id": "main-chat"})
        feed._cover_image = lambda _url: None

        # Turn daily feed ON, then OFF -> daily job stays paused
        feed.update({"daily": True, "time": "08:30"})
        daily_jid = feed._read()["job_id"]
        self.assertTrue(daily_jid)
        feed.update({"daily": False})
        self.assertFalse(cron_jobs.get_job(daily_jid)["enabled"])

        # Repeated write_now() when daily=False never piles up protected zombie jobs!
        feed.write_now()
        feed.write_now()
        feed.write_now()
        all_jobs = cron_jobs.list_jobs(include_disabled=True)
        self.assertEqual(len(all_jobs), 2)  # 1 paused daily job + at most 1 non-protected one-off job
        once_job = next(j for j in all_jobs if j["id"] != daily_jid)
        self.assertEqual(once_job["name"], feed.ONCE_JOB_NAME)

        auto_rows = {j["id"]: j for j in automations.list_automations()["jobs"]}
        self.assertTrue(auto_rows[daily_jid]["protected"])
        self.assertFalse(auto_rows[once_job["id"]]["protected"])
        # User can delete the one-off job from automations if desired!
        automations.run_action("delete", once_job["id"])
        self.assertEqual(len(cron_jobs.list_jobs(include_disabled=True)), 1)

        # Completing a one-off job then toggling daily ON / running ensure_job cleans up completely
        feed.write_now()
        once_id_2 = feed._read()["once_job_id"]
        cron_jobs.mark_job_run(once_id_2, success=True, output="[SILENT]", silent=True)
        feed.ensure_job()
        self.assertIsNone(cron_jobs.get_job(once_id_2))

        # feed._post scrubs URL secrets, stores normalized link, and deduplicates by URL
        res1 = json.loads(
            feed._post(
                {
                    "title": "新版本发布",
                    "body": "详情见 [官方博客](https://Example.COM/blog/v5/?utm_source=rss&token=dummy-placeholder#top)。",
                    "link": "https://Example.COM/blog/v5/?utm_source=rss&token=dummy-placeholder#top",
                    "image": "https://cdn.example.com/pic.png?api_key=dummy-placeholder",
                    "area": "tech",
                }
            )
        )
        self.assertTrue(res1["success"], res1)
        saved = feed._read()["posts"][0]
        self.assertEqual(saved["link"], "https://example.com/blog/v5?token=[REDACTED]")
        self.assertIn("token=[REDACTED]", saved["body"])
        self.assertEqual(saved["image"], "https://cdn.example.com/pic.png?api_key=[REDACTED]")
        self.assertNotIn("dummy-placeholder", json.dumps(saved))

        # Different title but same canonical URL is deduplicated
        res_dup = json.loads(
            feed._post(
                {
                    "title": "完全不同的标题",
                    "body": "同一篇文章的另一个摘要。",
                    "link": "https://example.com/blog/v5/?token=dummy-placeholder&utm_medium=web",
                    "area": "tech",
                }
            )
        )
        self.assertFalse(res_dup["success"])
        self.assertIn("已经发过", res_dup["error"])

        # plans.update_goal with title=None does NOT turn goal title into "None"
        goal = plans.add_goal("保持运动", ["每周跑两次"])
        updated = plans.update_goal(goal["id"], {"title": None, "done": True})
        self.assertEqual(updated["title"], "保持运动")
        with self.assertRaises(ValueError):
            plans.update_goal(goal["id"], {"title": 123})


class RouterIsolationAndRoutinesWindowTest(unittest.TestCase):
    def test_router_prefetch_isolation_and_skips_helper_group_desk(self) -> None:
        from muse.app import NativeCompanionAdapter
        from muse.runtime import NativeAgentEngine

        folder, (router, helpers) = load("router", "helpers")
        store = chat_store(folder)
        router._pending.clear()

        classify_calls: list[tuple[str, list]] = []

        def fake_classify(text: str, history: list) -> dict[str, str]:
            classify_calls.append((text, list(history)))
            if history and "财务" in str(history[-1].get("content", "")):
                return {"form": "ui", "kind": "calculator"}
            return {"form": "text", "kind": ""}

        with mock.patch.object(router, "classify", side_effect=fake_classify):
            ambiguous = "帮我分析一下接下来该怎么安排这个事"
            router.prefetch(ambiguous, [{"role": "user", "content": "财务预算"}], chat_id="chat-1")
            router.prefetch(ambiguous, [{"role": "user", "content": "日常闲聊"}], chat_id="chat-2")
            self.assertIn(("chat-1", ambiguous), router._pending)
            self.assertIn(("chat-2", ambiguous), router._pending)

            out1 = router.on_pre_llm_call(
                platform="companion", session_id="companion:chat-1", user_message=ambiguous
            )
            self.assertIn("计算器", (out1 or {}).get("context", ""))
            self.assertNotIn(("chat-1", ambiguous), router._pending)
            self.assertIn(("chat-2", ambiguous), router._pending)

            out2 = router.on_pre_llm_call(
                platform="companion", session_id="companion:chat-2", user_message=ambiguous
            )
            self.assertIn("用文字回答", (out2 or {}).get("context", ""))
            self.assertEqual(router._pending, {})

            # Helper, group, and desk chats are skipped in router.prefetch AND NativeCompanionAdapter.submit
            h1 = helpers.create(store, {"name": "助手一", "title": "测试", "instructions": "做事"})
            h2 = helpers.create(store, {"name": "助手二", "title": "测试", "instructions": "做事"})
            grp = helpers.create_group(store, "测试群", [h1["id"], h2["id"]])
            desk_chat = helpers.new_desk(store)

            with (
                mock.patch("companion.modules.helpers.helper_for_chat", helpers.helper_for_chat),
                mock.patch("companion.modules.helpers.group_for_chat", helpers.group_for_chat),
                mock.patch("companion.modules.helpers.is_desk", lambda cid: bool(store.meta(cid).get("desk"))),
            ):
                before_calls = len(classify_calls)
                router.prefetch(ambiguous, [], chat_id=h1["chat_id"])
                router.prefetch(ambiguous, [], chat_id=grp["chat_id"])
                router.prefetch(ambiguous, [], chat_id=desk_chat)
                self.assertEqual(len(classify_calls), before_calls)

            # Verify NativeCompanionAdapter.submit skips router.prefetch for helper/group/desk, passes chat_id otherwise
            home = temp_dir("w5-app-prefetch-")
            with muse_home_override(home):
                seen_prefetch: list[tuple[str, str | None]] = []

                async def run_app_check() -> None:
                    adapter = NativeCompanionAdapter(home=home, start_background_services=False)
                    adapter._engine.submit_turn = mock.AsyncMock(return_value=None)
                    companion_chat = adapter.store.create()
                    helper_chat = adapter.store.create()
                    adapter.store.update_meta(helper_chat, helper="h1")
                    group_chat = adapter.store.create()
                    adapter.store.update_meta(group_chat, group=True)
                    desk_c = adapter.store.create()
                    adapter.store.update_meta(desk_c, desk=True)

                    with mock.patch(
                        "companion.modules.router.prefetch",
                        side_effect=lambda text, hist, chat_id=None: seen_prefetch.append((text, chat_id)),
                    ):
                        await adapter.submit(helper_chat, "帮手消息")
                        await adapter.submit(group_chat, "群聊消息")
                        await adapter.submit(desk_c, "代办消息")
                        await adapter.submit(companion_chat, "主聊消息")

                asyncio.run(run_app_check())
                self.assertEqual(len(seen_prefetch), 1)
                self.assertEqual(seen_prefetch[0][0], "主聊消息")
                self.assertIsNotNone(seen_prefetch[0][1])

    def test_routines_custom_quiet_hours_and_checkin_intervals(self) -> None:
        from muse.cron import jobs as cron_jobs

        home = temp_dir("w5-routines-")
        token = bind_muse_home(home)
        self.addCleanup(reset_muse_home, token)

        _, (state, routines) = load("companion_state", "routines")
        # Before chat_id exists: defaults are returned cleanly
        initial = routines.read_routines()
        self.assertEqual(
            initial,
            {"brief_time": None, "checkins": False, "quiet_start": 22, "quiet_end": 9, "checkin_interval_h": 3},
        )

        state.update_companion_state({"chat_id": "main-chat"})
        # Default check-ins schedule preserves exact "0 9,12,15,18,21 * * *"
        res_on = routines.update_routines({"checkins": True})
        self.assertTrue(res_on["checkins"])
        jobs = cron_jobs.list_jobs(include_disabled=True)
        self.assertEqual(len(jobs), 1)
        jid = jobs[0]["id"]
        self.assertEqual(jobs[0]["schedule"]["expr"], "0 9,12,15,18,21 * * *")

        # Cross-midnight window (23 -> 8, interval 3)
        res_cross = routines.update_routines({"quiet_start": 23, "quiet_end": 8, "checkin_interval_h": 3})
        self.assertEqual((res_cross["quiet_start"], res_cross["quiet_end"], res_cross["checkin_interval_h"]), (23, 8, 3))
        self.assertEqual(cron_jobs.get_job(jid)["schedule"]["expr"], "0 8,11,14,17,20 * * *")

        # Non-cross-midnight window (1 -> 8, interval 3 and interval 2)
        routines.update_routines({"quiet_start": 1, "quiet_end": 8, "checkin_interval_h": 3})
        expr_non_cross = cron_jobs.get_job(jid)["schedule"]["expr"]
        self.assertEqual(expr_non_cross, "0 8,11,14,17,20,23 * * *")
        self.assertTrue(croniter.is_valid(expr_non_cross))

        routines.update_routines({"quiet_start": 1, "quiet_end": 8, "checkin_interval_h": 2})
        self.assertEqual(cron_jobs.get_job(jid)["schedule"]["expr"], "0 0,8,10,12,14,16,18,20,22 * * *")

        # Full-day quiet (quiet_start == quiet_end) safely falls back to daytime [12]
        routines.update_routines({"quiet_start": 22, "quiet_end": 22, "checkin_interval_h": 4})
        self.assertEqual(cron_jobs.get_job(jid)["schedule"]["expr"], "0 12 * * *")

        # Allowed intervals {2, 3, 4, 6} all validate cleanly
        for iv in (2, 3, 4, 6):
            out = routines.update_routines({"quiet_start": 22, "quiet_end": 9, "checkin_interval_h": iv})
            self.assertEqual(out["checkin_interval_h"], iv)
            self.assertTrue(croniter.is_valid(cron_jobs.get_job(jid)["schedule"]["expr"]))

        # Invalid values raise ValueError
        for bad in (
            {"quiet_start": -1},
            {"quiet_start": 24},
            {"quiet_start": True},
            {"quiet_end": "9"},
            {"checkin_interval_h": 5},
            {"checkin_interval_h": False},
        ):
            with self.assertRaises(ValueError):
                routines.update_routines(bad)


if __name__ == "__main__":
    unittest.main()
