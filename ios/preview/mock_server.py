"""A stand-in companion server for screenshots on the cloud Mac: the app pairs with it, connects
and reads every screen's data from the test fixtures (their placeholder text replaced with readable
sample content). Nothing here talks to the real server.

    pip install websockets pillow
    python preview/mock_server.py 8799      # HTTP on 8799, the chat socket on 8800
"""
import asyncio
import base64
import copy
import hashlib
import io
import itertools
import json
import struct
import sys
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from PIL import Image, ImageDraw
from websockets.asyncio.server import serve

ROOT = Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "CompanionTests" / "Fixtures"
CODE = "ABCD-2345"

ROUTES = {
    "/api/webui/companion": "core-state",
    "/api/webui/companion/avatars": "core-avatars",
    "/api/webui/companion/helpers": "core-helpers",
    "/api/sessions": "core-sessions",
    "/api/webui/approvals": "core-approvals",
    "/api/webui/companion/computer": "identity-computer",
    "/api/webui/companion/memory-doc": "identity-memory-doc",
    "/api/webui/companion/memory": "identity-memory",
    "/api/webui/companion/soul": "identity-soul",
    "/api/webui/devices": "settings-devices",
    "/api/webui/companion/model-catalog": "settings-model-catalog",
    "/api/webui/companion/models": "settings-models",
    "/api/webui/companion/permissions": "settings-permissions",
    "/api/settings/mcp-presets": "settings-services",
    "/api/webui/companion/skills": "settings-skills",
    "/api/webui/companion/usage": "settings-usage",
    "/api/webui/companion/vault": "settings-vault",
    "/api/webui/automations": "tabs-automations",
    "/api/webui/companion/creations": "tabs-creations",
    "/api/webui/companion/feed": "tabs-feed",
    "/api/webui/companion/goals": "tabs-goals",
    "/api/webui/companion/ideas": "tabs-ideas",
    "/api/webui/companion/routines": "tabs-routines",
    "/api/webui/companion/triggers": "tabs-triggers",
}

# Readable stand-ins for the fixtures' "示例内容", by field name.
WORDS = {
    "name": ["小橘", "翻译", "行程", "比价", "写手", "记账", "研究员", "管家"],
    "title": ["整理 MacBook 对比", "周末去杭州", "每天早上的天气", "读书笔记", "健身计划"],
    "preview": ["好的，我把三款的续航和价格整理成表了。", "明早 7 点提醒你带伞。", "这周花了 486 元，比上周少一点。"],
    "text": ["帮我看看这周末杭州天气怎么样，适合出去玩吗？",
             "周六多云转晴，18–24°C，很适合出门；周日下午有小雨，记得带伞。我把两天的安排先排了一下：",
             "那顺便帮我订一下周六上午去杭州的高铁",
             "好的，我查了一下，上午有这几趟还有票，你挑一趟：",
             "画一张我们一起去西湖的图"],
    "starters": ["帮我翻译这段话", "规划一个周末行程", "比一比这两个"],
    "instructions": ["说话简洁，先给结论。"],
    "emoji": ["🧭", "📰", "✍️", "💰", "🔍", "🏠"],
    "preset": ["日常"],
    "model": ["DeepSeek V4.1 Flash"],
    "provider": ["DeepSeek"],
    "label": ["搜索网页"],
}
ASKS = itertools.cycle(["帮我看看这周末杭州天气怎么样，适合出去玩吗？", "那周六上午出发的话，几点走比较好？",
                        "顺便推荐两家西湖边的餐厅"])
ANSWERS = itertools.cycle(["周六多云转晴，**18–24°C**，很适合出门；周日下午有小雨，记得带伞。",
                           "建议 8 点前出发，避开早高峰：\n\n- 坐 8:05 的高铁，9:12 到杭州东\n- 地铁 1 号线到龙翔桥，步行 10 分钟到湖边",
                           "可以试试 **知味观**（老字号，小笼和片儿川）和 **绿茶餐厅**（排队多，建议提前取号）。"])
_cycles: dict[str, itertools.cycle] = {}


def filled(value, key=None):
    if isinstance(value, dict):
        return {k: filled(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [filled(v, key) for v in value]
    if value == "示例内容":
        pool = WORDS.get(key or "", WORDS["preview"])
        return next(_cycles.setdefault(key or "", itertools.cycle(pool)))
    return value


def fixture(name):
    return filled(json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8")))


STATE = fixture("core-state")
STATE.update(name="小橘", avatar="")  # the built-in orange cat
CHAT = STATE["chat_id"]

CARD = """周六这几趟还有票：

```card
{"type": "choices", "title": "选一趟", "options": ["G7311 08:05 → 09:12", "G7501 09:00 → 10:01", "G7355 10:20 → 11:27"]}
```

```card
{"type": "weather", "place": "杭州", "temp": "22°", "summary": "多云转晴", "details": [{"label": "湿度", "value": "62%"}, {"label": "风", "value": "东北风 2 级"}], "hours": [{"time": "09:00", "temp": "19°"}, {"time": "12:00", "temp": "23°"}, {"time": "15:00", "temp": "24°"}, {"time": "18:00", "temp": "21°"}]}
```"""


CHART = """近一周几只科技股都在跌，英伟达跌得最多：

```ui
<div style="padding:12px 12px 4px"><canvas id="drop" height="220"></canvas></div>
<script>
new Chart(document.getElementById('drop'), {type: 'bar',
  data: {labels: ['英伟达', '特斯拉', '苹果', '微软', '谷歌'],
         datasets: [{label: '近一周涨跌 %', data: [-6.2, -4.8, -2.1, -1.5, -0.9]}]},
  options: {plugins: {legend: {display: false}}}});
</script>
```"""


PLAN = """# 阳明山周日徒步计划

**日期**：周日 · 早上 7:30 出发
**路线**：冷水坑 → 七星山主峰 → 小油坑（约 6 公里）

## 行程
1. 07:30 剑潭站集合，搭 108 路
2. 09:00 冷水坑出发，先看牛奶湖
3. 11:00 登顶七星山主峰，午餐
4. 14:00 小油坑下山，看喷气孔

## 带上
- 水 1.5 升、能量棒
- 防风外套（山顶风大）
- 雨伞，下午可能有阵雨
"""


def demo_pdf() -> bytes:
    """A one-page PDF (a heading, lines of text and a table's rules), written by hand: no library."""
    lines = ["BT /F1 22 Tf 56 770 Td (Weekend Hike) Tj ET",
             "BT /F1 11 Tf 56 748 Td (Sunday, 7:30 start  -  6 km  -  about 5 hours) Tj ET",
             "0.85 0.24 0.22 RG 2 w 56 736 m 539 736 l S"]
    for i, (time_, what) in enumerate([("07:30", "Meet at the station, bus 108"), ("09:00", "Start at Lengshuikeng"),
                                       ("11:00", "Summit, lunch"), ("14:00", "Down by Xiaoyoukeng")]):
        y = 700 - i * 28
        lines.append(f"BT /F1 12 Tf 56 {y} Td ({time_}) Tj ET")
        lines.append(f"BT /F1 12 Tf 130 {y} Td ({what}) Tj ET")
        lines.append(f"0.8 G 0.5 w 56 {y - 9} m 539 {y - 9} l S")
    lines.append("BT /F1 12 Tf 56 560 Td (Bring: 1.5 L water, wind jacket, umbrella) Tj ET")
    stream = "\n".join(lines).encode("latin-1")
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>",
               b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
               b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
               b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
               b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream"]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % number + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    out += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref)
    return bytes(out)


DOCUMENTS = {"/api/media/demo/plan.md": (PLAN.encode(), "text/markdown; charset=utf-8"),
             "/api/media/demo/plan.pdf": (demo_pdf(), "application/pdf")}


def thread():
    data = fixture("core-thread")
    for event in data.get("events", []):  # each side says its own kind of thing
        if event.get("text"):
            event["text"] = next(ASKS) if event["event"] == "user_message" else next(ANSWERS)
    ms = 1793300000000
    extra = [
        {"event": "user_message", "chat_id": CHAT, "text": "帮我查周六上午去杭州的高铁", "turn_id": "demo-1",
         "starts_turn": True, "created_at_ms": ms},
        # What it did on the way (做过的事 lists the turn as a task with these steps).
        {"event": "message", "chat_id": CHAT, "text": "", "kind": "tool_hint", "turn_phase": "activity", "turn_id": "demo-1",
         "tool_events": [{"version": 1, "phase": "end", "call_id": "demo-1-search", "name": "web_search",
                          "arguments": {"query": "周六上午 上海到杭州 高铁"}, "result": "10 个结果", "error": None}],
         "created_at_ms": ms + 1500},
        {"event": "message", "chat_id": CHAT, "text": "", "kind": "tool_hint", "turn_phase": "activity", "turn_id": "demo-1",
         "tool_events": [{"version": 1, "phase": "end", "call_id": "demo-1-page", "name": "web_fetch",
                          "arguments": {"url": "https://www.12306.cn/index/"}, "result": "车次列表", "error": None}],
         "created_at_ms": ms + 2600},
        {"event": "message", "chat_id": CHAT, "text": CARD, "turn_id": "demo-1",
         "model_meta": {"model": "deepseek-flash", "provider": "deepseek", "model_preset": "DeepSeek V4.1 Flash",
                        "reasoning_effort": "medium", "fallback": False},
         "created_at_ms": ms + 4000},
        {"event": "turn_end", "chat_id": CHAT, "turn_id": "demo-1", "created_at_ms": ms + 4100},
        {"event": "user_message", "chat_id": CHAT, "text": "画一张我们一起去西湖的图", "turn_id": "demo-2",
         "starts_turn": True, "created_at_ms": ms + 60000},
        {"event": "message", "chat_id": CHAT, "text": "画好啦，傍晚的断桥边：", "turn_id": "demo-2",
         "media": [{"url": "/api/media/demo/westlake.png", "name": "westlake.png", "kind": "image"}],
         "created_at_ms": ms + 90000},
        {"event": "turn_end", "chat_id": CHAT, "turn_id": "demo-2", "created_at_ms": ms + 90100},
        # An interactive chart card (a ```ui block), drawn in the card's sandboxed web view.
        {"event": "user_message", "chat_id": CHAT, "text": "可视化展示最近美股科技股的跌幅", "turn_id": "demo-3",
         "starts_turn": True, "created_at_ms": ms + 120000},
        {"event": "message", "chat_id": CHAT, "text": CHART, "turn_id": "demo-3", "created_at_ms": ms + 150000},
        {"event": "turn_end", "chat_id": CHAT, "turn_id": "demo-3", "created_at_ms": ms + 150100},
        # Documents it wrote, each shown by its first page (the writing call is one of its steps).
        {"event": "user_message", "chat_id": CHAT, "text": "把周末徒步计划整理成文档发我", "turn_id": "demo-4",
         "starts_turn": True, "created_at_ms": ms + 180000},
        {"event": "message", "chat_id": CHAT, "text": "", "kind": "tool_hint", "turn_phase": "activity", "turn_id": "demo-4",
         "tool_events": [{"version": 1, "phase": "end", "call_id": "demo-4-write", "name": "write_file",
                          "arguments": {"path": "/srv/creations/documents/周末徒步计划.md", "content": PLAN},
                          "result": "{\"bytes_written\": 420}", "error": None},
                         # What it learned about the user on the way (已记住 under the reply).
                         {"version": 1, "phase": "end", "call_id": "demo-4-memory", "name": "memory",
                          "arguments": {"target": "user", "action": "add", "content": "【近况与计划】这个周日去阳明山徒步"},
                          "result": "{\"success\": true}", "error": None}],
         "created_at_ms": ms + 185000},
        {"event": "message", "chat_id": CHAT, "text": "先整理时间线、核心补给与防风防雨装备，再同时生成 Markdown 原稿和打印版 PDF。",
         "kind": "reasoning", "turn_phase": "reasoning", "turn_id": "demo-4", "created_at_ms": ms + 187500},
        {"event": "message", "chat_id": CHAT, "text": "写好了，行程和装备都在里面；打印版也一起给你：", "turn_id": "demo-4",
         "model_meta": {"model": "deepseek-pro", "provider": "deepseek", "model_preset": "DeepSeek V4.1 Pro",
                        "reasoning_effort": "high", "fallback": False},
         "media": [{"url": "/api/media/demo/plan.md", "name": "周末徒步计划.md", "kind": "file"},
                   {"url": "/api/media/demo/plan.pdf", "name": "Weekend Hike.pdf", "kind": "file"}],
         "created_at_ms": ms + 190000},
        {"event": "turn_end", "chat_id": CHAT, "turn_id": "demo-4", "created_at_ms": ms + 190100},
    ]
    data["events"] = data.get("events", []) + extra
    data["completed_turn_ids"] = list(data.get("completed_turn_ids", [])) + ["demo-1", "demo-2", "demo-3", "demo-4"]
    data["active_turn_id"] = None  # as the server says it: nothing running
    data["has_pending_tool_calls"] = False
    return data


MAIN_THREAD = thread()


SERVICES = [("email", "通用邮箱", "收发 QQ、163、Gmail 等任意 IMAP/SMTP 邮箱"),
            ("icloud-calendar", "iCloud 日历", "查看、添加和修改 iPhone 上的 iCloud 日程"),
            ("kuaidi100", "快递查询", "用快递单号查物流进度、估算寄件运费"),
            ("amap", "高德地图", "查天气、规划路线（驾车/步行/骑行/公交）、搜周边"),
            ("train-12306", "12306 火车票", "查火车票余票、车次、经停站和中转方案"),
            ("browser", "浏览器", "让它打开网页替你办事：查价格、填表、截图"),
            ("minimax", "MiniMax 视频与图片", "用 MiniMax（海螺）生成视频、图片和语音"),
            ("home-assistant", "Home Assistant 智能家居", "查看和控制家里的灯、空调、窗帘、插座")]


LOGOS = {name: f"https://www.google.com/s2/favicons?domain={domain}&sz=64" for name, domain in [
    ("email", "mail.qq.com"), ("icloud-calendar", "icloud.com"), ("kuaidi100", "kuaidi100.com"), ("amap", "amap.com"),
    ("train-12306", "12306.cn"), ("minimax", "minimaxi.com"), ("home-assistant", "home-assistant.io")]}


def services():
    data = fixture("settings-services")
    template = dict(data["presets"][0])
    rows = []
    for index, (name, title, about) in enumerate(SERVICES):
        row = dict(template, name=name, display_name=title, description=about, logo_url=LOGOS.get(name))
        connected = index == 5  # the browser is connected, as on most servers
        row.update(installed=connected, configured=connected, enabled=connected,
                   status="connected" if connected else "available")
        rows.append(row)
    data["presets"] = rows + data["presets"]
    data["installed_count"] = 1
    return data


VENDORS = [("deepseek", "DeepSeek", "deepseek.com", "#4D6BFE", "cn", None), ("chatgpt", "ChatGPT 订阅", "chatgpt.com", "#0D0D0D", "sub", "chatgpt"),
           ("volcengine", "火山方舟", "volcengine.com", "#3370FF", "cn", None), ("minimax", "MiniMax", "minimaxi.com", "#E73562", "cn", None),
           ("openrouter", "OpenRouter", "openrouter.ai", "#6467F2", "hub", None), ("custom", "自定义", "", None, "hub", None)]


def catalog():
    """The fixture's catalog with the vendor ids the models really use (so rows show their logos)."""
    data = fixture("settings-model-catalog")
    template = dict(data["vendors"][0])
    data["vendors"] = [dict(template, id=vid, name=name, color=color, group=group, login=login, local_login=bool(login),
                            has_key=vid != "openrouter", kinds=["text", "image", "video"],
                            console=f"https://{domain}/" if domain and not login else "", note="" if login else "按量付费，填上 API key 就能用。",
                            logo_url=f"https://www.google.com/s2/favicons?domain={domain}&sz=64" if domain else None)
                       for vid, name, domain, color, group, login in VENDORS]
    return data


# A company's models for 添加模型 (companion.models.vendor / .check), with prices as the server sends them.
VENDOR_MODELS = {
    "models": [
        {"id": "deepseek-flash", "name": "DeepSeek V4.1 Flash", "note": "日常聊天，便宜又快", "vision": True, "reasoning": True,
         "context": 1048576, "recommended": True, "price": {"unit": "mtok", "rows": [{"spec": "", "input": 1, "output": 2, "cached": 0.1}]}},
        {"id": "deepseek-pro", "name": "DeepSeek V4.1 Pro", "note": "更强的推理", "vision": True, "reasoning": True,
         "context": 1048576, "recommended": True, "price": {"unit": "mtok", "rows": [{"spec": "≤128K", "input": 4, "output": 16}, {"spec": "", "input": 8, "output": 24}]}},
        {"id": "deepseek-v3", "name": "DeepSeek V3", "note": "", "vision": False, "reasoning": False,
         "context": 131072, "recommended": False, "price": {"unit": "mtok", "rows": [{"spec": "", "input": 2, "output": 8}]}},
    ],
    "checked": {"at": 1793300000, "sources": []},
    "can_check": True,
}
MUTATIONS = {"companion.models.vendor": VENDOR_MODELS, "companion.models.check": VENDOR_MODELS}


def feed():
    """The fixture's posts, the first with a source link (opened in the app's own web page)."""
    data = fixture("tabs-feed")
    data["instructions"] = "每天帮我关注科技发布、理财观察与出行攻略。"
    posts = data.get("posts") or []
    if len(posts) >= 1:
        posts[0]["title"] = "苹果发布新款 MacBook Pro"
        posts[0]["body"] = "M6 芯片，续航再长两小时，起售价不变。\n\n[阅读原文](https://example.com/)"
        posts[0]["area"] = "tech"
        posts[0]["prompt"] = "结合 M6 MacBook Pro 的续航提升，聊聊适合开发者升级吗？"
    if len(posts) >= 2:
        posts[1]["title"] = "本周理财与科技观察"
        posts[1]["body"] = "黄金近期波动收窄，现金流定投保持原有节奏即可，周末适合复盘一下季度预算。"
        posts[1]["area"] = "finance"
        posts[1]["image"] = "/api/media/demo/feed-gold.png"
        posts[1]["prompt"] = "帮我结合本周黄金波动和现金流预算做个简单复盘。"
    return data


def ideas():
    return {
        "generated_at": 1793300200.0,
        "ideas": [
            {
                "title": "整理周日阳明山徒步装备清单",
                "reason": "结合你刚定好的周日徒步安排，把雨具、补水和交通时间拆成可勾选清单。",
                "prompt": "帮我把周日阳明山徒步要带的装备和出发时间整理成一张出发前检查清单。",
            },
            {
                "title": "把本周零散灵感收进长期目标",
                "reason": "把平时聊过的读书、运动和周末计划归纳成两周小目标，方便持续跟进。",
                "prompt": "根据我们最近的对话，帮我梳理两个适合这周开始的小目标并拆出第一步。",
            },
        ],
    }


RESERVED_COMMANDS = [
    "stop", "retry", "compact", "goal", "subgoal",
    "new", "reset", "undo", "approve", "cancel",
]

DEFAULT_SNIPPETS = [
    {"id": "builtin-polish", "title": "润色精修", "command": "polish",
     "body": "请帮我润色以下内容，使其自然清晰不改原意：\n{{input}}",
     "category": "写作", "pinned": True, "builtin": True, "updated_at_ms": 1793300000000},
    {"id": "builtin-translate", "title": "中英互译", "command": "translate",
     "body": "请地道中英互译并保留专业术语：\n{{input}}",
     "category": "翻译", "pinned": False, "builtin": True, "updated_at_ms": 1793299000000},
    {"id": "builtin-summarize", "title": "结构化总结", "command": "summarize",
     "body": "请提炼核心结论、关键要点与待办行动项：\n{{input}}",
     "category": "办公", "pinned": False, "builtin": True, "updated_at_ms": 1793298000000},
    {"id": "builtin-review", "title": "代码审查", "command": "review",
     "body": "请排查并发、安全、边界缺陷与可维护性问题：\n{{input}}",
     "category": "编程", "pinned": False, "builtin": True, "updated_at_ms": 1793297000000},
]

SNIPPETS = copy.deepcopy(DEFAULT_SNIPPETS)

BOOKMARKS = [
    {
        "id": "bm-demo-1",
        "chat_id": CHAT,
        "key": f"websocket:{CHAT}",
        "chat_title": "主要聊天",
        "turn_id": "demo-4",
        "role": "assistant",
        "text": "阳明山周日徒步计划：07:30 剑潭站集合，冷水坑 → 七星山主峰 → 小油坑，记得带 1.5 升水和防风外套。",
        "speaker": "小橘",
        "note": "周日早上 7:30 出发，别忘带伞",
        "tags": ["出行", "徒步"],
        "message_at_ms": 1793300190000,
        "created_at_ms": 1793300195000,
        "updated_at_ms": 1793300195000,
        "chat_exists": True,
    },
    {
        "id": "bm-demo-2",
        "chat_id": CHAT,
        "key": f"websocket:{CHAT}",
        "chat_title": "主要聊天",
        "turn_id": "demo-1",
        "role": "assistant",
        "text": "周六多云转晴，18–24°C，高铁推荐 G7311（08:05 → 09:12）或 G7501（09:00 → 10:01）。",
        "speaker": "小橘",
        "note": "高铁班次备忘",
        "tags": ["出行"],
        "message_at_ms": 1793300004000,
        "created_at_ms": 1793300010000,
        "updated_at_ms": 1793300010000,
        "chat_exists": True,
    },
]

KNOWLEDGE = fixture("tabs-knowledge")
SESSIONS = fixture("core-sessions")
STATE_LOCK = threading.Lock()


FOLDERS = []  # 旁聊文件夹: [{"id", "name", "color", "order"}]
FOLDER_COLORS = ["#4F8CFF", "#34C759", "#FF9F0A", "#AF52DE", "#FF453A"]
KNOWLEDGE_TEXT = {}  # 知识库文档正文 (在线编辑后保存): {doc id: text}
EDITABLE_SUFFIXES = (".md", ".markdown", ".txt", ".text")


def sessions_payload():
    with STATE_LOCK:
        data = copy.deepcopy(SESSIONS)
        data["folders"] = sorted(copy.deepcopy(FOLDERS), key=lambda f: f["order"])
        return data


def _folder_reply_locked(**extra):
    reply = {
        "sessions": copy.deepcopy(SESSIONS.get("sessions", [])),
        "folders": sorted(copy.deepcopy(FOLDERS), key=lambda f: f["order"]),
    }
    reply.update(extra)
    return reply


def _chat_ids(raw):
    ids = []
    for item in raw if isinstance(raw, list) else []:
        chat_id = str(item or "").strip()
        if chat_id.startswith("websocket:"):
            chat_id = chat_id[len("websocket:"):]
        if chat_id and chat_id != CHAT and chat_id not in ids:
            ids.append(chat_id)
    return ids


def _session_rows_locked(chat_ids):
    wanted = {f"websocket:{chat_id}" for chat_id in chat_ids}
    return [row for row in SESSIONS.get("sessions", []) if row.get("key") in wanted]


def handle_chat_folders(act, payload):
    """folder_create / folder_rename / folder_delete / move / bulk of `companion.chats.change`."""
    with STATE_LOCK:
        if act == "folder_create":
            name = str(payload.get("name") or "").strip()[:24]
            if not name:
                return {"error": "empty folder name"}
            order = max([f["order"] for f in FOLDERS] + [-1]) + 1
            folder = {"id": f"f-{uuid.uuid4().hex[:8]}", "name": name,
                      "color": str(payload.get("color") or FOLDER_COLORS[order % len(FOLDER_COLORS)]), "order": order}
            FOLDERS.append(folder)
            return _folder_reply_locked(folder=copy.deepcopy(folder))
        folder_id = str(payload.get("folder_id") or payload.get("id") or "")
        if act == "folder_rename":
            folder = next((f for f in FOLDERS if f["id"] == folder_id), None)
            name = str(payload.get("name") or "").strip()[:24]
            if folder is None or not name:
                return {"error": "folder not found or empty name"}
            folder["name"] = name
            if payload.get("color"):
                folder["color"] = str(payload["color"])
            return _folder_reply_locked(folder=copy.deepcopy(folder))
        if act == "folder_delete":
            FOLDERS[:] = [f for f in FOLDERS if f["id"] != folder_id]
            for row in SESSIONS.get("sessions", []):
                if row.get("folder_id") == folder_id:
                    row.pop("folder_id", None)
            return _folder_reply_locked()
        ids = _chat_ids(payload.get("ids"))
        rows = _session_rows_locked(ids)
        skipped = len(ids) - len(rows)
        if act == "move":
            target = payload.get("folder_id")
            if target is not None and not any(f["id"] == str(target) for f in FOLDERS):
                return {"error": "folder not found"}
            for row in rows:
                if target is None:
                    row.pop("folder_id", None)
                else:
                    row["folder_id"] = str(target)
            return _folder_reply_locked(changed=len(rows), skipped=skipped)
        if act == "bulk":
            op = str(payload.get("op") or "")
            if op == "delete":
                doomed = {row["key"] for row in rows}
                SESSIONS["sessions"] = [r for r in SESSIONS.get("sessions", []) if r.get("key") not in doomed]
            elif op in ("archive", "unarchive", "pin", "unpin"):
                field = "archived" if op.endswith("archive") else "pinned"
                for row in rows:
                    row[field] = op in ("archive", "pin")
            else:
                return {"error": "unknown op"}
            return _folder_reply_locked(changed=len(rows), skipped=skipped)
    return {}


def export_chat(chat_id, fmt):
    """GET /api/sessions/{key}/export?format=md|json|html (the sample conversation of the main chat)."""
    import html as html_lib
    fmt = (fmt or "md").lower()
    messages = []
    if chat_id == CHAT:
        for event in MAIN_THREAD.get("events", []):
            text = str(event.get("text") or "").strip()
            if not text or event.get("kind") in ("tool_hint", "reasoning"):
                continue
            if event.get("event") == "user_message":
                messages.append({"role": "user", "text": text})
            elif event.get("event") == "message":
                messages.append({"role": "assistant", "text": text})
    if fmt == "json":
        body = json.dumps({"key": f"websocket:{chat_id}", "messages": messages}, ensure_ascii=False, indent=2)
        return body.encode("utf-8"), "application/json; charset=utf-8"
    if fmt == "html":
        rows = "".join(
            f'<section class="{m["role"]}"><h3>{"我" if m["role"] == "user" else "伙伴"}</h3>'
            f'<p>{html_lib.escape(m["text"]).replace(chr(10), "<br>")}</p></section>'
            for m in messages
        )
        page = ('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
                '<meta name="viewport" content="width=device-width,initial-scale=1">'
                '<title>对话记录</title><style>body{font-family:-apple-system,sans-serif;max-width:720px;margin:2em auto;'
                'padding:0 1em}.user{background:#eef}section{padding:.5em 1em;margin:.8em 0;border-radius:12px}'
                '</style></head><body><h1>对话记录</h1>' + rows + '</body></html>')
        return page.encode("utf-8"), "text/html; charset=utf-8"
    lines = ["# 对话记录", ""]
    for m in messages:
        lines += [f'**{"我" if m["role"] == "user" else "伙伴"}**：{m["text"]}', ""]
    return "\n".join(lines).encode("utf-8"), "text/markdown; charset=utf-8"


def _recount_knowledge_locked():
    counts = {}
    for doc in KNOWLEDGE.get("documents", []):
        name = doc.get("collection") or "默认"
        counts[name] = counts.get(name, 0) + 1
    KNOWLEDGE["collection_counts"] = counts
    collections = list(KNOWLEDGE.get("collections", []))
    for name in counts:
        if name not in collections:
            collections.append(name)
    KNOWLEDGE["collections"] = collections


def knowledge_document_text(doc):
    return KNOWLEDGE_TEXT.get(doc.get("id")) or f"# {doc.get('title', '示例文档')}\n\n采用 FTS5 与轻量向量混合检索实现本地文档召回。"


def _find_session_locked(chat_id: str):
    key = chat_id if chat_id.startswith("websocket:") else f"websocket:{chat_id}"
    for row in SESSIONS.get("sessions", []):
        if row.get("key") == key:
            return row
    created = {
        "key": key,
        "created_at": "2026-11-30T00:00:00Z",
        "updated_at": "2026-11-30T00:00:00Z",
        "title": "新的旁聊" if chat_id != CHAT else "",
        "preview": "",
    }
    SESSIONS.setdefault("sessions", []).append(created)
    return created


def context_payload(path: str):
    raw_key = path.split("/api/sessions/", 1)[-1].rsplit("/context", 1)[0]
    key = urllib.parse.unquote(raw_key)
    chat_id = key[len("websocket:"):] if key.startswith("websocket:") else key
    with STATE_LOCK:
        session = next((r for r in SESSIONS.get("sessions", []) if r.get("key") == f"websocket:{chat_id}"), None)
        instructions = session.get("system_instructions") if session else None
        pinned_ids = list(session.get("pinned_knowledge_ids") or []) if session else []
        docs_by_id = {d.get("id"): d for d in KNOWLEDGE.get("documents", []) if d.get("id")}
        pinned_items = []
        for doc_id in pinned_ids:
            doc = docs_by_id.get(doc_id)
            if doc:
                pinned_items.append({
                    "id": doc_id,
                    "title": doc.get("title") or doc.get("filename") or doc_id,
                    "collection": doc.get("collection") or "默认",
                    "chars": int(doc.get("char_count") or 0),
                })
        model_preset = (session or {}).get("model_preset")
        reasoning_effort = (session or {}).get("reasoning_effort")
    return {
        "chat_id": chat_id,
        "estimated_tokens": 12400,
        "context_window": 1048576,
        "usage_ratio": 0.012,
        "tier1_threshold": 524288,
        "tier2_threshold": 734003,
        "has_summary_checkpoint": False,
        "model": "deepseek-flash",
        "model_preset": model_preset,
        "reasoning_effort": reasoning_effort,
        "system_instructions": instructions,
        "pinned_knowledge": pinned_items,
    }


def bookmarks_payload(query="", tag=""):
    q = query.strip().lower()
    t = tag.strip()
    with STATE_LOCK:
        all_tags = []
        for item in BOOKMARKS:
            for item_tag in item.get("tags", []):
                if item_tag and item_tag not in all_tags:
                    all_tags.append(item_tag)
        items = []
        for item in BOOKMARKS:
            if t and t not in item.get("tags", []):
                continue
            if q:
                haystack = " ".join([
                    item.get("text", ""),
                    item.get("note", ""),
                    item.get("chat_title", ""),
                    " ".join(item.get("tags", [])),
                ]).lower()
                if q not in haystack:
                    continue
            items.append(copy.deepcopy(item))
    return {"bookmarks": items, "tags": all_tags, "count": len(items)}


def snippets_payload(single=None):
    with STATE_LOCK:
        payload = {
            "snippets": copy.deepcopy(SNIPPETS),
            "reserved_commands": list(RESERVED_COMMANDS),
        }
    if single is not None:
        payload["item"] = copy.deepcopy(single)
    return payload


def profile_export_payload(requested_sections=None):
    with STATE_LOCK:
        all_sections = {
            "companion": {"name": STATE.get("name", "小橘"), "tone": STATE.get("tone", "warm"), "timezone": STATE.get("timezone", "Asia/Shanghai")},
            "memory": {"user_notes": ["周末喜欢去户外徒步"], "pinned": ["出行偏好：高铁早班"]},
            "skills": [{"name": "companion-scene-art", "description": "绘制轻量场景插画"}],
            "helpers": [{"name": "记账", "title": "收支整理"}],
            "snippets": copy.deepcopy(SNIPPETS),
            "goals": [{"title": "每周保持三次户外运动", "done": False}],
            "bookmarks": copy.deepcopy(BOOKMARKS),
            "routines": {"brief_time": "08:00", "checkins": True, "quiet_start": 22, "quiet_end": 9, "checkin_interval_h": 3},
        }
        chosen = requested_sections or list(all_sections.keys())
        sections = {k: all_sections[k] for k in chosen if k in all_sections}
        counts = {
            "memory": len(sections["memory"]["user_notes"]) if "memory" in sections else 0,
            "skills": len(sections["skills"]) if "skills" in sections else 0,
            "helpers": len(sections["helpers"]) if "helpers" in sections else 0,
            "snippets": len(sections["snippets"]) if "snippets" in sections else 0,
            "goals": len(sections["goals"]) if "goals" in sections else 0,
            "bookmarks": len(sections["bookmarks"]) if "bookmarks" in sections else 0,
        }
    return {
        "schema": "musebot.profile.v1",
        "exported_at": "2026-11-29T06:00:00Z",
        "sections": sections,
        "counts": counts,
        "security": {
            "zero_secrets_verified": True,
            "scrubbed_count": 0,
            "excluded_stores": [".env", "config.yaml", "vault", "devices.json", "auth.json", "mcp_credentials"],
        },
    }


def knowledge_payload(collection="", query=""):
    col = collection.strip()
    q = query.strip().lower()
    with STATE_LOCK:
        docs = copy.deepcopy(KNOWLEDGE.get("documents", []))
        collections = list(KNOWLEDGE.get("collections", []))
        counts = dict(KNOWLEDGE.get("collection_counts", {}))
        stats = dict(KNOWLEDGE.get("stats", {}))
        hits = copy.deepcopy(KNOWLEDGE.get("hits", []))
    if col:
        docs = [d for d in docs if d.get("collection") == col]
        hits = [h for h in hits if h.get("collection") == col]
    result = {
        "documents": docs,
        "collections": collections,
        "collection_counts": counts,
        "stats": stats,
    }
    if q:
        matched_hits = [
            h for h in hits
            if q in (h.get("title", "") + " " + h.get("heading", "") + " " + h.get("snippet", "") + " " + h.get("content", "")).lower()
        ]
        result["hits"] = matched_hits
    return result


def picture(seed: str) -> bytes:
    h = abs(hash(seed))
    a = ((h >> 0) % 200 + 30, (h >> 8) % 200 + 30, (h >> 16) % 200 + 30)
    b = ((h >> 24) % 200 + 30, (h >> 32) % 200 + 30, (h >> 40) % 200 + 30)
    im = Image.new("RGB", (600, 600))
    draw = ImageDraw.Draw(im)
    for y in range(600):
        t = y / 599
        draw.line([(0, y), (600, y)], fill=tuple(int(a[i] * (1 - t) + b[i] * t) for i in range(3)))
    draw.ellipse((200, 180, 400, 380), fill=(255, 255, 255))
    out = io.BytesIO()
    im.save(out, "PNG")
    return out.getvalue()


PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8799


def _ws_send(stream, message):
    data = json.dumps(message, ensure_ascii=False).encode()
    head = bytes([0x81])
    if len(data) < 126:
        head += bytes([len(data)])
    elif len(data) < 65536:
        head += bytes([126]) + struct.pack(">H", len(data))
    else:
        head += bytes([127]) + struct.pack(">Q", len(data))
    stream.write(head + data)
    stream.flush()


def _ws_read(stream):
    """One client frame's text (masked, as clients send), or None when the socket closed."""
    head = stream.read(2)
    if len(head) < 2 or head[0] & 0x0F == 0x8:
        return None
    size = head[1] & 0x7F
    if size == 126:
        size = struct.unpack(">H", stream.read(2))[0]
    elif size == 127:
        size = struct.unpack(">Q", stream.read(8))[0]
    mask = stream.read(4)
    payload = bytes(b ^ mask[i % 4] for i, b in enumerate(stream.read(size)))
    return payload.decode("utf-8", "replace")


def computer_socket(handler):
    """The server browser as the app sees it: a page and its frames; take / done hand it over, copy
    returns a selection. Enough for the screenshots of the browser view."""
    key = handler.headers.get("Sec-WebSocket-Key", "")
    accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
    handler.send_response(101)
    handler.send_header("Upgrade", "websocket")
    handler.send_header("Connection", "Upgrade")
    handler.send_header("Sec-WebSocket-Accept", accept)
    handler.end_headers()
    out, lock, alive = handler.wfile, threading.Lock(), {"on": True, "hold": None}
    frame = base64.b64encode(picture("browser-page")).decode()

    def say(message):
        with lock:
            _ws_send(out, message)

    say({"type": "page", "title": "Example Domain", "url": "https://example.com/", "hold": None, "handoff": {}})

    def frames():
        while alive["on"]:
            try:
                say({"type": "frame", "data": frame, "w": 1280, "h": 800})
            except OSError:
                return
            time.sleep(1)

    threading.Thread(target=frames, daemon=True).start()
    try:
        while True:
            text = _ws_read(handler.rfile)
            if text is None:
                break
            message = json.loads(text)
            kind = message.get("type")
            if kind in ("take", "start"):
                alive["hold"] = "user"
                say({"type": "hold", "hold": "user"})
            elif kind in ("done", "close"):
                alive["hold"] = None
                say({"type": "hold", "hold": None})
            elif kind == "copy":
                say({"type": "copied", "text": "苹果发布新款 MacBook Pro"})
    except (OSError, ValueError):
        pass
    alive["on"] = False


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"  # the browser socket's upgrade must answer in 1.1
    def send(self, status, body, kind="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        params = urllib.parse.parse_qs(parsed.query)
        if path == "/ws/computer" and self.headers.get("Upgrade", "").lower() == "websocket":
            return computer_socket(self)
        if path in DOCUMENTS:
            return self.send(200, *DOCUMENTS[path])
        if path.startswith(("/api/media/", "/api/webui/companion/creations/file/")):
            return self.send(200, picture(path), "image/png")
        if path == "/webui/bootstrap":
            return self.send(200, {"token": "demo", "api_token": "demo", "ws_path": "/",
                                   "ws_url": f"ws://127.0.0.1:{PORT + 1}/", "expires_in": 3600,
                                   "device_id": "demo-iphone",
                                   "limits": {"transport": {"max_frame_bytes": 2097152}}})
        if path.startswith("/api/sessions/") and path.endswith("/export"):
            key = urllib.parse.unquote(path[len("/api/sessions/"):-len("/export")])
            body, kind = export_chat(key.replace("websocket:", "", 1), (params.get("format") or ["md"])[0])
            return self.send(200, body, kind)
        if path.endswith("/webui-thread"):
            # The main chat has the sample conversation; a new side chat starts empty.
            return self.send(200, MAIN_THREAD if CHAT in path else {"events": [], "completed_turn_ids": [], "active_turn_id": None,
                                                                      "has_pending_tool_calls": False})
        if path.endswith("/followups"):
            return self.send(200, {"suggestions": []})
        if path.endswith("/context"):
            return self.send(200, context_payload(path))
        if path == "/api/sessions":
            return self.send(200, sessions_payload())
        if path == "/api/settings/mcp-presets":
            return self.send(200, services())
        if path == "/api/webui/companion/search":
            return self.send(200, {"query": "西湖", "hits": [
                {"chat_id": CHAT, "chat_title": "主要聊天", "role": "assistant", "turn_id": "demo-2",
                 "text": "画好啦，傍晚的断桥边，我们一起看西湖。", "at_ms": 1793300090000},
                {"chat_id": CHAT, "chat_title": "主要聊天", "role": "user", "turn_id": "demo-2",
                 "text": "画一张我们一起去西湖的图", "at_ms": 1793300060000}]})
        if path == "/api/webui/companion/feed":
            return self.send(200, feed())
        if path == "/api/webui/companion/ideas":
            return self.send(200, ideas())
        if path == "/api/webui/companion/model-catalog":
            return self.send(200, catalog())
        if path == "/api/webui/companion/bookmarks":
            q = (params.get("q") or [""])[0]
            tag = (params.get("tag") or [""])[0]
            return self.send(200, bookmarks_payload(query=q, tag=tag))
        if path == "/api/webui/companion/snippets":
            return self.send(200, snippets_payload())
        if path == "/api/webui/companion/profile/export":
            raw_sections = (params.get("sections") or [""])[0]
            chosen = [s.strip() for s in raw_sections.split(",") if s.strip()] if raw_sections else None
            return self.send(200, profile_export_payload(chosen))
        if path == "/api/webui/companion/knowledge":
            col = (params.get("collection") or [""])[0]
            q = (params.get("q") or [""])[0]
            return self.send(200, knowledge_payload(collection=col, query=q))
        if path == "/api/webui/companion":
            return self.send(200, STATE)
        name = ROUTES.get(path)
        self.send(200, fixture(name) if name else {})

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        if path == "/api/pair":
            code = str(json.loads(body or b"{}").get("code", "")).upper()
            if code != CODE:
                return self.send(400, {"error": "bad_code"})
            return self.send(200, {"token": "demo-device", "device_id": "demo-iphone"})
        if path == "/api/webui/companion/knowledge/upload":
            payload = knowledge_payload()
            payload["added"] = {"deduplicated": False}
            return self.send(200, payload)
        self.send(200, {"code": "WXYZ-6789", "link": "http://127.0.0.1/#pair=WXYZ-6789",
                        "reference": "demo-upload"})


def handle_webui_request(action, payload):
    if action == "companion.update":
        STATE.update(payload.get("changes") or {})
        return STATE
    if action == "companion.bookmarks.change":
        act = payload.get("action", "")
        if act == "toggle":
            chat_id = str(payload.get("chat_id") or CHAT)
            turn_id = str(payload.get("turn_id") or "")
            role = str(payload.get("role") or "assistant")
            with STATE_LOCK:
                existing = next((i for i, b in enumerate(BOOKMARKS)
                                 if b["chat_id"] == chat_id and b["turn_id"] == turn_id and b["role"] == role), None)
                if existing is not None:
                    BOOKMARKS.pop(existing)
                    bookmarked = False
                else:
                    now_ms = int(time.time() * 1000)
                    BOOKMARKS.insert(0, {
                        "id": f"bm-{uuid.uuid4().hex[:8]}",
                        "chat_id": chat_id,
                        "key": f"websocket:{chat_id}",
                        "chat_title": "主要聊天" if chat_id == CHAT else "旁聊",
                        "turn_id": turn_id,
                        "role": role,
                        "text": str(payload.get("text") or ""),
                        "speaker": str(payload.get("speaker") or "小橘"),
                        "note": "",
                        "tags": [],
                        "message_at_ms": now_ms,
                        "created_at_ms": now_ms,
                        "updated_at_ms": now_ms,
                        "chat_exists": True,
                    })
                    bookmarked = True
            res = bookmarks_payload()
            res["bookmarked"] = bookmarked
            return res
        if act == "update":
            bid = str(payload.get("id") or "")
            with STATE_LOCK:
                for item in BOOKMARKS:
                    if item["id"] == bid:
                        item["note"] = str(payload.get("note") or "")
                        if isinstance(payload.get("tags"), list):
                            item["tags"] = [str(t) for t in payload["tags"] if str(t).strip()]
                        item["updated_at_ms"] = int(time.time() * 1000)
                        break
            return bookmarks_payload()
        if act == "remove":
            bid = str(payload.get("id") or "")
            with STATE_LOCK:
                BOOKMARKS[:] = [item for item in BOOKMARKS if item["id"] != bid]
            return bookmarks_payload()
        return bookmarks_payload()
    if action == "companion.snippets.change":
        act = payload.get("action", "")
        now_ms = int(time.time() * 1000)
        created_or_updated = None
        with STATE_LOCK:
            if act == "create":
                cmd = str(payload.get("command") or "").lstrip("/").strip().lower()
                created_or_updated = {
                    "id": f"snp-{uuid.uuid4().hex[:8]}",
                    "title": str(payload.get("title") or cmd),
                    "command": cmd,
                    "body": str(payload.get("body") or ""),
                    "category": str(payload.get("category") or ""),
                    "pinned": bool(payload.get("pinned", False)),
                    "builtin": False,
                    "updated_at_ms": now_ms,
                }
                SNIPPETS.insert(0, created_or_updated)
            elif act == "update":
                sid = str(payload.get("id") or "")
                for item in SNIPPETS:
                    if item["id"] == sid:
                        for field in ("title", "command", "body", "category"):
                            if field in payload and payload[field] is not None:
                                val = str(payload[field])
                                item[field] = val.lstrip("/").strip().lower() if field == "command" else val
                        if "pinned" in payload:
                            item["pinned"] = bool(payload["pinned"])
                        item["updated_at_ms"] = now_ms
                        created_or_updated = item
                        break
            elif act == "delete":
                sid = str(payload.get("id") or "")
                SNIPPETS[:] = [item for item in SNIPPETS if item["id"] != sid]
            elif act == "reset_defaults":
                existing_cmds = {item["command"] for item in SNIPPETS}
                for builtin in DEFAULT_SNIPPETS:
                    if builtin["command"] not in existing_cmds:
                        SNIPPETS.append(copy.deepcopy(builtin))
        return snippets_payload(created_or_updated)
    if action == "companion.profile.import":
        act = payload.get("action", "preview")
        mode = str(payload.get("mode") or "merge")
        data = payload.get("data") or {}
        raw_sections = data.get("sections") or {}
        avail = [k for k in ("companion", "memory", "skills", "helpers", "snippets", "goals", "bookmarks", "routines") if k in raw_sections]
        counts = {k: (len(raw_sections[k]) if isinstance(raw_sections[k], (list, dict)) else 1) for k in avail}
        if act == "apply":
            return {"ok": True, "mode": mode, "imported": counts, "warnings": []}
        return {"ok": True, "mode": mode, "available_sections": avail, "counts": counts, "warnings": []}
    if action == "companion.knowledge.change":
        act = payload.get("action", "")
        if act == "read":
            doc_id = str(payload.get("id") or "")
            docs = knowledge_payload().get("documents", [])
            doc = next((d for d in docs if d["id"] == doc_id), docs[0] if docs else {"id": doc_id, "title": "示例文档", "filename": "demo.md"})
            with STATE_LOCK:
                full = dict(doc)
                editable = str(full.get("filename", "")).lower().endswith(EDITABLE_SUFFIXES)
                full["editable"] = editable
                if editable:
                    full["content"] = knowledge_document_text(full)
            return {"document": full, "chunks": [{"chunk_index": 0, "heading": "概览", "content": "采用 FTS5 与轻量向量混合检索实现本地文档召回。"}]}
        if act in ("update", "update_content"):
            doc_id = str(payload.get("id") or "")
            with STATE_LOCK:
                doc = next((d for d in KNOWLEDGE.get("documents", []) if d.get("id") == doc_id), None)
                if doc is None:
                    return {"error": "document not found"}
                title = str(payload.get("title") or "").strip()
                collection = str(payload.get("collection") or "").strip()
                if title:
                    doc["title"] = title
                if collection:
                    doc["collection"] = collection
                if act == "update_content":
                    if not str(doc.get("filename", "")).lower().endswith(EDITABLE_SUFFIXES):
                        return {"error": "document is not editable"}
                    content = str(payload.get("content") or "")
                    if not content.strip():
                        return {"error": "empty content"}
                    KNOWLEDGE_TEXT[doc_id] = content
                    doc["char_count"] = len(content)
                    doc["size_bytes"] = len(content.encode("utf-8"))
                    doc["chunk_count"] = max(1, len(content) // 800 + 1)
                doc["updated_at"] = time.time()
                _recount_knowledge_locked()
                updated = copy.deepcopy(doc)
            res = knowledge_payload()
            res["document"] = updated
            return res
        if act == "delete":
            doc_id = str(payload.get("id") or "")
            with STATE_LOCK:
                KNOWLEDGE["documents"] = [d for d in KNOWLEDGE.get("documents", []) if d.get("id") != doc_id]
            return knowledge_payload()
        res = knowledge_payload()
        res["added"] = {"title": str(payload.get("title") or "已导入资料"), "deduplicated": False}
        return res
    if action == "companion.chats.change":
        act = str(payload.get("action") or "")
        chat_id = str(payload.get("id") or CHAT)
        if act in ("folder_create", "folder_rename", "folder_delete", "move", "bulk"):
            return handle_chat_folders(act, payload)
        if act in ("pin", "archive"):
            with STATE_LOCK:
                row = _find_session_locked(chat_id)
                field = "pinned" if act == "pin" else "archived"
                row[field] = bool(payload.get(field))
                return _folder_reply_locked()
        if act == "prune_empty":
            with STATE_LOCK:
                doomed = [r for r in SESSIONS.get("sessions", [])
                          if r.get("key") != f"websocket:{CHAT}" and not str(r.get("preview") or "").strip()
                          and not r.get("pinned") and not r.get("archived")]
                SESSIONS["sessions"] = [r for r in SESSIONS.get("sessions", []) if r not in doomed]
                return _folder_reply_locked(removed_count=len(doomed))
        if act == "set_instructions":
            with STATE_LOCK:
                row = _find_session_locked(chat_id)
                if "system_instructions" in payload:
                    raw = payload.get("system_instructions")
                    clean = str(raw).strip()[:4000] if isinstance(raw, str) else ""
                    row["system_instructions"] = clean or None
                    row["has_instructions"] = bool(clean)
                if "pinned_knowledge_ids" in payload:
                    raw_ids = payload.get("pinned_knowledge_ids")
                    seen = []
                    if isinstance(raw_ids, list):
                        for item in raw_ids:
                            doc_id = str(item or "").strip()
                            if doc_id and doc_id not in seen:
                                seen.append(doc_id)
                            if len(seen) >= 5:
                                break
                    row["pinned_knowledge_ids"] = seen
                return {
                    "sessions": copy.deepcopy(SESSIONS.get("sessions", [])),
                    "chat_id": chat_id,
                    "system_instructions": row.get("system_instructions"),
                    "pinned_knowledge_ids": list(row.get("pinned_knowledge_ids") or []),
                }
        if act == "set_model":
            with STATE_LOCK:
                row = _find_session_locked(chat_id)
                row["model_preset"] = payload.get("model_preset") or None
                row["reasoning_effort"] = payload.get("reasoning_effort") or None
                return {"sessions": copy.deepcopy(SESSIONS.get("sessions", []))}
        if act == "regenerate":
            turn_id = str(payload.get("turn_id") or "demo-4")
            preset = str(payload.get("model_preset") or "").strip() or None
            effort = str(payload.get("reasoning_effort") or "").strip() or None
            persist = bool(payload.get("persist", False))
            with STATE_LOCK:
                row = _find_session_locked(chat_id)
                if persist:
                    if preset is not None:
                        row["model_preset"] = preset
                    if effort is not None:
                        row["reasoning_effort"] = effort
                return {
                    "sessions": copy.deepcopy(SESSIONS.get("sessions", [])),
                    "turn_id": turn_id,
                    "model_preset": preset or row.get("model_preset") or "DeepSeek V4.1 Flash",
                    "reasoning_effort": effort or row.get("reasoning_effort") or "medium",
                }
        return {"sessions": sessions_payload().get("sessions", [])}
    return MUTATIONS.get(action, {})


async def chat(ws):
    await ws.send(json.dumps({"event": "ready", "upload": {"path": "/api/attachments", "token": "demo"}}))
    async for raw in ws:
        frame = json.loads(raw)
        kind = frame.get("type")
        out = []
        if kind == "attach":
            out.append({"event": "attached", "chat_id": frame.get("chat_id")})
        elif kind == "new_chat":
            out.append({"event": "attached", "chat_id": f"demo-{uuid.uuid4().hex[:8]}"})
        elif kind == "webui_request":
            req_action = frame.get("action")
            req_payload = frame.get("payload") or {}
            result = handle_webui_request(req_action, req_payload)
            out.append({"event": "webui_response", "request_id": frame.get("request_id"), "ok": True, "result": result})
            if req_action == "companion.chats.change" and req_payload.get("action") == "regenerate":
                target_chat = str(req_payload.get("id") or CHAT)
                turn_id = str(req_payload.get("turn_id") or "demo-4")
                preset_name = str(result.get("model_preset") or "DeepSeek V4.1 Pro")
                effort_name = str(result.get("reasoning_effort") or "medium")
                meta = {
                    "model": "deepseek-pro" if "Pro" in preset_name else "deepseek-flash",
                    "provider": "deepseek",
                    "model_preset": preset_name,
                    "reasoning_effort": effort_name,
                    "fallback": False,
                }
                for event in out:
                    await ws.send(json.dumps(event, ensure_ascii=False))
                out = []
                await asyncio.sleep(0.2)
                await ws.send(json.dumps({"event": "reasoning_delta", "chat_id": target_chat, "turn_id": turn_id,
                                          "text": f"使用 {preset_name} 重新核对要点并优化表达…"}, ensure_ascii=False))
                await ws.send(json.dumps({"event": "reasoning_end", "chat_id": target_chat, "turn_id": turn_id}, ensure_ascii=False))
                await ws.send(json.dumps({"event": "delta", "chat_id": target_chat, "turn_id": turn_id,
                                          "text": f"已切换至 **{preset_name}** 重新生成回复。"}, ensure_ascii=False))
                await ws.send(json.dumps({"event": "stream_end", "chat_id": target_chat, "turn_id": turn_id,
                                          "model_meta": meta}, ensure_ascii=False))
                await ws.send(json.dumps({"event": "turn_end", "chat_id": target_chat, "turn_id": turn_id,
                                          "model_meta": meta}, ensure_ascii=False))
        elif kind == "message":
            chat_id, turn = frame.get("chat_id"), frame.get("turn_id")
            await ws.send(json.dumps({"event": "message_accepted", "chat_id": chat_id, "turn_id": turn}))
            await asyncio.sleep(0.5)
            out += [{"event": "message", "chat_id": chat_id, "turn_id": turn, "text": "收到！（这是截图用的模拟回复）",
                     "model_meta": {"model": "deepseek-flash", "provider": "deepseek", "model_preset": "DeepSeek V4.1 Flash",
                                    "reasoning_effort": "", "fallback": False}},
                    {"event": "turn_end", "chat_id": chat_id, "turn_id": turn}]
        for event in out:
            await ws.send(json.dumps(event, ensure_ascii=False))


async def main():
    http = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    async with serve(chat, "127.0.0.1", PORT + 1, max_size=4 * 1024 * 1024) as server:
        print(f"mock companion on http://127.0.0.1:{PORT} (code {CODE})", flush=True)
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
