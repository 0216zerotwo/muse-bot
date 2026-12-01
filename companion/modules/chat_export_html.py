"""零脚本、自包含的 HTML 对话导出：全部内容 html.escape，思考过程默认折叠，深浅色自适应。"""

from __future__ import annotations

import html
import re
from typing import Any

# 下载后的文件脱离了响应头，页面内再用 meta 声明同一份严格 CSP
CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:"

_FENCE_RE = re.compile(r"```([^\n`]*)\n([\s\S]*?)(?:\n```|$)")

_CSS = """
:root{color-scheme:light dark;--bg:#f7f7f8;--card:#fff;--fg:#1f2328;--muted:#656d76;--line:#d8dee4;
--me:#e8f0fe;--code:#f3f4f6;--accent:#0969da}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--card:#161b22;--fg:#e6edf3;--muted:#8d96a0;
--line:#30363d;--me:#1c2b41;--code:#1f2630;--accent:#4493f8}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.7 -apple-system,BlinkMacSystemFont,
"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
main{max-width:860px;margin:0 auto;padding:32px 20px 64px}
header h1{margin:0 0 6px;font-size:24px;line-height:1.4;word-break:break-word}
header p{margin:0;color:var(--muted);font-size:13px}
section.turn{margin-top:28px;padding-top:20px;border-top:1px solid var(--line)}
h2{font-size:13px;color:var(--muted);font-weight:600;margin:0 0 12px}
.msg{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 16px;margin:10px 0}
.msg.me{background:var(--me)}
.who{font-weight:600;font-size:14px;margin-bottom:6px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.model{font-weight:500;font-size:12px;color:var(--muted);border:1px solid var(--line);border-radius:999px;
padding:0 8px}
.body p{margin:6px 0;white-space:pre-wrap;word-break:break-word}
pre{background:var(--code);border:1px solid var(--line);border-radius:8px;padding:10px 12px;overflow:auto;
margin:8px 0}
code{font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;white-space:pre}
details.reasoning{border-left:3px solid var(--line);padding:2px 0 2px 12px;margin:6px 0 10px;color:var(--muted)}
details.reasoning summary{cursor:pointer;font-size:13px}
details.reasoning div{white-space:pre-wrap;word-break:break-word;font-size:14px;margin-top:6px}
.sources{margin:10px 0 0;padding-left:20px;font-size:14px}
.sources a{color:var(--accent);word-break:break-all}
.attach{color:var(--muted);font-size:13px;margin:4px 0}
footer{margin-top:40px;color:var(--muted);font-size:12px;text-align:center}
"""


def _esc(value: Any) -> str:
    return html.escape(str(value or ""), quote=True)


def _paragraphs(text: str) -> str:
    blocks = [b.strip("\n") for b in re.split(r"\n{2,}", text) if b.strip()]
    return "".join(f"<p>{_esc(b)}</p>" for b in blocks)


def render_body(text: str) -> str:
    """极简 Markdown：围栏代码块 → ``<pre><code>``，其余按段落转义输出（链接、HTML 全部当纯文本）。"""
    out: list[str] = []
    pos = 0
    for match in _FENCE_RE.finditer(text or ""):
        out.append(_paragraphs(text[pos:match.start()]))
        lang = re.sub(r"[^\w+#.-]", "", match.group(1).strip())[:24]
        cls = f' class="language-{_esc(lang)}"' if lang else ""
        out.append(f"<pre><code{cls}>{_esc(match.group(2))}</code></pre>")
        pos = match.end()
    out.append(_paragraphs((text or "")[pos:]))
    return "".join(out)


def _safe_href(url: str) -> str:
    """只放行 http(s) 链接；javascript:/data:/相对路径等一律不生成超链接。"""
    clean = str(url or "").strip()
    if any(ch in clean for ch in "\r\n\t\x00 ") or not clean.lower().startswith(("http://", "https://")):
        return ""
    return clean


def _render_sources(sources: list[dict[str, Any]]) -> str:
    if not sources:
        return ""
    items: list[str] = []
    for idx, src in enumerate(sources, 1):
        title = src.get("title") or src.get("domain") or src.get("url") or f"来源 {idx}"
        href = _safe_href(src.get("url") or "")
        if href:
            items.append(
                f'<li><a href="{_esc(href)}" rel="noopener noreferrer nofollow" target="_blank">{_esc(title)}</a></li>'
            )
        else:
            items.append(f"<li>{_esc(title)}</li>")
    return f'<div class="attach">参考来源</div><ol class="sources">{"".join(items)}</ol>'


def _render_turn(idx: int, turn: dict[str, Any]) -> str:
    parts = [f'<section class="turn"><h2>第 {idx} 轮</h2>']
    if turn.get("user"):
        parts.append(f'<div class="msg me"><div class="who">我</div><div class="body">{render_body(turn["user"])}</div></div>')
    if turn.get("assistant") or turn.get("sources") or turn.get("reasoning"):
        meta = turn.get("model") if isinstance(turn.get("model"), dict) else {}
        label = " · ".join(str(meta.get(k) or "") for k in ("provider", "model") if meta.get(k))
        badge = f'<span class="model">{_esc(label)}</span>' if label else ""
        reasoning = (
            f'<details class="reasoning"><summary>思考过程</summary><div>{_esc(turn["reasoning"])}</div></details>'
            if turn.get("reasoning") else ""
        )
        parts.append(
            f'<div class="msg"><div class="who">{_esc(turn.get("speaker") or "伙伴")}{badge}</div>'
            f'{reasoning}<div class="body">{render_body(turn.get("assistant") or "")}</div>'
            f'{_render_sources(turn.get("sources") or [])}</div>'
        )
    parts.append("</section>")
    return "".join(parts)


def render_html(exported: dict[str, Any]) -> str:
    """把 ``chat_export.export_chat`` 的结果渲染成完整 HTML 文档（附件已是 ``[附件: 文件名]`` 占位）。"""
    title = str(exported.get("title") or "对话记录")
    shown_at = exported.get("exported_display") or str(exported.get("exported_at") or "").replace("T", " ")
    turns = exported.get("turns") or []
    body = "".join(_render_turn(i, t) for i, t in enumerate(turns, 1)) or '<p class="attach">（暂无对话内容）</p>'
    return (
        "<!DOCTYPE html>\n"
        '<html lang="zh-CN"><head><meta charset="utf-8">'
        f'<meta http-equiv="Content-Security-Policy" content="{_esc(CONTENT_SECURITY_POLICY)}">'
        '<meta name="referrer" content="no-referrer">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        f"<title>{_esc(title)}</title><style>{_CSS}</style></head>"
        f"<body><main><header><h1>{_esc(title)}</h1>"
        f"<p>导出时间：{_esc(shown_at)} · 会话 ID：{_esc(exported.get('chat_id'))}</p></header>"
        f"{body}<footer>由 Muse 导出</footer></main></body></html>\n"
    )
