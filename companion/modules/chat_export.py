"""Clean Chinese Markdown, structured JSON and self-contained HTML conversation export for Web, iOS, and Android."""

from __future__ import annotations

import base64
import json
import re
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from muse.interceptors import scrub_url_secrets

from . import companion_state

EXPORT_FORMATS = ("md", "json", "html")
MAX_REASONING_CHARS = 20000

_CARD_FENCE_RE = re.compile(r"```(card|json|ui)[ \t]*\n([\s\S]*?)\n```")
_CARD_TYPES = frozenset({"choices", "buttons", "widget", "pictures", "confirm", "approval"})
_SAFE_FILENAME_RE = re.compile(r"[\\/:*?\"<>|\r\n\t]+")
# 永久签名、免鉴权的文件链接（聊天媒体、创作、头像、朗读音频、小组件），导出里绝不能出现可下载地址
_SIGNED_PATH = (
    r"(?:https?://[^\s/<>()\[\]\"'`]+)?"
    r"/api/(?:media|webui/companion/(?:creations/file|avatars/file|tts/file|widgets))"
    r"/([A-Za-z0-9_-]+)/([A-Za-z0-9_-]+)(?:[?#][^\s<>()\[\]\"'`]*)?"
)
_SIGNED_URL_RE = re.compile(_SIGNED_PATH)
_SIGNED_MD_LINK_RE = re.compile(r"!?\[([^\]\n]*)\]\(\s*<?" + _SIGNED_PATH + r">?(?:\s+\"[^\"\n]*\")?\s*\)")
_MEDIA_UUID_PREFIX_RE = re.compile(r"^[0-9a-f]{10}-")
_URL_USERINFO_RE = re.compile(r"(?i)\b([a-z][a-z0-9+.-]*://)[^/\s@:]+:[^/\s@]*@")
_MODEL_META_KEYS = ("provider", "model", "model_preset", "reasoning_effort")


def _signed_name(payload: str) -> str:
    """从签名链接的 payload（相对路径的 base64url）里只取文件名，去掉媒体库的随机前缀。"""
    try:
        rel = base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)).decode("utf-8")
    except (ValueError, UnicodeError):
        return "附件"
    name = _MEDIA_UUID_PREFIX_RE.sub("", Path(rel.replace("\\", "/")).name)
    return name.strip() or "附件"


def _placeholder(name: str) -> str:
    clean = " ".join(str(name or "").replace("[", "(").replace("]", ")").split())
    return f"[附件: {clean or '附件'}]"


def scrub_signed_urls(text: str) -> str:
    """把签名文件链接（含 Markdown 图片/链接写法）替换成 ``[附件: 文件名]`` 占位。"""
    if not text or "/api/" not in text:
        return text or ""

    def _md(match: re.Match[str]) -> str:
        label = match.group(1).strip()
        return _placeholder(label or _signed_name(match.group(3)))

    out = _SIGNED_MD_LINK_RE.sub(_md, text)
    return _SIGNED_URL_RE.sub(lambda m: _placeholder(_signed_name(m.group(2))), out)


def scrub_text(text: str) -> str:
    """导出文本统一脱敏：签名链接 → 占位，URL 中的凭证（userinfo / 敏感 query）→ 移除或 ``[REDACTED]``。"""
    out = scrub_signed_urls(str(text or ""))
    out = _URL_USERINFO_RE.sub(r"\1", out)
    return scrub_url_secrets(out)


def is_signed_url(url: str) -> bool:
    return bool(url) and _SIGNED_URL_RE.search(url) is not None


def _strip_internal_cards(text: str) -> str:
    """Remove internal ``card``/``ui`` blocks while keeping legitimate ``json`` and code fences."""
    if not text or "```" not in text:
        return scrub_text((text or "").strip())

    def _replace(match: re.Match[str]) -> str:
        lang = match.group(1).lower()
        body = match.group(2)
        if lang in ("card", "ui"):
            return ""
        # ``json`` block: only strip if it is actually a companion interactive card object.
        try:
            parsed = json.loads(body)
        except ValueError:
            return match.group(0)
        if isinstance(parsed, dict) and str(parsed.get("type") or "") in _CARD_TYPES:
            return ""
        return match.group(0)

    cleaned = _CARD_FENCE_RE.sub(_replace, text)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return scrub_text(cleaned.strip())


def _normalize_media(raw_media: Any) -> list[dict[str, str]]:
    """附件只保留类型与文件名，永远不输出可下载 URL。"""
    if not isinstance(raw_media, list):
        return []
    kind_labels = {"image": "图片", "video": "视频", "audio": "音频", "file": "文件"}
    items: list[dict[str, str]] = []
    for entry in raw_media:
        if isinstance(entry, dict):
            url = str(entry.get("url") or "").strip()
            name = str(entry.get("name") or entry.get("title") or "").strip()
            kind = str(entry.get("kind") or "file").strip().lower()
        elif isinstance(entry, str) and entry.strip():
            url, name, kind = entry.strip(), "", "file"
        else:
            continue
        if not name and url:
            match = _SIGNED_URL_RE.search(url)
            name = _signed_name(match.group(2)) if match else Path(urlparse(url).path).name
        items.append({
            "kind": kind,
            "label": kind_labels.get(kind, "附件"),
            "name": scrub_text(name) or "未命名附件",
        })
    return items


def _normalize_sources(raw_sources: Any) -> list[dict[str, str]]:
    if not isinstance(raw_sources, list):
        return []
    seen_urls: set[str] = set()
    sources: list[dict[str, str]] = []
    for item in raw_sources:
        if not isinstance(item, dict):
            continue
        raw_url = str(item.get("url") or "").strip()
        # 只保留 http(s) 来源地址；签名文件链接、javascript: 等一律只留标题文字
        is_web = raw_url.lower().startswith(("http://", "https://"))
        url = scrub_text(raw_url) if is_web and not is_signed_url(raw_url) else ""
        title = scrub_text(" ".join(str(item.get("title") or "").split()))
        domain = scrub_text(str(item.get("domain") or "").strip())
        if not domain and url.startswith(("http://", "https://")):
            domain = urlparse(url).netloc
        key = url or title
        if not key or key in seen_urls:
            continue
        seen_urls.add(key)
        entry: dict[str, str] = {"title": title or domain or url, "url": url}
        if domain:
            entry["domain"] = domain
        snippet = " ".join(str(item.get("snippet") or "").split())
        if snippet:
            entry["snippet"] = scrub_text(snippet)
        sources.append(entry)
    return sources


def sanitize_model_meta(raw: Any) -> dict[str, str] | None:
    """模型铭牌白名单：只留 provider/model/预设/推理强度，去掉 base_url、密钥等一切其它字段。"""
    if not isinstance(raw, dict):
        return None
    out: dict[str, str] = {}
    for key in _MODEL_META_KEYS:
        value = scrub_text(" ".join(str(raw.get(key) or "").split()))[:120]
        if value:
            out[key] = value
    return out if (out.get("model") or out.get("provider")) else None


def model_label(meta: dict[str, str] | None) -> str:
    if not meta:
        return ""
    return " · ".join(p for p in (meta.get("provider"), meta.get("model")) if p)


def _format_media_lines(media_items: list[dict[str, str]]) -> str:
    if not media_items:
        return ""
    return "\n".join(f"> 📎 {m['label']} {_placeholder(m['name'])}" for m in media_items)


def _format_sources_block(sources: list[dict[str, str]]) -> str:
    if not sources:
        return ""
    lines = ["**参考来源：**"]
    for idx, src in enumerate(sources, 1):
        title = src.get("title") or src.get("domain") or src.get("url") or f"来源 {idx}"
        url = src.get("url") or ""
        if url.startswith(("http://", "https://")):
            lines.append(f"{idx}. [{title}]({url})")
        else:
            lines.append(f"{idx}. {title}")
    return "\n".join(lines)


def _format_reasoning_block(reasoning: str) -> str:
    # Markdown 里用引用块而不是原始 HTML，避免在渲染器中注入标签
    quoted = "\n".join(f"> {line}" if line.strip() else ">" for line in reasoning.splitlines())
    return f"> **思考过程**\n>\n{quoted}"


def export_filename(title: str, chat_id: str, ext: str = "md") -> str:
    clean = _SAFE_FILENAME_RE.sub(" ", str(title or "").strip()).strip(" .")[:40]
    base = clean or f"chat-{chat_id[:8]}"
    return f"{base}.{ext.lstrip('.')}"


def _collect_reasoning(events: list[dict[str, Any]]) -> dict[str, str]:
    """按 turn 拼接落盘的思考段：同一段内的 delta 直接拼接，段与段之间空一行。"""
    segments: dict[str, list[str]] = {}
    open_parts: dict[str, list[str]] = {}

    def _close(tid: str) -> None:
        text = "".join(open_parts.pop(tid, [])).strip()
        if text:
            segments.setdefault(tid, []).append(text[:MAX_REASONING_CHARS])

    for ev in events:
        tid = str(ev.get("turn_id") or "").strip()
        if not tid:
            continue
        if ev.get("event") == "reasoning_delta":
            open_parts.setdefault(tid, []).append(str(ev.get("text") or ""))
        elif ev.get("event") == "reasoning_end":
            _close(tid)
    for tid in list(open_parts):
        _close(tid)
    return {tid: scrub_text("\n\n".join(parts)) for tid, parts in segments.items() if parts}


def export_chat(store: Any, chat_id: str) -> dict[str, Any]:
    """Build both structured ``turns`` and clean Chinese Markdown for ``chat_id``."""
    state = companion_state.read_companion_state()
    main_chat_id = state.get("chat_id")
    companion_name = scrub_text(str(state.get("name") or "").strip()) or "伙伴"

    raw_title = scrub_text(store.title(chat_id).strip())
    if raw_title:
        title = raw_title
    elif chat_id and chat_id == main_chat_id:
        title = "主要聊天"
    else:
        title = "对话记录"

    now_dt = datetime.now().astimezone()
    exported_at = now_dt.isoformat(timespec="seconds")
    exported_display = now_dt.strftime("%Y-%m-%d %H:%M:%S")

    turns: list[dict[str, Any]] = []
    turns_by_id: dict[str, dict[str, Any]] = {}
    events = list(store.events(chat_id))
    reasoning_by_turn = _collect_reasoning(events)
    model_by_turn: dict[str, dict[str, str]] = {}

    for ev in events:
        event_type = ev.get("event")
        if event_type not in ("user_message", "message"):
            continue
        if ev.get("kind") == "tool_hint" or ev.get("turn_phase") == "activity":
            continue
        source_meta = ev.get("source") if isinstance(ev.get("source"), dict) else {}
        if source_meta.get("kind") == "notice":
            continue

        tid = str(ev.get("turn_id") or "").strip()
        at_ms = int(ev.get("created_at_ms") or 0)
        text = _strip_internal_cards(str(ev.get("text") or ""))
        media = _normalize_media(ev.get("media_urls"))
        sources = _normalize_sources(ev.get("sources"))

        if event_type == "user_message":
            body_parts = [p for p in (text, _format_media_lines(media)) if p]
            user_body = "\n\n".join(body_parts)
            turn_entry: dict[str, Any] = {
                "turn_id": tid,
                "created_at_ms": at_ms,
                "user": user_body,
                "assistant": "",
                "speaker": companion_name,
                "media": list(media),
                "sources": list(sources),
            }
            turns.append(turn_entry)
            if tid:
                turns_by_id[tid] = turn_entry
            continue

        # Assistant / helper / proactive reply
        meta = sanitize_model_meta(ev.get("model_meta"))
        if meta and tid:
            model_by_turn[tid] = meta
        speaker = scrub_text(str(source_meta.get("label") or "").strip()) or companion_name
        body_parts = [p for p in (text, _format_media_lines(media)) if p]
        reply_body = "\n\n".join(body_parts)
        if not reply_body and not sources:
            continue

        target_turn = turns_by_id.get(tid) if tid else None
        if target_turn is None:
            target_turn = {
                "turn_id": tid,
                "created_at_ms": at_ms,
                "user": "",
                "assistant": reply_body,
                "speaker": speaker,
                "media": list(media),
                "sources": list(sources),
            }
            turns.append(target_turn)
            if tid:
                turns_by_id[tid] = target_turn
        else:
            if reply_body:
                target_turn["assistant"] = (
                    f"{target_turn['assistant']}\n\n{reply_body}" if target_turn["assistant"] else reply_body
                )
            if speaker != companion_name:
                target_turn["speaker"] = speaker
            if media:
                target_turn["media"].extend(media)
            if sources:
                existing_urls = {s.get("url") or s.get("title") for s in target_turn["sources"]}
                for src in sources:
                    key = src.get("url") or src.get("title")
                    if key not in existing_urls:
                        existing_urls.add(key)
                        target_turn["sources"].append(src)

    filtered_turns: list[dict[str, Any]] = []
    for t in turns:
        reasoning = reasoning_by_turn.get(t["turn_id"], "") if t["turn_id"] else ""
        if not t["user"] and not t["assistant"] and not t["sources"] and not reasoning:
            continue
        out_turn: dict[str, Any] = {
            "turn_id": t["turn_id"],
            "created_at_ms": t["created_at_ms"],
            "user": t["user"],
            "assistant": t["assistant"],
            "speaker": t["speaker"],
        }
        if reasoning:
            out_turn["reasoning"] = reasoning
        if t["turn_id"] in model_by_turn:
            out_turn["model"] = model_by_turn[t["turn_id"]]
        if t["media"]:
            out_turn["media"] = t["media"]
        if t["sources"]:
            out_turn["sources"] = t["sources"]
        filtered_turns.append(out_turn)

    md_sections: list[str] = [
        f"# {title}\n\n- 导出时间：{exported_display}\n- 会话 ID：`{chat_id}`",
        "---",
    ]

    if not filtered_turns:
        md_sections.append("_（暂无对话内容）_")
    else:
        for idx, t in enumerate(filtered_turns, 1):
            turn_blocks: list[str] = [f"## 第 {idx} 轮"]
            if t["user"]:
                turn_blocks.append(f"### 我\n\n{t['user']}")
            if t["assistant"] or t.get("sources") or t.get("reasoning"):
                label = model_label(t.get("model"))
                assistant_parts = [
                    p for p in (
                        f"_模型：{label}_" if label else "",
                        _format_reasoning_block(t["reasoning"]) if t.get("reasoning") else "",
                        t["assistant"],
                        _format_sources_block(t.get("sources") or []),
                    ) if p
                ]
                turn_blocks.append(f"### {t['speaker']}\n\n" + "\n\n".join(assistant_parts))
            md_sections.append("\n\n".join(turn_blocks))

    markdown = "\n\n".join(md_sections).rstrip() + "\n"
    return {
        "chat_id": chat_id,
        "title": title,
        "exported_at": exported_at,
        "exported_display": exported_display,
        "markdown": markdown,
        "turns": filtered_turns,
    }


def render_export(exported: dict[str, Any], fmt: str) -> tuple[str, str]:
    """``(正文, Content-Type)``：md / json（UTF-8、不转义中文）/ html（零脚本自包含页面）。"""
    if fmt == "json":
        return json.dumps(exported, ensure_ascii=False, indent=2), "application/json; charset=utf-8"
    if fmt == "html":
        from . import chat_export_html

        return chat_export_html.render_html(exported), "text/html; charset=utf-8"
    return exported["markdown"], "text/markdown; charset=utf-8"
