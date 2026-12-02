#!/usr/bin/env python3
"""Real-browser full-stack E2E verification for Muse Bot Web Companion.

Starts an isolated `musebot serve` process in a temporary `MUSE_HOME` backed by an
in-process threaded Mock OpenAI SSE server, pairs via a real `#pair=` code, and drives
headless Chromium through the core Companion workflows while enforcing zero page errors,
zero console errors, and zero local HTTP 5xx responses.
"""

from __future__ import annotations

import contextlib
import html
import http.server
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from playwright.sync_api import ConsoleMessage, Error as PlaywrightError, Page, Response, sync_playwright

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

REPO_ROOT = Path(__file__).resolve().parents[2]
WEB_DIST = REPO_ROOT / "web" / "dist"
PLACEHOLDER_API_KEY = "sk-test-placeholder"

MOCK_REASONING_TEXT = (
    "先检查前端富文本表格、KaTeX 公式、C++ 代码块与 Mermaid 渲染链路，"
    "再确认深度思考过程会在刷新后持久保留并默认折叠。"
)

RICH_MARKDOWN_REPLY = """## 全栈联调验证报告

以下是流式富文本渲染与交互联调结果：

| 模块 | 状态 | 耗时 |
| --- | --- | --- |
| 渲染引擎 | 通过 | 12ms |
| 知识检索 | 通过 | 8ms |

$$
E = mc^2 + \\int_{0}^{1} x^2 \\, dx
$$

```c++
#include <iostream>

int main() {
    std::cout << "Muse Bot E2E Ready\\n";
    return 0;
}
```

```mermaid
graph LR
  A[User] --> B[MuseBot]
  B --> C[Chromium]
```
"""

MOCK_FOLLOWUPS_JSON = json.dumps(
    [
        "帮这段 C++ 代码补上边界单测",
        "把表格改成按耗时升序排列",
        "继续细化 Mermaid 联调流程图",
    ],
    ensure_ascii=False,
)

MOCK_IDEAS_JSON = json.dumps(
    [
        {
            "title": "制定每周技术复盘计划",
            "reason": "结合最近聊过的工程质量话题，固化复盘节奏很有帮助",
            "prompt": "帮我把每周五下午的工程复盘拆解成可执行清单",
        },
        {
            "title": "整理个人知识库核心索引",
            "reason": "按主题归档笔记，后续检索会更精准",
            "prompt": "帮我按主题梳理当前知识库里的核心文档",
        },
    ],
    ensure_ascii=False,
)


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _loopback_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _classify_mock_reply(payload: dict[str, Any]) -> str:
    messages = payload.get("messages") or []
    system_parts: list[str] = []
    all_parts: list[str] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "")
        content = msg.get("content")
        if isinstance(content, list):
            text = "\n".join(
                str(part.get("text") or "")
                for part in content
                if isinstance(part, dict)
            )
        else:
            text = str(content or "")
        all_parts.append(text)
        if role == "system":
            system_parts.append(text)

    sys_blob = "\n".join(system_parts)
    full_blob = "\n".join(all_parts)

    if "后续追问建议" in sys_blob or "JSON 字符串数组" in sys_blob:
        return MOCK_FOLLOWUPS_JSON
    if (
        "只输出一个 JSON 数组" in sys_blob
        or ("主动帮用户做" in sys_blob and '"prompt"' in sys_blob)
    ):
        return MOCK_IDEAS_JSON
    if ("简短标题" in sys_blob or "生成标题" in sys_blob) and len(full_blob) < 2000:
        return "全栈联调测试对话"
    return RICH_MARKDOWN_REPLY


def _split_chunks(text: str, size: int = 36) -> list[str]:
    return [text[idx : idx + size] for idx in range(0, len(text), size)] or [""]


class _MockOpenAIHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        del format, args

    def _send_json(self, body: dict[str, Any], status: int = 200) -> None:
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.rstrip("/") in ("/v1/models", "/models"):
            self._send_json(
                {
                    "object": "list",
                    "data": [
                        {"id": "mock-gpt-4o", "object": "model", "owned_by": "mock"},
                        {"id": "mock-gpt-4o-pro", "object": "model", "owned_by": "mock"},
                    ],
                }
            )
            return
        self._send_json({"ok": True})

    def do_POST(self) -> None:  # noqa: N802
        length = int(self.headers.get("Content-Length") or "0")
        raw_body = self.rfile.read(length) if length > 0 else b"{}"
        try:
            payload = json.loads(raw_body.decode("utf-8", errors="replace"))
        except ValueError:
            payload = {}

        model = str(payload.get("model") or "mock-gpt-4o")
        reply_text = _classify_mock_reply(payload)
        stream = bool(payload.get("stream", False))
        created = int(time.time())

        if not stream:
            assistant_message: dict[str, Any] = {"role": "assistant", "content": reply_text}
            if reply_text == RICH_MARKDOWN_REPLY:
                assistant_message["reasoning_content"] = MOCK_REASONING_TEXT
            self._send_json(
                {
                    "id": "chatcmpl-mock-e2e",
                    "object": "chat.completion",
                    "created": created,
                    "model": model,
                    "choices": [
                        {
                            "index": 0,
                            "message": assistant_message,
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {"prompt_tokens": 32, "completion_tokens": 96, "total_tokens": 128},
                }
            )
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()

        is_first_delta = True
        if reply_text == RICH_MARKDOWN_REPLY:
            for piece in _split_chunks(MOCK_REASONING_TEXT, size=24):
                r_delta: dict[str, Any] = {"reasoning_content": piece}
                if is_first_delta:
                    r_delta["role"] = "assistant"
                    is_first_delta = False
                frame = {
                    "id": "chatcmpl-mock-stream",
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": model,
                    "choices": [{"index": 0, "delta": r_delta, "finish_reason": None}],
                }
                self.wfile.write(f"data: {json.dumps(frame, ensure_ascii=False)}\n\n".encode("utf-8"))
                self.wfile.flush()
                time.sleep(0.01)

        chunks = _split_chunks(reply_text)
        for piece in chunks:
            delta: dict[str, Any] = {"content": piece}
            if is_first_delta:
                delta["role"] = "assistant"
                is_first_delta = False
            frame = {
                "id": "chatcmpl-mock-stream",
                "object": "chat.completion.chunk",
                "created": created,
                "model": model,
                "choices": [{"index": 0, "delta": delta, "finish_reason": None}],
            }
            self.wfile.write(f"data: {json.dumps(frame, ensure_ascii=False)}\n\n".encode("utf-8"))
            self.wfile.flush()
            time.sleep(0.01)

        final_frame = {
            "id": "chatcmpl-mock-stream",
            "object": "chat.completion.chunk",
            "created": created,
            "model": model,
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 32, "completion_tokens": 96, "total_tokens": 128},
        }
        self.wfile.write(f"data: {json.dumps(final_frame, ensure_ascii=False)}\n\n".encode("utf-8"))
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


class MockOpenAIServer:
    def __init__(self, port: int) -> None:
        self.port = port
        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", port), _MockOpenAIHandler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        with contextlib.suppress(Exception):
            self._server.shutdown()
            self._server.server_close()


def _seed_muse_home(muse_home: Path, mock_port: int) -> None:
    companion_dir = muse_home / "companion"
    companion_dir.mkdir(parents=True, exist_ok=True)
    mock_base = f"http://127.0.0.1:{mock_port}/v1"

    config_yaml = (
        "model:\n"
        "  default: mock-gpt-4o\n"
        "  provider: m-mock-gpt\n"
        f"  base_url: {mock_base}\n"
        "  api_mode: chat_completions\n"
        "providers:\n"
        "  openai:\n"
        f"    base_url: {mock_base}\n"
        f"    api_key: {PLACEHOLDER_API_KEY}\n"
        "    api_mode: chat_completions\n"
        "    model: mock-gpt-4o\n"
        "  m-mock-gpt:\n"
        f"    base_url: {mock_base}\n"
        f"    api_key: {PLACEHOLDER_API_KEY}\n"
        "    api_mode: chat_completions\n"
        "    model: mock-gpt-4o\n"
        "  m-mock-pro:\n"
        f"    base_url: {mock_base}\n"
        f"    api_key: {PLACEHOLDER_API_KEY}\n"
        "    api_mode: chat_completions\n"
        "    model: mock-gpt-4o-pro\n"
    )
    (muse_home / "config.yaml").write_text(config_yaml, encoding="utf-8")
    (muse_home / ".env").write_text(f"OPENAI_API_KEY={PLACEHOLDER_API_KEY}\n", encoding="utf-8")

    models_json = {
        "presets": {
            "mock-gpt": {
                "provider": "openai",
                "model": "mock-gpt-4o",
                "vendor": "openai",
                "description": "Local E2E Mock Model",
            },
            "mock-pro": {
                "provider": "openai",
                "model": "mock-gpt-4o-pro",
                "vendor": "openai",
                "description": "Local E2E Pro Mock Model",
            },
        },
        "default": "mock-gpt",
        "fallbacks": [],
        "max_tool_iterations": 20,
        "router": {
            "enabled": False,
            "fixed": None,
            "models": {
                "mock-gpt": {"tier": "balanced", "vision": False},
                "mock-pro": {"tier": "strong", "vision": False},
            },
        },
    }
    (companion_dir / "models.json").write_text(
        json.dumps(models_json, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    now_ms = int(time.time() * 1000)
    now_sec = int(time.time())
    # Seed normal ms post, Unix-seconds post, AND a malformed legacy post (missing title/body/area + null ts)
    # to prove Feed search, filtering, liking, and timestamp grouping never crash or render NaN.
    feed_json = {
        "instructions": "聚焦 AI 推理优化与前端工程实践",
        "daily": False,
        "time": "08:00",
        "generated_at": now_ms,
        "liked": [],
        "discussed": [],
        "removed": [],
        "posts": [
            {
                "id": "feed-ai-1",
                "ts": now_ms - 120_000,
                "title": "端侧推理引擎提速两倍",
                "body": "新一代量化核显著降低显存占用，适合本地长期运行。",
                "area": "ai",
                "image": None,
                "prompt": "怎么在本地环境复现这个提速效果？",
            },
            {
                "id": "feed-tech-sec-2",
                "ts": now_sec - 300,
                "title": "WebKit 搜索框清理样式实践",
                "body": "统一隐藏原生搜索取消按钮后，自定义清除交互更清爽。",
                "area": "tech",
                "image": None,
                "prompt": "还有哪些移动端 WebView 表单兼容细节？",
            },
            {
                "id": "feed-legacy-malformed-3",
                "ts": None,
            },
        ],
    }
    (companion_dir / "feed.json").write_text(
        json.dumps(feed_json, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def _wait_server_ready(base_url: str, proc: subprocess.Popen[str], timeout_s: float = 30.0) -> None:
    opener = _loopback_opener()
    deadline = time.monotonic() + timeout_s
    last_err = ""
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            out = proc.stdout.read() if proc.stdout else ""
            raise RuntimeError(f"musebot serve exited prematurely (code={proc.returncode}):\n{out}")
        try:
            with opener.open(f"{base_url}/companion.html", timeout=2) as resp:
                if resp.status == 200:
                    return
        except Exception as exc:  # noqa: BLE001
            last_err = str(exc)
        time.sleep(0.25)
    raise RuntimeError(f"Timed out waiting for musebot serve at {base_url}: {last_err}")


def _create_pair_link(base_url: str) -> tuple[str, str]:
    opener = _loopback_opener()
    req = urllib.request.Request(f"{base_url}/api/pair/code", data=b"", method="POST")
    with opener.open(req, timeout=10) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    code = str(data["code"])
    link = str(data.get("link") or f"{base_url}/companion.html#pair={code}")
    if "#pair=" not in link:
        link = f"{base_url}/companion.html#pair={code}"
    return code, link


class BrowserWatchdog:
    """Fails immediately on any pageerror, console.error, or local HTTP >= 500."""

    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.failures: list[str] = []

    def attach(self, page: Page, label: str) -> None:
        def on_pageerror(err: Exception) -> None:
            msg = f"[{label}] pageerror: {err}"
            self.failures.append(msg)
            print(f"FATAL {msg}", file=sys.stderr, flush=True)

        def on_console(console_msg: ConsoleMessage) -> None:
            if console_msg.type == "error":
                msg = f"[{label}] console.error: {console_msg.text}"
                self.failures.append(msg)
                print(f"FATAL {msg}", file=sys.stderr, flush=True)

        def on_response(response: Response) -> None:
            if response.url.startswith(self.base_url) and response.status >= 500:
                msg = f"[{label}] local API {response.status}: {response.request.method} {response.url}"
                self.failures.append(msg)
                print(f"FATAL {msg}", file=sys.stderr, flush=True)

        page.on("pageerror", on_pageerror)
        page.on("console", on_console)
        page.on("response", on_response)

    def assert_clean(self, step: str) -> None:
        if self.failures:
            joined = "\n  ".join(self.failures)
            raise RuntimeError(f"Watchdog triggered during '{step}':\n  {joined}")


def _open_settings_section(page: Page, section_name: str) -> None:
    page.get_by_role("button", name="菜单", exact=True).click()
    page.get_by_role("button", name="设置", exact=True).click()
    dialog = page.get_by_role("dialog", name="设置")
    dialog.wait_for(state="visible", timeout=15_000)
    dialog.get_by_role("button", name=re.compile(re.escape(section_name))).first.click()


def _close_open_dialogs(page: Page) -> None:
    for _ in range(4):
        close_btn = page.locator('[role="dialog"] button[aria-label="关闭"]')
        if close_btn.count() == 0:
            break
        close_btn.last.click()
        page.wait_for_timeout(150)


def _run_browser_suite(base_url: str, tmp_dir: Path) -> None:
    watchdog = BrowserWatchdog(base_url)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        try:
            # ── Desktop Full-Stack Flow (a ~ d) ──────────────────────────────
            context = browser.new_context(
                viewport={"width": 1280, "height": 860},
                accept_downloads=True,
                locale="zh-CN",
            )
            page = context.new_page()
            page.set_default_timeout(20_000)
            watchdog.attach(page, "desktop")

            # (a) #pair= QR pairing & skip onboarding
            print("[step a] Pairing via #pair= link and skipping onboarding...", flush=True)
            _, pair_link = _create_pair_link(base_url)
            page.goto(pair_link, wait_until="domcontentloaded")
            skip_btn = page.get_by_role("button", name="跳过", exact=True)
            skip_btn.wait_for(state="visible", timeout=20_000)
            skip_btn.click()

            composer = page.get_by_label("发消息")
            composer.wait_for(state="visible", timeout=20_000)

            # (a.1) Empty chat must never render a duplicate second orange cat below the header pet
            empty_thread = page.get_by_test_id("empty-thread")
            empty_thread.wait_for(state="visible", timeout=10_000)
            assert empty_thread.locator('[data-pet-view="true"]').count() == 0, (
                "EmptyThread must not render a duplicate second pet when MuseHeader pet is visible"
            )
            desktop_pet_count = page.locator('[data-pet-view="true"]').count()
            assert desktop_pet_count == 1, f"Expected exactly 1 pet view in empty chat, got {desktop_pet_count}"
            watchdog.assert_clean("a-pair-and-onboarding")

            # (b) '/' prompt menu + create custom /weekly snippet with {{date}} in Settings + verify expansion
            print("[step b] Testing / prompt menu and custom /weekly snippet creation & {{date}} expansion...", flush=True)
            composer.click()
            composer.fill("/")
            slash_menu = page.locator('ul[aria-label="快捷指令"]')
            slash_menu.wait_for(state="visible", timeout=10_000)
            assert slash_menu.locator("li").count() > 0, "Expected default slash prompt menu items"
            composer.fill("")

            _open_settings_section(page, "快捷提示词")
            prompts_panel = page.get_by_test_id("prompts-panel")
            prompts_panel.wait_for(state="visible", timeout=15_000)
            prompts_panel.get_by_role("button", name="新建").click()

            editor = page.get_by_test_id("snippet-editor-sheet")
            editor.wait_for(state="visible", timeout=10_000)
            editor.get_by_test_id("snippet-var-bar").wait_for(state="visible", timeout=5_000)
            editor.get_by_label("提示词名称").fill("每周复盘模板")
            editor.get_by_label("触发指令").fill("weekly")
            editor.get_by_label("提示词模板内容").fill("请帮我整理 {{date}} 本周进展与风险：{{input}}")
            editor.get_by_role("button", name="创建模板").click()
            page.get_by_test_id("snippet-card-weekly").wait_for(state="visible", timeout=10_000)

            _close_open_dialogs(page)

            composer.wait_for(state="visible", timeout=10_000)
            composer.click()
            composer.fill("/weekly")
            weekly_option = slash_menu.locator("button", has_text="每周复盘模板").first
            weekly_option.wait_for(state="visible", timeout=10_000)
            weekly_option.click()
            today_str = page.evaluate(
                "() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }"
            )
            expanded_val = composer.input_value()
            assert expanded_val == f"请帮我整理 {today_str} 本周进展与风险：", (
                f"Unexpected /weekly {{date}} expansion: {expanded_val!r} (expected date {today_str!r})"
            )
            assert "{{date}}" not in expanded_val, "Dynamic {{date}} placeholder should be expanded"
            watchdog.assert_clean("b-slash-prompts")

            # (c) Send message -> streaming rich text (table, katex-display, c++, Mermaid svg),
            #     Canvas 2.0 1280x860 split view & save clears dirty, per-chat instructions,
            #     regenerate with another model + model_meta badge, and bookmark & jump
            print("[step c] Verifying streaming rich Markdown, Canvas 2.0 split/save, chat instructions, model retry & bookmarks...", flush=True)
            composer.fill("请输出包含表格、公式、C++代码与Mermaid流程图的联调报告")
            page.get_by_role("button", name="发送", exact=True).click()

            # Wait for all streamed rich elements
            table = page.locator('[data-testid="markdown-data-table"] table').first
            table.wait_for(state="visible", timeout=25_000)
            assert "渲染引擎" in (table.text_content() or ""), "Expected GFM table content"

            katex_display = page.locator(".katex-display").first
            katex_display.wait_for(state="visible", timeout=15_000)

            cpp_block = page.locator('[data-language="c++"]').first
            cpp_block.wait_for(state="visible", timeout=15_000)
            assert "Muse Bot E2E Ready" in (cpp_block.text_content() or ""), "Expected C++ code block content"

            # Wait until streaming finishes (stop button disappears) before interacting
            page.locator('button[aria-label="停止"]').wait_for(state="hidden", timeout=20_000)

            mermaid_toggle = page.get_by_role("button", name="展开内联图表").first
            mermaid_toggle.wait_for(state="visible", timeout=10_000)
            mermaid_toggle.click()
            mermaid_svg = page.locator('[data-testid="mermaid-diagram"] svg').first
            mermaid_svg.wait_for(state="visible", timeout=15_000)
            assert (mermaid_svg.inner_html() or "").strip(), "Expected non-empty Mermaid SVG"

            # (c.0) Collapsible ReasoningBlock defaults collapsed after streaming and reveals reasoning on click
            print("[step c.0] Verifying collapsible ReasoningBlock disclosure...", flush=True)
            reasoning_block = page.get_by_test_id("reasoning-block").last
            reasoning_block.wait_for(state="visible", timeout=15_000)
            reasoning_toggle = reasoning_block.get_by_test_id("reasoning-toggle")
            assert reasoning_toggle.get_attribute("aria-expanded") == "false", (
                "Completed ReasoningBlock should default to collapsed"
            )
            assert "已深度思考" in (reasoning_toggle.text_content() or ""), (
                f"Expected collapsed reasoning label, got: {reasoning_toggle.text_content()!r}"
            )
            reasoning_toggle.click()
            assert reasoning_toggle.get_attribute("aria-expanded") == "true"
            reasoning_content = reasoning_block.get_by_test_id("reasoning-content")
            reasoning_content.wait_for(state="visible", timeout=5_000)
            assert "深度思考过程会在刷新后持久保留" in (reasoning_content.text_content() or ""), (
                f"Unexpected reasoning text: {reasoning_content.text_content()!r}"
            )
            reasoning_toggle.click()
            watchdog.assert_clean("c0-reasoning-disclosure")

            # (c.1) 1280x860 Canvas 2.0: 预览 | 编辑 | 分屏 tabs visible, split view + edit + save clears dirty badge
            print("[step c.1] Verifying 1280x860 Canvas split-view tab and save clearing dirty badge...", flush=True)
            page.get_by_role("button", name="在画布中预览").first.click()
            canvas_pane = page.get_by_test_id("artifact-pane-desktop")
            canvas_pane.wait_for(state="visible", timeout=10_000)
            canvas_pane.get_by_role("tab", name="预览").wait_for(state="visible", timeout=5_000)
            canvas_pane.get_by_role("tab", name="编辑").wait_for(state="visible", timeout=5_000)
            split_tab = canvas_pane.get_by_role("tab", name="分屏")
            split_tab.wait_for(state="visible", timeout=5_000)
            split_tab.click()
            canvas_pane.get_by_test_id("artifact-split-view").wait_for(state="visible", timeout=5_000)

            canvas_editor = canvas_pane.get_by_test_id("artifact-code-editor")
            canvas_editor.fill("graph LR\n  A[User] --> B[MuseBot]\n  B --> C[CanvasSplit]\n")
            dirty_badge = canvas_pane.get_by_test_id("artifact-dirty-badge")
            dirty_badge.wait_for(state="visible", timeout=5_000)
            canvas_pane.get_by_role("button", name="存入资源库").click()
            canvas_pane.get_by_role("button", name="已存入资源库").wait_for(state="visible", timeout=10_000)
            dirty_badge.wait_for(state="hidden", timeout=5_000)

            # (c.1b) Draggable split canvas: artifact-resize-handle keyboard (WCAG), pointer drag,
            #        localStorage persistence, double-click reset, and expand toggle preserved
            print("[step c.1b] Verifying artifact-resize-handle keyboard + pointer drag resizing...", flush=True)
            resize_handle = canvas_pane.locator("xpath=..").get_by_test_id("artifact-resize-handle")
            resize_handle.wait_for(state="visible", timeout=5_000)
            assert resize_handle.get_attribute("role") == "separator", "Resize handle must be role=separator"
            assert resize_handle.get_attribute("aria-orientation") == "vertical"
            assert resize_handle.get_attribute("aria-label") == "调整画布宽度"
            assert resize_handle.get_attribute("aria-valuemin") == "32"
            assert resize_handle.get_attribute("aria-valuemax") == "78"
            assert resize_handle.get_attribute("tabindex") == "0", "Resize handle must be keyboard focusable"
            canvas_pane.get_by_test_id("artifact-expand-toggle").wait_for(state="visible", timeout=5_000)

            def _handle_value() -> int:
                return int(resize_handle.get_attribute("aria-valuenow") or "0")

            def _wait_handle_value(expected: int, label: str) -> None:
                deadline = time.time() + 5
                while time.time() < deadline:
                    if _handle_value() == expected:
                        return
                    page.wait_for_timeout(50)
                raise AssertionError(f"{label}: expected aria-valuenow={expected}, got {_handle_value()}")

            def _pane_width_ratio() -> float:
                return float(
                    canvas_pane.evaluate(
                        "el => { const w = el.parentElement; return w.getBoundingClientRect().width"
                        " / w.parentElement.getBoundingClientRect().width * 100; }"
                    )
                )

            default_width = _handle_value()
            assert 32 <= default_width <= 78, f"Unexpected default canvas width: {default_width}"
            resize_handle.focus()
            page.keyboard.press("ArrowLeft")
            _wait_handle_value(min(78, default_width + 4), "ArrowLeft widens canvas by 4%")
            page.keyboard.press("ArrowRight")
            page.keyboard.press("ArrowRight")
            _wait_handle_value(max(32, default_width - 4), "ArrowRight narrows canvas by 4%")
            page.keyboard.press("Home")
            _wait_handle_value(32, "Home jumps to minimum width")
            page.wait_for_timeout(300)  # let the width transition settle
            assert abs(_pane_width_ratio() - 32) <= 3, f"Canvas should occupy ~32%, got {_pane_width_ratio():.1f}%"
            page.keyboard.press("End")
            _wait_handle_value(78, "End jumps to maximum width")
            page.wait_for_timeout(300)
            assert abs(_pane_width_ratio() - 78) <= 3, f"Canvas should occupy ~78%, got {_pane_width_ratio():.1f}%"
            stored_pct = page.evaluate("() => window.localStorage.getItem('companion.artifact-width-pct')")
            assert stored_pct is not None and abs(float(stored_pct) - 78) < 0.5, f"Width not persisted: {stored_pct!r}"

            # Pointer drag: from 50% drag the separator ~128px to the left -> canvas grows
            page.keyboard.press("Home")
            _wait_handle_value(32, "Reset to minimum before drag")
            page.wait_for_timeout(300)
            handle_box = resize_handle.bounding_box()
            assert handle_box is not None, "Resize handle must have a bounding box"
            grab_x = handle_box["x"] + handle_box["width"] / 2
            grab_y = handle_box["y"] + handle_box["height"] / 2
            page.mouse.move(grab_x, grab_y)
            page.mouse.down()
            page.mouse.move(grab_x - 64, grab_y, steps=6)
            canvas_pane.get_by_test_id("artifact-drag-shield").wait_for(state="attached", timeout=3_000)
            assert canvas_pane.locator("xpath=..").get_attribute("data-resizing") == "true"
            page.mouse.move(grab_x - 128, grab_y, steps=6)
            page.mouse.up()
            canvas_pane.get_by_test_id("artifact-drag-shield").wait_for(state="detached", timeout=3_000)
            dragged_width = _handle_value()
            assert dragged_width > 36, f"Pointer drag should widen the canvas, got aria-valuenow={dragged_width}"
            dragged_stored = page.evaluate("() => window.localStorage.getItem('companion.artifact-width-pct')")
            assert dragged_stored is not None and abs(float(dragged_stored) - dragged_width) <= 1, (
                f"Dragged width not persisted: stored={dragged_stored!r} handle={dragged_width}"
            )

            # Double-click resets to the default split width and clears persistence
            resize_handle.dblclick()
            _wait_handle_value(default_width, "Double-click restores default width")
            assert page.evaluate("() => window.localStorage.getItem('companion.artifact-width-pct')") is None
            watchdog.assert_clean("c1b-canvas-resize-handle")

            canvas_pane.get_by_role("button", name="关闭画布").click()
            canvas_pane.wait_for(state="hidden", timeout=5_000)
            watchdog.assert_clean("c1-canvas-split-and-save")

            # (c.2) Per-chat custom instructions save & persistence
            print("[step c.2] Verifying per-chat custom instructions sheet save & persistence...", flush=True)
            instr_capsule = page.get_by_test_id("chat-instructions-capsule")
            instr_capsule.wait_for(state="visible", timeout=10_000)
            instr_capsule.click()
            instr_sheet = page.get_by_test_id("chat-instructions-sheet")
            instr_sheet.wait_for(state="visible", timeout=10_000)
            instr_sheet.get_by_role("button", name="+ 精简结论").click()
            instr_textarea = instr_sheet.get_by_label("本会话专属系统指令")
            assert "核心结论" in instr_textarea.input_value(), "Expected quick template text in instructions editor"
            instr_sheet.get_by_role("button", name="保存设置").click()
            instr_sheet.wait_for(state="hidden", timeout=10_000)
            assert "未设置" not in (instr_capsule.get_attribute("aria-label") or ""), (
                "Expected chat instructions capsule to indicate active custom instructions"
            )
            # Re-open to verify persisted value survives
            instr_capsule.click()
            instr_sheet.wait_for(state="visible", timeout=10_000)
            assert "核心结论" in instr_sheet.get_by_label("本会话专属系统指令").input_value(), (
                "Expected saved per-chat instructions to persist"
            )
            _close_open_dialogs(page)
            watchdog.assert_clean("c2-chat-instructions")

            # (c.3) Model provenance badge (model_meta) & regenerate with secondary preset mock-pro
            print("[step c.3] Verifying model_meta provenance badge and regenerate with another model (mock-pro)...", flush=True)
            initial_badge = page.get_by_test_id("reply-model-badge").last
            initial_badge.wait_for(state="visible", timeout=10_000)
            initial_badge_text = initial_badge.text_content() or ""
            assert "mock-gpt" in initial_badge_text, f"Expected initial model_meta badge to mention mock-gpt, got: {initial_badge_text!r}"

            assistant_msg = page.locator(".group\\/msg", has=table).first
            assistant_msg.click(button="right")
            page.locator('[role="menu"][aria-label="这条消息"] button', has_text="换模型重试").click()
            regen_menu = page.get_by_test_id("regenerate-model-menu")
            regen_menu.wait_for(state="visible", timeout=10_000)
            regen_menu.get_by_role("menuitem", name=re.compile("mock-pro")).click()

            pro_badge = page.locator('[data-testid="reply-model-badge"]', has_text=re.compile(r"mock-pro|mock-gpt-4o-pro")).last
            pro_badge.wait_for(state="visible", timeout=25_000)
            page.locator('button[aria-label="停止"]').wait_for(state="hidden", timeout=20_000)
            watchdog.assert_clean("c3-model-retry-and-badge")

            # (c.3b) Reload page and verify persisted ReasoningBlock survives round-trip
            print("[step c.3b] Reloading page to verify persisted ReasoningBlock...", flush=True)
            page.reload(wait_until="domcontentloaded")
            page.get_by_label("发消息").wait_for(state="visible", timeout=20_000)
            reloaded_reasoning = page.get_by_test_id("reasoning-block").last
            reloaded_reasoning.wait_for(state="visible", timeout=15_000)
            reloaded_toggle = reloaded_reasoning.get_by_test_id("reasoning-toggle")
            assert reloaded_toggle.get_attribute("aria-expanded") == "false", (
                "Reloaded ReasoningBlock should default to collapsed"
            )
            reloaded_toggle.click()
            reloaded_content = reloaded_reasoning.get_by_test_id("reasoning-content")
            reloaded_content.wait_for(state="visible", timeout=5_000)
            assert "深度思考过程会在刷新后持久保留" in (reloaded_content.text_content() or ""), (
                f"Persisted reasoning text missing after reload: {reloaded_content.text_content()!r}"
            )
            reloaded_toggle.click()
            watchdog.assert_clean("c3b-reasoning-reload-persistence")

            # Bookmark the assistant message via context menu (right-click on message wrapper)
            table = page.locator('[data-testid="markdown-data-table"] table').first
            table.wait_for(state="visible", timeout=15_000)
            assistant_msg = page.locator(".group\\/msg", has=table).first
            assistant_msg.click(button="right")
            page.locator('[role="menu"][aria-label="这条消息"] button', has_text="收藏").first.click()
            page.get_by_test_id("message-bookmark-badge").first.wait_for(state="visible", timeout=10_000)

            # Switch away to Feed, then open Drawer -> 我的收藏 -> 跳转原对话
            nav = page.locator('nav[aria-label="主导航"]')
            nav.locator('button[aria-label^="动态"]').click()
            page.get_by_role("heading", name="动态", exact=True).wait_for(state="visible", timeout=10_000)

            page.get_by_role("button", name="菜单", exact=True).click()
            page.get_by_role("button", name="我的收藏", exact=True).click()
            bookmarks_sheet = page.get_by_test_id("bookmarks-sheet")
            bookmarks_sheet.wait_for(state="visible", timeout=10_000)
            jump_btn = bookmarks_sheet.get_by_role("button", name="跳转原对话").first
            jump_btn.wait_for(state="visible", timeout=10_000)
            jump_btn.click()
            bookmarks_sheet.wait_for(state="hidden", timeout=10_000)
            table.wait_for(state="visible", timeout=10_000)
            watchdog.assert_clean("c-rich-markdown-and-bookmarks")

            # (c.4) Export standalone offline HTML conversation report from Drawer header menu
            print("[step c.4] Verifying standalone offline HTML conversation export...", flush=True)
            page.get_by_role("button", name="菜单", exact=True).click()
            export_trigger = page.get_by_test_id("drawer-export-trigger")
            export_trigger.wait_for(state="visible", timeout=10_000)
            export_trigger.click()
            export_html_item = page.get_by_test_id("drawer-export-html")
            export_html_item.wait_for(state="visible", timeout=5_000)
            with page.expect_download(timeout=20_000) as html_dl_info:
                export_html_item.click()
            html_dl = html_dl_info.value
            html_export_path = tmp_dir / (html_dl.suggested_filename or "muse-chat-e2e.html")
            html_dl.save_as(str(html_export_path))
            assert html_export_path.suffix.lower() == ".html", (
                f"Expected .html export filename, got: {html_dl.suggested_filename!r}"
            )
            html_export_text = html_export_path.read_text(encoding="utf-8")
            html_export_unescaped = html.unescape(html_export_text)
            assert "<!doctype html>" in html_export_text.lower(), "Expected standalone HTML5 document"
            assert "default-src 'none'" in html_export_unescaped, "Expected strict offline CSP header in HTML export"
            assert "<script" not in html_export_text.lower(), "Standalone HTML export must have zero JavaScript"
            assert "全栈联调验证报告" in html_export_text, "Expected assistant reply text in HTML export"
            assert "深度思考过程会在刷新后持久保留" in html_export_text, "Expected reasoning text in HTML export"
            assert "<details" in html_export_text.lower(), "Expected collapsible <details> reasoning section in HTML export"
            assert PLACEHOLDER_API_KEY not in html_export_text, "HTML export must never leak API key"
            watchdog.assert_clean("c4-standalone-html-export")

            # (c.5) Create side-chat folder & move a side chat into it via Drawer bulk multi-select
            print("[step c.5] Verifying side-chat folder creation and moving a side chat into folder...", flush=True)
            page.get_by_role("button", name="菜单", exact=True).click()
            page.get_by_role("button", name="新开旁聊", exact=True).click()
            page.get_by_test_id("empty-thread").wait_for(state="visible", timeout=15_000)

            page.get_by_role("button", name="菜单", exact=True).click()
            page.get_by_test_id("drawer-new-folder-btn").click()
            folder_form = page.get_by_test_id("drawer-folder-form")
            folder_form.wait_for(state="visible", timeout=5_000)
            folder_form.get_by_label("文件夹名称").fill("Wave8项目组")
            folder_form.get_by_role("radio", name="森系绿").click()
            folder_form.get_by_role("button", name="创建", exact=True).click()

            folder_section = page.locator('[data-testid^="drawer-folder-group-"]', has_text="Wave8项目组").first
            folder_section.wait_for(state="visible", timeout=10_000)

            page.get_by_test_id("drawer-bulk-toggle").click()
            page.locator('aside[aria-label="侧栏"] [role="checkbox"]').first.click()
            bulk_bar = page.get_by_test_id("drawer-bulk-bar")
            bulk_bar.wait_for(state="visible", timeout=5_000)
            bulk_bar.get_by_role("button", name="移动", exact=True).click()
            move_picker = page.get_by_test_id("drawer-bulk-move-picker")
            move_picker.wait_for(state="visible", timeout=5_000)
            move_picker.get_by_role("button", name="Wave8项目组", exact=True).click()

            folder_section.locator('ul[aria-label="文件夹 Wave8项目组 旁聊"] li').first.wait_for(
                state="visible", timeout=10_000
            )
            # Switch back to main chat tab and close drawer cleanly
            page.locator('aside[aria-label="侧栏"] ul[aria-label="选项卡"] button', has_text="主要聊天").click()
            watchdog.assert_clean("c5-sidechat-folder-and-move")

            # (d.1) 动态: like, filter, search without crash / NaN
            print("[step d.1] Verifying Feed (like, filter, search, zero NaN / crash)...", flush=True)
            nav.locator('button[aria-label^="动态"]').click()
            page.get_by_role("heading", name="动态", exact=True).wait_for(state="visible", timeout=10_000)
            page.get_by_text("端侧推理引擎提速两倍").wait_for(state="visible", timeout=10_000)

            feed_body_text = page.locator("body").inner_text()
            assert "NaN" not in feed_body_text, f"Found NaN in Feed page text: {feed_body_text[:400]}"
            headings_text = [el.inner_text() for el in page.get_by_test_id("feed-day-heading").all()]
            assert "近期" in headings_text and "今天" in headings_text, f"Unexpected feed headings: {headings_text}"

            # Like first post, filter by 已喜欢, then search across malformed + clean posts
            page.get_by_role("button", name="喜欢", exact=True).first.click()
            page.get_by_role("button", name="取消喜欢", exact=True).first.wait_for(state="visible", timeout=10_000)
            page.get_by_role("button", name=re.compile(r"^已喜欢")).click()
            page.get_by_text("端侧推理引擎提速两倍").wait_for(state="visible", timeout=10_000)
            page.get_by_role("button", name="全部", exact=True).click()

            feed_search = page.get_by_label("搜索动态")
            feed_search.fill("推理")
            page.get_by_text("端侧推理引擎提速两倍").wait_for(state="visible", timeout=10_000)
            page.get_by_role("button", name="清空动态搜索", exact=True).click()
            assert feed_search.input_value() == ""
            watchdog.assert_clean("d1-feed")

            # (d.2) 点子: promote idea to goal
            print("[step d.2] Verifying Ideas -> promote to goal...", flush=True)
            nav.locator('button[aria-label^="点子"]').click()
            page.get_by_text("制定每周技术复盘计划").wait_for(state="visible", timeout=20_000)
            promote_btn = page.get_by_role("button", name="定为目标", exact=True).first
            promote_btn.click()
            page.get_by_role("button", name="已定为目标", exact=True).first.wait_for(state="visible", timeout=10_000)
            watchdog.assert_clean("d2-ideas")

            # (d.3) 目标: verify promoted goal, create new goal, check off step
            print("[step d.3] Verifying Goals (create goal & check off step)...", flush=True)
            nav.locator('button[aria-label^="目标"]').click()
            page.get_by_role("button", name=re.compile("制定每周技术复盘计划")).first.wait_for(state="visible", timeout=15_000)

            page.get_by_role("button", name="新目标", exact=True).click()
            goal_dialog = page.get_by_role("dialog", name="新目标")
            goal_dialog.wait_for(state="visible", timeout=10_000)
            goal_dialog.get_by_label("你想达成什么？").fill("完成 Wave 6 全栈验收")
            goal_dialog.get_by_label("步骤").fill("补齐回归单测\n跑通真浏览器联调")
            goal_dialog.get_by_role("button", name="创建", exact=True).click()
            goal_dialog.wait_for(state="hidden", timeout=10_000)

            new_goal_item = page.get_by_role("button", name=re.compile("完成 Wave 6 全栈验收")).first
            new_goal_item.wait_for(state="visible", timeout=10_000)
            new_goal_item.click()
            detail_dialog = page.get_by_role("dialog", name="完成 Wave 6 全栈验收")
            detail_dialog.wait_for(state="visible", timeout=10_000)
            detail_dialog.get_by_role("button", name="第 1 步标为完成", exact=True).click()
            detail_dialog.get_by_role("button", name="第 1 步标为没做", exact=True).wait_for(state="visible", timeout=10_000)
            _close_open_dialogs(page)
            watchdog.assert_clean("d3-goals")

            # (d.4) 资源库 -> 知识库: upload temp .md file & search hit
            print("[step d.4] Verifying Library -> Knowledge Vault (.md upload & FTS search hit)...", flush=True)
            nav.locator('button[aria-label^="资源库"]').click()
            page.get_by_role("tab", name="知识库", exact=True).click()
            kb_vault = page.get_by_test_id("knowledge-vault")
            kb_vault.wait_for(state="visible", timeout=15_000)

            sample_md = tmp_dir / "muse_e2e_guide.md"
            sample_md.write_text(
                "# Muse Bot 全栈验收手册\n\n核心检索标记词：QuantumMuseVector2026，用于验证本地 FTS5 知识库分块检索。\n",
                encoding="utf-8",
            )
            kb_vault.locator('input[type="file"][aria-label="选择要上传的知识库文档"]').set_input_files(str(sample_md))
            kb_vault.get_by_text("muse_e2e_guide").first.wait_for(state="visible", timeout=20_000)

            kb_search = kb_vault.get_by_label("检索知识库")
            kb_search.fill("QuantumMuseVector2026")
            kb_search.press("Enter")
            kb_vault.get_by_text("QuantumMuseVector2026").first.wait_for(state="visible", timeout=15_000)

            # (d.4b) Online text content editing in Knowledge Vault reader -> re-index & FTS5 search hit for new token
            print("[step d.4b] Verifying Knowledge Vault online content editing & re-indexed FTS5 search hit...", flush=True)
            kb_search.fill("")
            doc_reader_btn = kb_vault.locator('button[aria-label^="阅读「"]', has_text="muse_e2e_guide").first
            doc_reader_btn.wait_for(state="visible", timeout=15_000)
            doc_reader_btn.click()

            reader_sheet = page.get_by_test_id("knowledge-reader-sheet")
            reader_sheet.wait_for(state="visible", timeout=10_000)
            edit_body_btn = reader_sheet.get_by_test_id("knowledge-edit-content-btn")
            edit_body_btn.wait_for(state="visible", timeout=10_000)
            edit_body_btn.click()

            body_textarea = reader_sheet.get_by_test_id("knowledge-content-textarea")
            body_textarea.wait_for(state="visible", timeout=5_000)
            current_body = body_textarea.input_value()
            body_textarea.fill(
                f"{current_body}\n\n在线编辑验证词：Wave8LiveKbEdit2026，用于验证在线改写后实时重切分与 FTS5 命中。\n"
            )
            reader_sheet.get_by_test_id("knowledge-save-content-btn").click()
            reader_sheet.get_by_test_id("knowledge-content-saved-notice").wait_for(state="visible", timeout=15_000)
            reader_sheet.get_by_text("Wave8LiveKbEdit2026").first.wait_for(state="visible", timeout=10_000)
            _close_open_dialogs(page)

            kb_search.fill("Wave8LiveKbEdit2026")
            kb_search.press("Enter")
            kb_vault.get_by_text("Wave8LiveKbEdit2026").first.wait_for(state="visible", timeout=15_000)
            watchdog.assert_clean("d4-knowledge-vault")

            # (d.5) 设置 -> 备份与迁移: export zero-secret JSON, preview & merge import
            print("[step d.5] Verifying Settings -> Backup & Migration (zero-secret export, preview, merge)...", flush=True)
            _open_settings_section(page, "备份与迁移")
            backup_panel = page.get_by_test_id("backup-panel")
            backup_panel.wait_for(state="visible", timeout=15_000)
            backup_panel.get_by_test_id("backup-security-shield").wait_for(state="visible", timeout=10_000)

            with page.expect_download(timeout=20_000) as download_info:
                backup_panel.get_by_role("button", name=re.compile("^一键导出备份")).click()
            download = download_info.value
            exported_path = tmp_dir / (download.suggested_filename or "muse-profile-e2e.json")
            download.save_as(str(exported_path))

            exported_text = exported_path.read_text(encoding="utf-8")
            assert PLACEHOLDER_API_KEY not in exported_text, "Exported profile backup must never leak API key"
            exported_doc = json.loads(exported_text)
            assert exported_doc.get("schema") == "musebot.profile.v1", f"Unexpected backup schema: {exported_doc.get('schema')}"
            assert exported_doc.get("security", {}).get("zero_secrets_verified") is True, "Expected zero_secrets_verified=true"

            backup_panel.locator('input[type="file"][aria-label="选择个人档案备份 JSON 文件"]').set_input_files(str(exported_path))
            preview_box = backup_panel.get_by_test_id("backup-import-preview")
            preview_box.wait_for(state="visible", timeout=15_000)
            preview_box.get_by_role("button", name="一键合并恢复", exact=True).click()
            applied_box = backup_panel.get_by_test_id("backup-import-applied")
            applied_box.wait_for(state="visible", timeout=15_000)
            assert "合并导入完成" in (applied_box.text_content() or ""), "Expected merge import completion notice"
            watchdog.assert_clean("d5-backup-and-restore")

            context.close()

            # ── (e) Mobile Viewport + window.PersonalBotAndroid Stub ─────────
            print("[step e] Verifying mobile viewport Android bridge (setSystemBarTheme & saveTextFile)...", flush=True)
            mobile_context = browser.new_context(
                viewport={"width": 390, "height": 844},
                is_mobile=True,
                has_touch=True,
                locale="zh-CN",
            )
            mobile_context.add_init_script(
                """
                window.__androidCalls = { themes: [], savedFiles: [] };
                window.PersonalBotAndroid = {
                  changeServer() {},
                  haptic() {},
                  setSystemBarTheme(mode) {
                    window.__androidCalls.themes.push(String(mode));
                  },
                  saveTextFile(content, filename, mimeType) {
                    window.__androidCalls.savedFiles.push({
                      content: String(content),
                      filename: String(filename),
                      mimeType: String(mimeType || ""),
                    });
                  },
                };
                """
            )
            mobile_page = mobile_context.new_page()
            mobile_page.set_default_timeout(20_000)
            watchdog.attach(mobile_page, "mobile-android")

            _, mobile_pair_link = _create_pair_link(base_url)
            mobile_page.goto(mobile_pair_link, wait_until="domcontentloaded")
            mobile_page.get_by_label("发消息").wait_for(state="visible", timeout=20_000)

            # Open a fresh empty side chat on narrow 390x844 mobile viewport -> verify zero duplicate orange cat
            mobile_page.get_by_role("button", name="菜单", exact=True).click()
            mobile_page.get_by_role("button", name="新开旁聊", exact=True).click()
            mobile_empty = mobile_page.get_by_test_id("empty-thread")
            mobile_empty.wait_for(state="visible", timeout=15_000)
            assert mobile_empty.locator('[data-pet-view="true"]').count() == 0, (
                "Mobile empty chat must not render a duplicate second pet inside EmptyThread"
            )
            mobile_pet_count = mobile_page.locator('[data-pet-view="true"]').count()
            assert mobile_pet_count == 1, (
                f"Expected exactly 1 pet view on narrow mobile empty chat, got {mobile_pet_count}"
            )

            # Theme toggle -> PersonalBotAndroid.setSystemBarTheme
            _open_settings_section(mobile_page, "外观")
            appearance_dialog = mobile_page.get_by_role("dialog", name="外观")
            appearance_dialog.wait_for(state="visible", timeout=10_000)
            appearance_dialog.get_by_role("radio", name="深色").click()
            appearance_dialog.get_by_role("radio", name="浅色").click()
            appearance_dialog.get_by_role("button", name="完成", exact=True).click()
            appearance_dialog.wait_for(state="hidden", timeout=10_000)

            recorded_themes = mobile_page.evaluate("() => window.__androidCalls.themes")
            assert "dark" in recorded_themes and "light" in recorded_themes, (
                f"Expected setSystemBarTheme calls for dark and light, got: {recorded_themes}"
            )

            # Backup export -> PersonalBotAndroid.saveTextFile
            _open_settings_section(mobile_page, "备份与迁移")
            mobile_backup = mobile_page.get_by_test_id("backup-panel")
            mobile_backup.wait_for(state="visible", timeout=15_000)
            mobile_backup.get_by_role("button", name=re.compile("^一键导出备份")).click()
            mobile_export_result = mobile_backup.get_by_test_id("backup-export-result")
            mobile_export_result.wait_for(state="visible", timeout=15_000)
            assert "已调起系统保存/分享" in (mobile_export_result.text_content() or "")

            saved_files = mobile_page.evaluate("() => window.__androidCalls.savedFiles")
            assert len(saved_files) >= 1, f"Expected PersonalBotAndroid.saveTextFile call, got: {saved_files}"
            saved_first = saved_files[-1]
            assert saved_first["filename"].endswith(".json"), f"Unexpected saved filename: {saved_first['filename']}"
            assert saved_first["mimeType"] == "application/json", f"Unexpected mimeType: {saved_first['mimeType']}"
            assert PLACEHOLDER_API_KEY not in saved_first["content"], "Android backup export must not leak API key"
            saved_doc = json.loads(saved_first["content"])
            assert saved_doc.get("schema") == "musebot.profile.v1"
            assert saved_doc.get("security", {}).get("zero_secrets_verified") is True
            watchdog.assert_clean("e-mobile-android-bridge")

            mobile_context.close()
        finally:
            browser.close()


def main() -> int:
    if not (WEB_DIST / "companion.html").is_file():
        print(f"ERROR: web/dist/companion.html not found at {WEB_DIST}. Run `cd web && npm run build` first.", file=sys.stderr)
        return 1

    mock_port = _find_free_port()
    app_port = _find_free_port()
    base_url = f"http://127.0.0.1:{app_port}"

    with tempfile.TemporaryDirectory(prefix="muse-web-e2e-") as tmp_root_str:
        tmp_root = Path(tmp_root_str)
        muse_home = tmp_root / "muse-home"
        _seed_muse_home(muse_home, mock_port)

        mock_server = MockOpenAIServer(mock_port)
        mock_server.start()

        env = os.environ.copy()
        env["MUSE_HOME"] = str(muse_home)
        env["HERMES_HOME"] = str(muse_home)
        env["COMPANION_HOST"] = "127.0.0.1"
        env["COMPANION_PORT"] = str(app_port)
        env["COMPANION_WEB_DIST"] = str(WEB_DIST)
        env["OPENAI_API_KEY"] = PLACEHOLDER_API_KEY
        env["PYTHONUNBUFFERED"] = "1"
        # Ensure loopback HTTP calls inside musebot never route through a host proxy.
        env["NO_PROXY"] = "127.0.0.1,localhost"
        env["no_proxy"] = "127.0.0.1,localhost"

        server_cmd = [
            sys.executable,
            "-m",
            "muse.cli",
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            str(app_port),
            "--home",
            str(muse_home),
        ]
        server_proc = subprocess.Popen(
            server_cmd,
            cwd=str(REPO_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
        )

        try:
            print(f"[boot] Starting musebot serve on {base_url} (mock LLM on 127.0.0.1:{mock_port})...", flush=True)
            _wait_server_ready(base_url, server_proc)
            _run_browser_suite(base_url, tmp_root)
            print("PASS: All real-browser full-stack E2E checks succeeded with 0 pageerrors, 0 console.errors, and 0 5xx responses.", flush=True)
            return 0
        except (AssertionError, PlaywrightError, RuntimeError, OSError) as exc:
            print(f"FAIL: Live browser E2E failed: {exc}", file=sys.stderr, flush=True)
            if server_proc.poll() is None:
                server_proc.terminate()
                with contextlib.suppress(subprocess.TimeoutExpired):
                    server_proc.wait(timeout=5)
            if server_proc.stdout is not None:
                tail = server_proc.stdout.read()
                if tail.strip():
                    print("--- musebot serve output ---\n" + tail[-4000:], file=sys.stderr, flush=True)
            return 1
        finally:
            if server_proc.poll() is None:
                server_proc.terminate()
                try:
                    server_proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server_proc.kill()
                    server_proc.wait(timeout=5)
            mock_server.stop()


if __name__ == "__main__":
    raise SystemExit(main())
