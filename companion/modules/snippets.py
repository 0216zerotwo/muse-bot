"""Reusable slash prompt templates (`snippets.json`) for Web, Android, and iOS composers."""

from __future__ import annotations

import json
import re
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

from muse.interceptors import scrub_url_secrets

from .fs_atomic import atomic_write_json
from .paths import get_webui_dir

DEFAULTS_VERSION = 1
MAX_SNIPPETS = 200
MAX_TITLE_CHARS = 80
MAX_BODY_CHARS = 4000
MAX_CATEGORY_CHARS = 32

RESERVED_COMMANDS: tuple[str, ...] = (
    "stop",
    "retry",
    "compact",
    "goal",
    "subgoal",
    "new",
    "reset",
    "undo",
    "approve",
    "cancel",
)
_RESERVED_SET = frozenset(RESERVED_COMMANDS)
COMMAND_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")

DEFAULT_SNIPPETS: tuple[dict[str, Any], ...] = (
    {
        "id": "builtin_polish",
        "title": "润色精修",
        "command": "polish",
        "body": "请帮我润色以下内容，使其表达自然流畅、逻辑清晰且不改变原意：\n\n{{input}}",
        "category": "写作",
        "pinned": False,
        "builtin": True,
    },
    {
        "id": "builtin_translate",
        "title": "中英互译",
        "command": "translate",
        "body": "请将以下内容进行地道的中英双语互译（中文译为英文，外文译为中文），并准确保留专业术语与代码标识符：\n\n{{input}}",
        "category": "翻译",
        "pinned": False,
        "builtin": True,
    },
    {
        "id": "builtin_summarize",
        "title": "结构化总结",
        "command": "summarize",
        "body": "请对以下内容进行结构化总结，依次提炼核心结论、关键要点与待办行动项：\n\n{{input}}",
        "category": "总结",
        "pinned": False,
        "builtin": True,
    },
    {
        "id": "builtin_review",
        "title": "代码审查",
        "command": "review",
        "body": "请对以下代码进行严格审查，重点排查并发竞态、安全隐患、边界缺陷与可维护性问题，并给出具体修复建议：\n\n{{input}}",
        "category": "编程",
        "pinned": False,
        "builtin": True,
    },
)

_LOCK = threading.RLock()


class SnippetError(ValueError):
    """Validation or conflict error carrying an HTTP-aligned status code."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def snippets_path() -> Path:
    return get_webui_dir() / "snippets.json"


def _now_ms() -> int:
    return int(time.time() * 1000)


def normalize_command(raw: Any) -> str:
    if not isinstance(raw, str):
        raise SnippetError(400, "请填写快捷指令名称")
    cleaned = raw.strip()
    if cleaned.startswith("/"):
        cleaned = cleaned[1:]
    cmd = cleaned.lower()
    if not cmd or not COMMAND_RE.match(cmd):
        raise SnippetError(
            400,
            "指令名称需由小写字母、数字、下划线或连字符组成（1~32 位，且以字母或数字开头）",
        )
    if cmd in _RESERVED_SET:
        raise SnippetError(400, f"/{cmd} 是系统保留指令，请换一个名称")
    return cmd


def _normalize_title(raw: Any) -> str:
    if not isinstance(raw, str):
        raise SnippetError(400, "请填写模板标题")
    title = scrub_url_secrets(" ".join(raw.split()).strip())
    if not title or len(title) > MAX_TITLE_CHARS:
        raise SnippetError(400, f"模板标题长度需在 1~{MAX_TITLE_CHARS} 字之间")
    return title


def _normalize_body(raw: Any) -> str:
    if not isinstance(raw, str):
        raise SnippetError(400, "请填写模板内容")
    normalized = raw.replace("\r\n", "\n").replace("\r", "\n")
    if not normalized.strip() or len(normalized) > MAX_BODY_CHARS:
        raise SnippetError(400, f"模板内容长度需在 1~{MAX_BODY_CHARS} 字之间")
    return scrub_url_secrets(normalized)


def _normalize_category(raw: Any) -> str:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise SnippetError(400, "模板分类格式不正确")
    return scrub_url_secrets(" ".join(raw.split()).strip())[:MAX_CATEGORY_CHARS]


def _normalize_pinned(raw: Any, *, default: bool = False) -> bool:
    if raw is None:
        return default
    if not isinstance(raw, bool):
        raise SnippetError(400, "置顶状态格式不正确")
    return raw


def _seed_defaults(base_ms: int | None = None) -> list[dict[str, Any]]:
    ts = base_ms if base_ms is not None else _now_ms()
    return [
        {
            "id": str(spec["id"]),
            "title": str(spec["title"]),
            "command": str(spec["command"]),
            "body": str(spec["body"]),
            "category": str(spec["category"]),
            "pinned": bool(spec["pinned"]),
            "builtin": True,
            "updated_at_ms": ts - idx,
        }
        for idx, spec in enumerate(DEFAULT_SNIPPETS)
    ]


def _coerce_stored_item(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    sid = str(raw.get("id") or "").strip()
    if not sid:
        return None
    try:
        cmd = normalize_command(str(raw.get("command") or ""))
        title = _normalize_title(str(raw.get("title") or ""))
        body = _normalize_body(str(raw.get("body") or ""))
    except SnippetError:
        return None
    cat_raw = raw.get("category")
    category = _normalize_category(str(cat_raw) if cat_raw is not None else "")
    pinned = bool(raw.get("pinned", False))
    builtin = bool(raw.get("builtin", False))
    raw_ts = raw.get("updated_at_ms")
    updated_at_ms = (
        int(raw_ts)
        if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool) and raw_ts > 0
        else _now_ms()
    )
    return {
        "id": sid,
        "title": title,
        "command": cmd,
        "body": body,
        "category": category,
        "pinned": pinned,
        "builtin": builtin,
        "updated_at_ms": updated_at_ms,
    }


def _sort_snippets(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(
        items,
        key=lambda item: (bool(item.get("pinned")), int(item.get("updated_at_ms") or 0)),
        reverse=True,
    )


def _save_locked(rows: list[dict[str, Any]], *, defaults_version: int = DEFAULTS_VERSION) -> None:
    atomic_write_json(
        snippets_path(),
        {"defaults": defaults_version, "snippets": rows},
        trailing_newline=True,
    )


def _load_or_seed_locked() -> list[dict[str, Any]]:
    path = snippets_path()
    if path.is_file():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raw = None
        if isinstance(raw, dict):
            defaults_ver = raw.get("defaults")
            raw_list = raw.get("snippets")
            if isinstance(defaults_ver, int) and defaults_ver >= DEFAULTS_VERSION and isinstance(raw_list, list):
                seen_ids: set[str] = set()
                seen_cmds: set[str] = set()
                valid_rows: list[dict[str, Any]] = []
                for entry in raw_list:
                    coerced = _coerce_stored_item(entry)
                    if coerced is None:
                        continue
                    if coerced["id"] in seen_ids or coerced["command"] in seen_cmds:
                        continue
                    seen_ids.add(coerced["id"])
                    seen_cmds.add(coerced["command"])
                    valid_rows.append(coerced)
                return valid_rows

    seeded = _seed_defaults()
    _save_locked(seeded, defaults_version=DEFAULTS_VERSION)
    return seeded


def _payload(rows: list[dict[str, Any]], *, item: dict[str, Any] | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {
        "snippets": _sort_snippets(rows),
        "reserved_commands": list(RESERVED_COMMANDS),
    }
    if item is not None:
        out["item"] = item
    return out


def list_snippets() -> dict[str, Any]:
    with _LOCK:
        rows = _load_or_seed_locked()
        return _payload(rows)


def create_snippet(
    *,
    title: Any,
    command: Any,
    body: Any,
    category: Any = None,
    pinned: Any = None,
) -> dict[str, Any]:
    clean_title = _normalize_title(title)
    clean_cmd = normalize_command(command)
    clean_body = _normalize_body(body)
    clean_cat = _normalize_category(category)
    clean_pinned = _normalize_pinned(pinned, default=False)

    with _LOCK:
        rows = _load_or_seed_locked()
        if any(item["command"] == clean_cmd for item in rows):
            raise SnippetError(409, f"快捷指令 /{clean_cmd} 已存在，请换一个指令名")
        if len(rows) >= MAX_SNIPPETS:
            raise SnippetError(400, f"快捷提示词最多保存 {MAX_SNIPPETS} 条")
        created = {
            "id": f"snip_{uuid.uuid4().hex[:10]}",
            "title": clean_title,
            "command": clean_cmd,
            "body": clean_body,
            "category": clean_cat,
            "pinned": clean_pinned,
            "builtin": False,
            "updated_at_ms": _now_ms(),
        }
        next_rows = [*rows, created]
        _save_locked(next_rows)
        return _payload(next_rows, item=created)


def update_snippet(snippet_id: Any, changes: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(snippet_id, str) or not snippet_id.strip():
        raise SnippetError(400, "缺少提示词模板 ID")
    sid = snippet_id.strip()
    editable_keys = ("title", "command", "body", "category", "pinned")
    if not any(k in changes for k in editable_keys):
        raise SnippetError(400, "请提供要修改的字段")

    new_title = _normalize_title(changes["title"]) if "title" in changes else None
    new_cmd = normalize_command(changes["command"]) if "command" in changes else None
    new_body = _normalize_body(changes["body"]) if "body" in changes else None
    new_cat = _normalize_category(changes["category"]) if "category" in changes else None
    new_pinned = _normalize_pinned(changes["pinned"]) if "pinned" in changes else None

    with _LOCK:
        rows = _load_or_seed_locked()
        target = next((item for item in rows if item["id"] == sid), None)
        if target is None:
            raise SnippetError(404, "找不到这条快捷提示词")
        if new_cmd is not None and any(
            item["command"] == new_cmd and item["id"] != sid for item in rows
        ):
            raise SnippetError(409, f"快捷指令 /{new_cmd} 已存在，请换一个指令名")

        updated = dict(target)
        if new_title is not None:
            updated["title"] = new_title
        if new_cmd is not None:
            updated["command"] = new_cmd
        if new_body is not None:
            updated["body"] = new_body
        if new_cat is not None:
            updated["category"] = new_cat
        if new_pinned is not None:
            updated["pinned"] = new_pinned
        updated["updated_at_ms"] = max(_now_ms(), int(target.get("updated_at_ms") or 0) + 1)

        next_rows = [updated if item["id"] == sid else item for item in rows]
        _save_locked(next_rows)
        return _payload(next_rows, item=updated)


def delete_snippet(snippet_id: Any) -> dict[str, Any]:
    if not isinstance(snippet_id, str) or not snippet_id.strip():
        raise SnippetError(400, "缺少提示词模板 ID")
    sid = snippet_id.strip()
    with _LOCK:
        rows = _load_or_seed_locked()
        next_rows = [item for item in rows if item["id"] != sid]
        if len(next_rows) == len(rows):
            raise SnippetError(404, "找不到这条快捷提示词")
        _save_locked(next_rows)
        return _payload(next_rows)


def reset_defaults() -> dict[str, Any]:
    default_cmds = {str(spec["command"]) for spec in DEFAULT_SNIPPETS}
    default_ids = {str(spec["id"]) for spec in DEFAULT_SNIPPETS}
    with _LOCK:
        rows = _load_or_seed_locked()
        custom_kept = [
            item
            for item in rows
            if not item.get("builtin")
            and item["id"] not in default_ids
            and item["command"] not in default_cmds
        ]
        defaults = _seed_defaults()
        next_rows = [*defaults, *custom_kept]
        _save_locked(next_rows)
        return _payload(next_rows)


def change_snippets(payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise SnippetError(400, "请求参数格式不正确")
    action = str(payload.get("action") or "").strip()
    if action == "create":
        return create_snippet(
            title=payload.get("title"),
            command=payload.get("command"),
            body=payload.get("body"),
            category=payload.get("category"),
            pinned=payload.get("pinned"),
        )
    if action == "update":
        nested = payload.get("changes") if isinstance(payload.get("changes"), dict) else {}
        merged_changes: dict[str, Any] = dict(nested)
        for key in ("title", "command", "body", "category", "pinned"):
            if key in payload:
                merged_changes[key] = payload[key]
        return update_snippet(payload.get("id"), merged_changes)
    if action == "delete":
        return delete_snippet(payload.get("id"))
    if action == "reset_defaults":
        return reset_defaults()
    raise SnippetError(400, "不支持的快捷提示词操作")


def export_for_backup() -> list[dict[str, Any]]:
    """Return sorted snippet records for zero-secret profile backup."""
    with _LOCK:
        return [dict(item) for item in _sort_snippets(_load_or_seed_locked())]


def preview_backup_items(raw_items: Any) -> tuple[list[dict[str, Any]], list[str]]:
    """Validate and normalize incoming backup snippets without touching disk."""
    warnings: list[str] = []
    if not isinstance(raw_items, list):
        return [], ["快捷提示词模块格式不正确，已跳过"]
    valid: list[dict[str, Any]] = []
    seen_cmds: set[str] = set()
    for idx, raw in enumerate(raw_items, 1):
        if not isinstance(raw, dict):
            warnings.append(f"第 {idx} 条快捷提示词格式无效，已跳过")
            continue
        try:
            cmd = normalize_command(raw.get("command"))
            title = _normalize_title(raw.get("title"))
            body = _normalize_body(raw.get("body"))
            category = _normalize_category(raw.get("category"))
            pinned = _normalize_pinned(raw.get("pinned"), default=False)
        except SnippetError as exc:
            warnings.append(f"快捷提示词第 {idx} 条跳过：{exc.message}")
            continue
        if cmd in seen_cmds:
            warnings.append(f"备份中重复的快捷指令 /{cmd} 已去重")
            continue
        seen_cmds.add(cmd)
        raw_id = str(raw.get("id") or "").strip()
        sid = raw_id if raw_id and len(raw_id) <= 64 else f"snip_{uuid.uuid4().hex[:10]}"
        raw_ts = raw.get("updated_at_ms")
        ts = (
            int(raw_ts)
            if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool) and raw_ts > 0
            else _now_ms()
        )
        valid.append({
            "id": sid,
            "title": title,
            "command": cmd,
            "body": body,
            "category": category,
            "pinned": pinned,
            "builtin": bool(raw.get("builtin", False)),
            "updated_at_ms": ts,
        })
        if len(valid) >= MAX_SNIPPETS:
            warnings.append(f"快捷提示词超过上限 {MAX_SNIPPETS} 条，超出部分已截断")
            break
    return valid, warnings


def apply_backup_items(
    raw_items: Any,
    *,
    mode: str,
    scrub_text: Callable[[str], str] | None = None,
) -> tuple[int, list[str]]:
    """Apply validated backup snippets in `merge` or `replace` mode."""
    valid, warnings = preview_backup_items(raw_items)
    if scrub_text is not None:
        for item in valid:
            item["title"] = scrub_text(item["title"])[:MAX_TITLE_CHARS] or item["title"]
            item["body"] = scrub_text(item["body"])[:MAX_BODY_CHARS] or item["body"]
            item["category"] = scrub_text(item["category"])[:MAX_CATEGORY_CHARS]

    with _LOCK:
        if mode == "replace":
            used_ids: set[str] = set()
            final_rows: list[dict[str, Any]] = []
            for item in valid:
                row = dict(item)
                if row["id"] in used_ids:
                    row["id"] = f"snip_{uuid.uuid4().hex[:10]}"
                used_ids.add(row["id"])
                final_rows.append(row)
            _save_locked(final_rows)
            return len(final_rows), warnings

        existing = _load_or_seed_locked()
        by_cmd: dict[str, dict[str, Any]] = {row["command"]: dict(row) for row in existing}
        used_ids = {row["id"] for row in existing}
        imported_count = 0
        for item in valid:
            cmd = item["command"]
            if cmd in by_cmd:
                current = by_cmd[cmd]
                by_cmd[cmd] = {
                    **item,
                    "id": current["id"],
                    "builtin": bool(current.get("builtin") or item.get("builtin")),
                }
                imported_count += 1
            elif len(by_cmd) < MAX_SNIPPETS:
                row = dict(item)
                if row["id"] in used_ids:
                    row["id"] = f"snip_{uuid.uuid4().hex[:10]}"
                used_ids.add(row["id"])
                by_cmd[cmd] = row
                imported_count += 1
            else:
                warnings.append(f"快捷提示词已达 {MAX_SNIPPETS} 条上限，跳过 /{cmd}")
        merged_rows = list(by_cmd.values())
        _save_locked(merged_rows)
        return imported_count, warnings


__all__ = [
    "COMMAND_RE",
    "DEFAULT_SNIPPETS",
    "MAX_BODY_CHARS",
    "MAX_SNIPPETS",
    "RESERVED_COMMANDS",
    "SnippetError",
    "apply_backup_items",
    "change_snippets",
    "create_snippet",
    "delete_snippet",
    "export_for_backup",
    "list_snippets",
    "normalize_command",
    "preview_backup_items",
    "reset_defaults",
    "snippets_path",
    "update_snippet",
]
