"""Zero-secret physically isolated profile backup export, dry-run preview, and restore.

Security architecture:
- Strict allowlist collection over user persona, memories, non-bundled skills, helper profiles,
  prompt snippets, long-term goals, cross-session bookmarks, and routine/feed preferences.
- Physically never reads or writes `.env`, `config.yaml`, `auth.json`, `vault/`, `vault-keys.json`,
  `devices.json`, `triggers.json`, `approval-grants.json`, `push/`, `media.key`, `muse.db`, or `state.db`.
- Dual-pass secret scrubbing (`scrub_url_secrets` + 12 high-risk secret/credential patterns) on
  both export and import, plus mandatory `SkillRegistry.save_skill(..., trusted_user=False)` security
  scanning on skill restore to block prompt-injection and secret-exfiltration payloads.
- Chat transcripts, `chats.json` (incl. per-chat `folder_id`) and `chat_folders.json` (旁聊文件夹) are not
  part of a profile backup: export never reads them and restore (merge or replace) never writes them, so
  side-chat folders are preserved losslessly across any profile import.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import re
import time
import uuid
from collections.abc import Sequence
from datetime import datetime, timezone
from typing import Any

from muse.interceptors import _URL_QUERY_SECRET, scrub_url_secrets
from muse.skills.registry import (
    SkillRegistry,
    validate_skill_markdown,
    validate_skill_name,
)
from muse.skills.scanner import scan_skill_content

from . import (
    bookmarks,
    companion_state,
    feed,
    followups,
    helpers,
    memory,
    memory_tidy,
    models,
    plans,
    routines,
    snippets,
)

PROFILE_SCHEMA = "musebot.profile.v1"
MAX_IMPORT_BYTES = 5 * 1024 * 1024

SECTIONS: tuple[str, ...] = (
    "companion",
    "memory",
    "skills",
    "helpers",
    "snippets",
    "goals",
    "bookmarks",
    "routines",
)
_SECTIONS_SET = frozenset(SECTIONS)
COUNT_KEYS: tuple[str, ...] = (
    "memory",
    "skills",
    "helpers",
    "snippets",
    "goals",
    "bookmarks",
)

EXCLUDED_STORES: tuple[str, ...] = (
    ".env",
    "config.yaml",
    "vault",
    "devices.json",
    "auth.json",
    "mcp_credentials",
)

_SUSPICIOUS_SECRET_KEYS = frozenset({
    ".env",
    "env",
    "config.yaml",
    "vault",
    "vault-keys.json",
    "devices",
    "devices.json",
    "auth",
    "auth.json",
    "mcp_credentials",
    "api_key",
    "api_keys",
    "apikey",
    "private_key",
    "secret_key",
    "client_secret",
    "access_token",
    "refresh_token",
    "id_token",
    "password",
    "totp_secret",
    "vapid_private_key",
    "media.key",
    "triggers.json",
    "approval-grants.json",
})

# Aligned with `tools/check_secrets.py` 12 high-risk secret rules (using `[B]EGIN` so static
# repository scanners never mistake the regex literal itself for a PEM block).
_PEM_BLOCK_RE = re.compile(
    r"-----[B]EGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----"
    r"[\s\S]*?"
    r"-----END (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----"
)
_BASIC_AUTH_URL_RE = re.compile(
    r"\b((?:https?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|ftp)://)"
    r"([^/\s:@\"'`<>]+):([^/\s@\"'`<>]+)@([^\s/\"'`<>]+)",
    re.IGNORECASE,
)
_HIGH_RISK_TOKEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "pem-private-key",
        re.compile(r"-----[B]EGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----"),
    ),
    (
        "openai-project-key",
        re.compile(r"\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}\b"),
    ),
    (
        "anthropic-api-key",
        re.compile(r"\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b"),
    ),
    (
        "openai-api-key",
        re.compile(r"\bsk-[A-Za-z0-9]{20,}\b"),
    ),
    (
        "xai-api-key",
        re.compile(r"\bxai-[A-Za-z0-9_-]{20,}\b"),
    ),
    (
        "google-api-key",
        re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"),
    ),
    (
        "aws-access-key",
        re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    ),
    (
        "github-token",
        re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}\b"),
    ),
    (
        "github-fine-grained-pat",
        re.compile(r"\bgithub_pat_[A-Za-z0-9_]{30,}\b"),
    ),
    (
        "gitlab-pat",
        re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b"),
    ),
    (
        "slack-token",
        re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{20,}\b"),
    ),
    (
        "telegram-bot-token",
        re.compile(r"\b\d{8,10}:[A-Za-z0-9_-]{35}\b"),
    ),
)

_ROUTINE_SCALAR_KEYS = (
    "brief_time",
    "checkins",
    "quiet_start",
    "quiet_end",
    "checkin_interval_h",
)
_COMPANION_EXPORT_KEYS = (
    "name",
    "tone",
    "user_name",
    "style_note",
    "theme_mode",
    "pet_size",
    "timezone",
)


class ProfileBackupError(ValueError):
    """Backup/restore contract error carrying an HTTP-aligned status code."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


class _SecretScrubber:
    """Recursive string sanitizer tracking total scrubbed secret occurrences."""

    def __init__(self) -> None:
        self.scrubbed_count = 0

    def scrub_str(self, text: str) -> str:
        if not text:
            return text
        out = text

        # 1) URL query secrets (`?api_key=...`, `&token=...`)
        if "?" in out or "&" in out:
            def _count_url_match(match: re.Match[str]) -> str:
                val = match.group(2)
                if val == "[REDACTED]":
                    return match.group(0)
                self.scrubbed_count += 1
                return f"{match.group(1)}[REDACTED]"

            out = _URL_QUERY_SECRET.sub(_count_url_match, out)
            out = scrub_url_secrets(out)

        # 2) Full multi-line PEM private key blocks first, then any standalone header
        if "PRIVATE KEY-----" in out:
            out, n_pem = _PEM_BLOCK_RE.subn("[REDACTED]", out)
            self.scrubbed_count += n_pem

        # 3) Basic-auth credentials embedded in URLs (`https://user:pass@host`)
        if "://" in out and "@" in out:
            def _repl_basic_auth(match: re.Match[str]) -> str:
                user, pwd = match.group(2), match.group(3)
                if user == "[REDACTED]" or pwd == "[REDACTED]":
                    return match.group(0)
                self.scrubbed_count += 1
                return f"{match.group(1)}[REDACTED]@{match.group(4)}"

            out = _BASIC_AUTH_URL_RE.sub(_repl_basic_auth, out)

        # 4) 12 high-risk API token / key patterns
        for _, pattern in _HIGH_RISK_TOKEN_PATTERNS:
            out, count = pattern.subn("[REDACTED]", out)
            self.scrubbed_count += count

        return out

    def scrub_value(self, value: Any) -> Any:
        if isinstance(value, str):
            return self.scrub_str(value)
        if isinstance(value, list):
            return [self.scrub_value(item) for item in value]
        if isinstance(value, tuple):
            return [self.scrub_value(item) for item in value]
        if isinstance(value, dict):
            return {str(k): self.scrub_value(v) for k, v in value.items()}
        return value


def _contains_residual_secret(serialized_json: str) -> bool:
    if _PEM_BLOCK_RE.search(serialized_json):
        return True
    for _, pattern in _HIGH_RISK_TOKEN_PATTERNS:
        if pattern.search(serialized_json):
            return True
    for match in _BASIC_AUTH_URL_RE.finditer(serialized_json):
        if match.group(2) != "[REDACTED]" and match.group(3) != "[REDACTED]":
            return True
    for match in _URL_QUERY_SECRET.finditer(serialized_json):
        if match.group(2) != "[REDACTED]":
            return True
    return False


def _detect_suspicious_keys(node: Any, path: str = "") -> list[str]:
    hits: list[str] = []
    if isinstance(node, dict):
        for raw_key, val in node.items():
            key_str = str(raw_key).strip()
            low = key_str.lower()
            loc = f"{path}.{key_str}" if path else key_str
            if low in _SUSPICIOUS_SECRET_KEYS:
                hits.append(loc)
            else:
                hits.extend(_detect_suspicious_keys(val, loc))
    elif isinstance(node, list):
        for idx, item in enumerate(node[:200]):
            hits.extend(_detect_suspicious_keys(item, f"{path}[{idx}]"))
    return hits


def export_filename(now: datetime | None = None) -> str:
    dt = now or datetime.now()
    return f"muse-profile-{dt:%Y-%m-%d}.json"


def parse_sections(raw: str | Sequence[str] | None, *, allow_empty: bool = False) -> list[str]:
    if raw is None:
        return list(SECTIONS)
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            if allow_empty:
                return []
            return list(SECTIONS)
        items = [part.strip().lower() for part in stripped.split(",") if part.strip()]
    elif isinstance(raw, Sequence):
        items = []
        for entry in raw:
            if not isinstance(entry, str):
                raise ProfileBackupError(400, "模块名称格式不正确")
            clean = entry.strip().lower()
            if clean:
                items.append(clean)
    else:
        raise ProfileBackupError(400, "模块列表格式不正确")

    if not items:
        if allow_empty:
            return []
        raise ProfileBackupError(400, "请至少选择一个备份模块")

    unknown = [sec for sec in items if sec not in _SECTIONS_SET]
    if unknown:
        raise ProfileBackupError(400, f"不支持的备份模块：{', '.join(dict.fromkeys(unknown))}")

    wanted = set(items)
    return [sec for sec in SECTIONS if sec in wanted]


def _is_portable_avatar(avatar: Any) -> bool:
    if not isinstance(avatar, str):
        return False
    val = avatar.strip()
    if not val or len(val) > 32:
        return False
    low = val.lower()
    if low.startswith(("image:", "custom:", "file:", "http:", "https:", "data:")):
        return False
    if "/" in val or "\\" in val or ".." in val:
        return False
    return True


# ── Export collectors (strict allowlist) ──────────────────────────────────────────────────────────

def _export_companion() -> dict[str, Any]:
    state = companion_state.read_companion_state()
    exported_state: dict[str, Any] = {key: state.get(key) for key in _COMPANION_EXPORT_KEYS}
    raw_avatar = state.get("avatar")
    exported_state["avatar"] = (
        raw_avatar if _is_portable_avatar(raw_avatar) else companion_state.DEFAULT_COMPANION_AVATAR
    )
    return {
        "state": exported_state,
        "soul": companion_state.read_user_soul(),
    }


def _export_memory() -> tuple[dict[str, Any], int]:
    store = memory._store()
    user_entries = [str(e) for e in memory._entries(store, "user") if str(e).strip()]
    memory_entries = [str(e) for e in memory._entries(store, "memory") if str(e).strip()]
    pins = memory._read_pins()
    meta = memory_tidy._read_meta()
    user_written = [str(e) for e in (meta.get("user_written") or []) if isinstance(e, str) and e.strip()]
    payload = {
        "user_entries": user_entries,
        "memory_entries": memory_entries,
        "pins": {
            "USER.md": list(pins.get("USER.md") or []),
            "MEMORY.md": list(pins.get("MEMORY.md") or []),
        },
        "user_written": user_written,
    }
    return payload, len(user_entries) + len(memory_entries)


def _export_skills() -> tuple[list[dict[str, Any]], int]:
    reg = SkillRegistry()
    out: list[dict[str, Any]] = []
    for rec in reg.scan_all(filter_platform=False):
        if rec.bundled:
            continue
        try:
            content = rec.skill_file.read_text(encoding="utf-8-sig")
        except OSError:
            continue
        entry: dict[str, Any] = {"name": rec.name, "content": content}
        if rec.category:
            entry["category"] = rec.category
        out.append(entry)
    return out, len(out)


def _export_helpers() -> tuple[list[dict[str, Any]], int]:
    rows = helpers.all_helpers()
    out: list[dict[str, Any]] = []
    for h in rows:
        out.append({
            "id": str(h.get("id") or ""),
            "name": str(h.get("name") or ""),
            "emoji": str(h.get("emoji") or "🤖"),
            "title": str(h.get("title") or ""),
            "instructions": str(h.get("instructions") or ""),
            "preset": str(h.get("preset") or ""),
            "notes": [str(n) for n in (h.get("notes") or []) if isinstance(n, str) and n.strip()],
            "habits": [
                {
                    "id": str(hb.get("id") or ""),
                    "text": str(hb.get("text") or ""),
                    "by": str(hb.get("by") or "you"),
                    "at": int(hb.get("at") or 0),
                }
                for hb in helpers.habits_of(h)
            ],
            "model": str(h.get("model") or ""),
            "is_default": bool(helpers.is_default(h)),
        })
    return out, len(out)


def _export_snippets() -> tuple[list[dict[str, Any]], int]:
    rows = snippets.export_for_backup()
    return rows, len(rows)


def _export_goals() -> tuple[list[dict[str, Any]], int]:
    raw_goals = plans._read()
    out: list[dict[str, Any]] = []
    for g in raw_goals:
        steps_out = []
        for s in g.get("steps") or []:
            if isinstance(s, dict) and str(s.get("text") or "").strip():
                step_item: dict[str, Any] = {
                    "text": str(s["text"]),
                    "status": s.get("status") if s.get("status") in plans.STATUSES else "pending",
                }
                if s.get("note"):
                    step_item["note"] = str(s["note"])[:120]
                steps_out.append(step_item)
        goal_copy: dict[str, Any] = {
            "id": str(g.get("id") or f"g_{uuid.uuid4().hex[:8]}"),
            "title": str(g.get("title") or ""),
            "steps": steps_out,
            "checkin": g.get("checkin") or None,
            "due": g.get("due") or None,
            "done": bool(g.get("done")),
            "paused": bool(g.get("paused")),
            "category": g.get("category") or None,
            "created_at": int(g.get("created_at") or 0),
        }
        if isinstance(g.get("log"), list) and g["log"]:
            goal_copy["log"] = [dict(entry) for entry in g["log"] if isinstance(entry, dict)][-40:]
        out.append(goal_copy)
    return out, len(out)


def _export_bookmarks(store: Any = None) -> tuple[list[dict[str, Any]], int]:
    db_path = bookmarks.bookmarks_db_path()
    if not db_path.is_file():
        return [], 0
    out: list[dict[str, Any]] = []
    with bookmarks._open_db() as (conn, _):
        rows = conn.execute(
            "SELECT * FROM bookmarks ORDER BY created_at_ms ASC, updated_at_ms ASC"
        ).fetchall()
        for row in rows:
            item = bookmarks._row_to_item(row, store=store)
            out.append({
                "id": item["id"],
                "chat_id": item["chat_id"],
                "turn_id": item["turn_id"],
                "role": item["role"],
                "chat_title": item["chat_title"],
                "speaker": item["speaker"],
                "text": item["text"],
                "note": item["note"],
                "tags": list(item["tags"]),
                "message_at_ms": item["message_at_ms"],
                "created_at_ms": item["created_at_ms"],
                "updated_at_ms": item["updated_at_ms"],
            })
    return out, len(out)


def _export_routines() -> dict[str, Any]:
    rt = routines.read_routines()
    fd = feed.payload()
    out: dict[str, Any] = {
        key: rt[key]
        for key in _ROUTINE_SCALAR_KEYS
        if key in rt
    }
    out["feed"] = {
        "instructions": str(fd.get("instructions") or feed.DEFAULT_INSTRUCTIONS),
        "daily": bool(fd.get("daily", True)),
        "time": str(fd.get("time") or "08:00"),
    }
    return out


def export_profile(
    *,
    adapter: Any = None,
    sections: str | Sequence[str] | None = None,
) -> dict[str, Any]:
    """Export a zero-secret, dual-scrubbed portable profile snapshot."""
    chosen = parse_sections(sections)
    store = getattr(adapter, "store", None) if adapter is not None else None

    raw_sections: dict[str, Any] = {}
    counts: dict[str, int] = {k: 0 for k in COUNT_KEYS}

    if "companion" in chosen:
        raw_sections["companion"] = _export_companion()
    if "memory" in chosen:
        raw_sections["memory"], counts["memory"] = _export_memory()
    if "skills" in chosen:
        raw_sections["skills"], counts["skills"] = _export_skills()
    if "helpers" in chosen:
        raw_sections["helpers"], counts["helpers"] = _export_helpers()
    if "snippets" in chosen:
        raw_sections["snippets"], counts["snippets"] = _export_snippets()
    if "goals" in chosen:
        raw_sections["goals"], counts["goals"] = _export_goals()
    if "bookmarks" in chosen:
        raw_sections["bookmarks"], counts["bookmarks"] = _export_bookmarks(store=store)
    if "routines" in chosen:
        raw_sections["routines"] = _export_routines()

    scrubber = _SecretScrubber()
    clean_sections = scrubber.scrub_value(raw_sections)
    serialized = json.dumps(clean_sections, ensure_ascii=False)
    if _contains_residual_secret(serialized):
        # Second-pass defense-in-depth guarantee
        clean_sections = scrubber.scrub_value(clean_sections)
        serialized = json.dumps(clean_sections, ensure_ascii=False)
    verified = not _contains_residual_secret(serialized)

    exported_at = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    return {
        "schema": PROFILE_SCHEMA,
        "exported_at": exported_at,
        "sections": clean_sections,
        "counts": counts,
        "security": {
            "zero_secrets_verified": verified,
            "scrubbed_count": scrubber.scrubbed_count,
            "excluded_stores": list(EXCLUDED_STORES),
        },
    }


# ── Import preview & restore ──────────────────────────────────────────────────────────────────────

def _parse_and_validate_envelope(
    payload: dict[str, Any],
) -> tuple[str, str, dict[str, Any], list[str], list[str]]:
    if not isinstance(payload, dict):
        raise ProfileBackupError(400, "请求参数格式不正确")

    action = str(payload.get("action") or "apply").strip().lower() or "apply"
    if action not in ("preview", "apply"):
        raise ProfileBackupError(400, "导入操作必须是 preview 或 apply")

    mode = str(payload.get("mode") or "merge").strip().lower() or "merge"
    if mode not in ("merge", "replace"):
        raise ProfileBackupError(400, "导入模式必须是 merge 或 replace")

    raw_data = payload.get("data")
    if isinstance(raw_data, str):
        encoded = raw_data.encode("utf-8")
        if len(encoded) > MAX_IMPORT_BYTES:
            raise ProfileBackupError(413, "备份文件体积超过 5 MB 上限")
        try:
            data = json.loads(raw_data)
        except ValueError:
            raise ProfileBackupError(400, "备份文件不是有效的 JSON") from None
    elif isinstance(raw_data, dict):
        encoded = json.dumps(raw_data, ensure_ascii=False).encode("utf-8")
        if len(encoded) > MAX_IMPORT_BYTES:
            raise ProfileBackupError(413, "备份文件体积超过 5 MB 上限")
        data = raw_data
    else:
        raise ProfileBackupError(400, "缺少有效的备份数据（data）")

    if not isinstance(data, dict) or data.get("schema") != PROFILE_SCHEMA:
        raise ProfileBackupError(400, f"备份文件格式不受支持（需要 {PROFILE_SCHEMA}）")

    raw_sections = data.get("sections")
    if not isinstance(raw_sections, dict):
        raise ProfileBackupError(400, "备份文件缺少有效的 sections 字段")

    warnings: list[str] = []

    # Check for suspicious injected secret keys anywhere in envelope or sections (excluding `security` metadata)
    envelope_probe = {k: v for k, v in data.items() if k != "security"}
    suspicious_hits = _detect_suspicious_keys(envelope_probe)
    if suspicious_hits:
        sample = ", ".join(suspicious_hits[:4])
        warnings.append(f"检测到疑似敏感凭证字段（{sample}），已自动拦截剥离且绝不落盘")

    unknown_sections = [str(k) for k in raw_sections if str(k) not in _SECTIONS_SET]
    if unknown_sections:
        warnings.append(f"已忽略未知或非白名单模块：{', '.join(unknown_sections[:5])}")

    available = [sec for sec in SECTIONS if sec in raw_sections]
    requested_raw = payload.get("sections")
    if requested_raw is None:
        selected = list(available)
    else:
        wanted = set(parse_sections(requested_raw))
        selected = [sec for sec in available if sec in wanted]

    scrubber = _SecretScrubber()
    sanitized_sections: dict[str, Any] = {}
    for sec in available:
        sanitized_sections[sec] = scrubber.scrub_value(raw_sections[sec])
    if scrubber.scrubbed_count > 0:
        warnings.append(
            f"检测到 {scrubber.scrubbed_count} 处疑似明文密钥或内嵌凭证，已自动强制脱敏为 [REDACTED]"
        )

    return action, mode, sanitized_sections, available, selected, warnings  # type: ignore[return-value]


def _preview_or_apply_companion(
    sec_data: Any,
    *,
    mode: str,
    apply: bool,
) -> tuple[int, list[str]]:
    warnings: list[str] = []
    if not isinstance(sec_data, dict):
        return 0, ["伙伴人设模块格式不正确，已跳过"]

    raw_state = sec_data.get("state") if isinstance(sec_data.get("state"), dict) else sec_data
    changes: dict[str, Any] = {}
    if isinstance(raw_state, dict):
        for key in _COMPANION_EXPORT_KEYS:
            if key not in raw_state:
                continue
            val = raw_state[key]
            if mode == "merge" and val is None:
                continue
            try:
                companion_state._FIELDS[key](val)
                changes[key] = val
            except ValueError:
                warnings.append(f"人设字段 {key} 格式不兼容，已跳过")
        if "avatar" in raw_state and raw_state["avatar"] is not None:
            av = raw_state["avatar"]
            if _is_portable_avatar(av):
                changes["avatar"] = av.strip()
            else:
                warnings.append("备份中的本地头像图片不可跨机迁移，已保留当前默认形象")

    raw_soul = sec_data.get("soul")
    valid_soul: str | None = None
    if isinstance(raw_soul, str):
        clean_soul = raw_soul.replace("\r\n", "\n").strip()
        if len(clean_soul) > companion_state.MAX_SOUL_CHARS:
            warnings.append(f"SOUL.md 超过 {companion_state.MAX_SOUL_CHARS} 字上限，已截断")
            clean_soul = clean_soul[: companion_state.MAX_SOUL_CHARS]
        if clean_soul or mode == "replace":
            valid_soul = clean_soul

    has_effect = bool(changes or valid_soul is not None)
    if not apply or not has_effect:
        return (1 if has_effect else 0), warnings

    if changes:
        companion_state.update_companion_state(changes)
    if valid_soul is not None:
        companion_state.write_user_soul(valid_soul)
    return 1, warnings


def _clean_memory_list(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            continue
        cleaned = item.replace("\r\n", "\n").strip()
        if not cleaned or len(cleaned) > 1000:
            continue
        if cleaned not in seen:
            seen.add(cleaned)
            out.append(cleaned)
    return out


def _preview_or_apply_memory(
    sec_data: Any,
    *,
    mode: str,
    apply: bool,
) -> tuple[int, list[str]]:
    warnings: list[str] = []
    if not isinstance(sec_data, dict):
        return 0, ["记忆模块格式不正确，已跳过"]

    user_entries = _clean_memory_list(sec_data.get("user_entries"))
    memory_entries = _clean_memory_list(sec_data.get("memory_entries"))
    raw_pins = sec_data.get("pins") if isinstance(sec_data.get("pins"), dict) else {}
    incoming_pins = {
        "USER.md": _clean_memory_list(raw_pins.get("USER.md")),
        "MEMORY.md": _clean_memory_list(raw_pins.get("MEMORY.md")),
    }
    incoming_user_written = _clean_memory_list(sec_data.get("user_written"))

    if not apply:
        return len(user_entries) + len(memory_entries), warnings

    imported_total = 0
    with memory._LOCK:
        store = memory._store()
        for file_name, target, wanted in (
            ("USER.md", "user", user_entries),
            ("MEMORY.md", "memory", memory_entries),
        ):
            current = [str(e) for e in memory._entries(store, target) if str(e).strip()]
            current_set = {e.strip() for e in current}
            if mode == "replace":
                wanted_set = {e.strip() for e in wanted}
                removed = [e for e in current if e.strip() not in wanted_set]
                if removed:
                    rm_ops = [{"action": "remove", "old_text": e, "matched_entry": e} for e in removed]
                    store.apply_batch(target, rm_ops)
                    memory_tidy.drop_user_written([*removed, *(e.strip() for e in removed)])
                    memory._drop_pins(file_name, [*removed, *(e.strip() for e in removed)])
                current = [str(e) for e in memory._entries(store, target) if str(e).strip()]
                current_set = {e.strip() for e in current}

            to_add = [e for e in wanted if e.strip() not in current_set]
            for entry in wanted:
                if entry.strip() in current_set:
                    imported_total += 1
            for entry in to_add:
                res = store.apply_batch(target, [{"action": "add", "content": entry}])
                err = memory._failed(res)
                if err:
                    warnings.append(f"{file_name} 条目未导入：{err}")
                else:
                    imported_total += 1

        final_store = memory._store()
        valid_by_file = {
            "USER.md": {e.strip() for e in memory._entries(final_store, "user") if e.strip()},
            "MEMORY.md": {e.strip() for e in memory._entries(final_store, "memory") if e.strip()},
        }

    with memory._PIN_LOCK:
        existing_pins = {} if mode == "replace" else memory._read_pins()
        merged_pins: dict[str, list[str]] = {}
        for file_name in ("USER.md", "MEMORY.md"):
            allowed = valid_by_file[file_name]
            combined = [*(existing_pins.get(file_name) or []), *incoming_pins[file_name]]
            deduped: list[str] = []
            seen_p: set[str] = set()
            for p in combined:
                ps = p.strip()
                if ps in allowed and ps not in seen_p:
                    seen_p.add(ps)
                    deduped.append(ps)
            merged_pins[file_name] = deduped
        memory._write_pins(merged_pins)

    for uw in incoming_user_written:
        if uw.strip() in valid_by_file["USER.md"] or uw.strip() in valid_by_file["MEMORY.md"]:
            memory_tidy.note_user_written(uw.strip())

    return imported_total, warnings


def _preview_or_apply_skills(
    sec_data: Any,
    *,
    mode: str,
    apply: bool,
) -> tuple[int, list[str]]:
    warnings: list[str] = []
    if not isinstance(sec_data, list):
        return 0, ["技能模块格式不正确，已跳过"]

    reg = SkillRegistry()
    bundled_names = reg.bundled_names()
    existing_by_name = {rec.name: rec for rec in reg.scan_all(filter_platform=False)}

    valid_candidates: list[tuple[str, str, str | None]] = []
    seen_names: set[str] = set()

    for idx, item in enumerate(sec_data, 1):
        if not isinstance(item, dict):
            warnings.append(f"第 {idx} 个技能条目格式无效，已跳过")
            continue
        name = str(item.get("name") or "").strip()
        content = str(item.get("content") or "")
        raw_cat = item.get("category")
        category = str(raw_cat).strip() if isinstance(raw_cat, str) and raw_cat.strip() else None

        name_err = validate_skill_name(name)
        if name_err:
            warnings.append(f"技能「{name or idx}」名称不合法：{name_err}")
            continue
        if name in seen_names:
            continue
        existing = existing_by_name.get(name) or reg.find_skill(name)
        if name in bundled_names or (existing is not None and existing.bundled):
            warnings.append(f"技能「{name}」与系统内置技能同名，已跳过")
            continue
        md_err = validate_skill_markdown(content)
        if md_err:
            warnings.append(f"技能「{name}」内容格式无效：{md_err}")
            continue
        scan_report = scan_skill_content(content, filename="SKILL.md")
        if not scan_report.ok:
            warnings.append(f"技能「{name}」未通过安全扫描，已拦截：{scan_report.summary_error()}")
            continue

        seen_names.add(name)
        valid_candidates.append((name, content, category))

    if not apply:
        return len(valid_candidates), warnings

    if mode == "replace":
        keep_names = {name for name, _, _ in valid_candidates}
        for rec in reg.scan_all(filter_platform=False):
            if not rec.bundled and rec.name not in keep_names:
                with contextlib.suppress(ValueError, OSError):
                    reg.delete_skill(rec.name, forbid_bundled=True)

    imported = 0
    for name, content, category in valid_candidates:
        existing = reg.find_skill(name)
        if existing is not None and existing.bundled:
            warnings.append(f"技能「{name}」与系统内置技能冲突，已跳过")
            continue
        try:
            # Mandatory untrusted security scan gate (`trusted_user=False`)
            reg.save_skill(
                name,
                content,
                category=category,
                create=(existing is None),
                trusted_user=False,
            )
            imported += 1
        except (ValueError, RuntimeError) as exc:
            warnings.append(f"技能「{name}」导入被拦截：{exc}")
    return imported, warnings


def _cleanup_deleted_chats_sync(adapter: Any, chat_ids: Sequence[str], *, store: Any = None) -> None:
    """Clean up followups, in-memory actors, active DB sessions, goals, and unreferenced media."""
    clean_ids = [str(cid) for cid in chat_ids if cid]
    if not clean_ids:
        return
    for cid in clean_ids:
        with contextlib.suppress(Exception):
            followups.invalidate_followups(cid)
    if adapter is not None:
        engine = getattr(adapter, "engine", None) or getattr(adapter, "_engine", None)
        del_chat_fn = getattr(adapter, "delete_chat", None) or getattr(engine, "delete_chat", None)
        if callable(del_chat_fn):
            loop = getattr(adapter, "loop", None)
            running_loop = None
            with contextlib.suppress(RuntimeError):
                running_loop = asyncio.get_running_loop()
            for cid in clean_ids:
                with contextlib.suppress(Exception):
                    if running_loop is not None:
                        res = del_chat_fn(cid)
                        if inspect.isawaitable(res):
                            running_loop.create_task(res)
                    elif loop is not None and callable(getattr(loop, "is_running", None)) and loop.is_running():
                        res = del_chat_fn(cid)
                        if inspect.isawaitable(res):
                            asyncio.run_coroutine_threadsafe(res, loop).result(timeout=5.0)
                    else:
                        res = del_chat_fn(cid)
                        if inspect.isawaitable(res):
                            asyncio.run(res)
        prune_fn = getattr(getattr(adapter, "media", None), "prune_unreferenced", None)
        eff_store = store if store is not None else getattr(adapter, "store", None)
        if callable(prune_fn) and eff_store is not None:
            with contextlib.suppress(Exception):
                prune_fn(eff_store)


def _preview_or_apply_helpers(
    sec_data: Any,
    *,
    mode: str,
    apply: bool,
    store: Any = None,
    adapter: Any = None,
) -> tuple[int, list[str]]:
    warnings: list[str] = []
    if not isinstance(sec_data, list):
        return 0, ["帮手模块格式不正确，已跳过"]

    known_presets = set((models.read_models().get("presets") or {}).keys())
    candidates: list[dict[str, Any]] = []
    seen_names: set[str] = set()

    for idx, raw in enumerate(sec_data, 1):
        if not isinstance(raw, dict):
            warnings.append(f"第 {idx} 个帮手配置格式无效，已跳过")
            continue
        name = helpers._clean(raw.get("name"), helpers._MAX_NAME)
        if not name:
            warnings.append(f"第 {idx} 个帮手缺少名称，已跳过")
            continue
        if name in seen_names:
            continue
        seen_names.add(name)

        orig_model = str(raw.get("model") or "").strip()
        eff_model = orig_model
        if orig_model and orig_model not in known_presets:
            eff_model = ""
            warnings.append(
                f"帮手「{name}」原模型预设「{orig_model}」在当前设备上不存在，已安全回退为主模型"
            )

        notes = [
            n
            for n in (helpers._clean(x, 300) for x in (raw.get("notes") or []) if isinstance(x, str))
            if n
        ][-helpers._MAX_NOTES :]
        habits_list: list[dict[str, Any]] = []
        seen_htext: set[str] = set()
        for hb in raw.get("habits") or []:
            if not isinstance(hb, dict):
                continue
            htext = helpers._clean(hb.get("text"), 120)
            if not htext or htext in seen_htext:
                continue
            seen_htext.add(htext)
            habits_list.append({
                "id": str(hb.get("id") or uuid.uuid4().hex[:8])[:16],
                "text": htext,
                "by": str(hb.get("by") or "you") if hb.get("by") in ("you", "chat", "learned") else "you",
                "at": int(hb.get("at") or int(time.time() * 1000)),
            })

        candidates.append({
            "name": name,
            "emoji": str(raw.get("emoji") or "🤖").strip()[:4] or "🤖",
            "title": helpers._clean(raw.get("title"), helpers._MAX_TITLE),
            "instructions": str(raw.get("instructions") or "").strip()[: helpers._MAX_INSTRUCTIONS],
            "preset": str(raw.get("preset") or "").strip()[:20],
            "notes": notes,
            "habits": habits_list[-helpers.MAX_HABITS :],
            "model": eff_model,
        })
        if len(candidates) >= helpers.MAX_HELPERS:
            if len(sec_data) > helpers.MAX_HELPERS:
                warnings.append(f"帮手数量超过上限 {helpers.MAX_HELPERS} 个，超出部分已跳过")
            break

    if not apply:
        return len(candidates), warnings

    if store is None:
        warnings.append("当前未挂载会话存储，帮手模块已跳过")
        return 0, warnings

    if mode == "replace":
        wanted_names = {c["name"] for c in candidates}
        deleted_chats: list[str] = []
        for existing in list(helpers.all_helpers()):
            if existing.get("name") not in wanted_names:
                deleted_chats.extend(helpers.delete(store, existing["id"]) or ())
        if deleted_chats:
            _cleanup_deleted_chats_sync(adapter, deleted_chats, store=store)

    imported = 0
    for cand in candidates:
        existing = next((h for h in helpers.all_helpers() if h.get("name") == cand["name"]), None)
        if existing is not None:
            merged_notes = (
                cand["notes"]
                if mode == "replace"
                else list(dict.fromkeys([*(existing.get("notes") or []), *cand["notes"]]))[-helpers._MAX_NOTES :]
            )
            helpers.update(
                store,
                existing["id"],
                {
                    "name": cand["name"],
                    "emoji": cand["emoji"],
                    "title": cand["title"],
                    "instructions": cand["instructions"],
                    "model": cand["model"],
                    "notes": merged_notes,
                },
            )
            with helpers._LOCK:
                rows = helpers._read()
                row = next((h for h in rows if h["id"] == existing["id"]), None)
                if row is not None:
                    if cand["preset"]:
                        row["preset"] = cand["preset"]
                    if mode == "replace":
                        row["habits"] = cand["habits"]
                    else:
                        cur_habits = helpers.habits_of(row)
                        cur_texts = {h["text"] for h in cur_habits}
                        row["habits"] = [
                            *cur_habits,
                            *(h for h in cand["habits"] if h["text"] not in cur_texts),
                        ][-helpers.MAX_HABITS :]
                    helpers._write(rows)
            imported += 1
        else:
            if len(helpers.all_helpers()) >= helpers.MAX_HELPERS:
                warnings.append(f"帮手数量已达 {helpers.MAX_HELPERS} 个上限，跳过「{cand['name']}」")
                continue
            created = helpers.create(
                store,
                {
                    "name": cand["name"],
                    "emoji": cand["emoji"],
                    "title": cand["title"],
                    "instructions": cand["instructions"],
                    "model": cand["model"],
                    **({"preset": cand["preset"]} if cand["preset"] else {}),
                },
            )
            if cand["notes"] or cand["habits"]:
                with helpers._LOCK:
                    rows = helpers._read()
                    row = next((h for h in rows if h["id"] == created["id"]), None)
                    if row is not None:
                        row["notes"] = cand["notes"]
                        row["habits"] = cand["habits"]
                        helpers._write(rows)
            imported += 1

    return imported, warnings


def _preview_or_apply_goals(
    sec_data: Any,
    *,
    mode: str,
    apply: bool,
) -> tuple[int, list[str]]:
    warnings: list[str] = []
    if not isinstance(sec_data, list):
        return 0, ["长期目标模块格式不正确，已跳过"]

    valid_goals: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    now_ms = int(time.time() * 1000)

    for idx, raw in enumerate(sec_data, 1):
        if not isinstance(raw, dict):
            warnings.append(f"第 {idx} 条目标格式无效，已跳过")
            continue
        title = " ".join(str(raw.get("title") or "").split())[:60]
        if not title:
            warnings.append(f"第 {idx} 条目标缺少标题，已跳过")
            continue

        checkin = str(raw.get("checkin") or "").strip() or None
        if checkin:
            try:
                plans.cron_expr(checkin)
            except ValueError:
                warnings.append(f"目标「{title}」跟进周期格式不兼容，已清除跟进时间")
                checkin = None

        due = str(raw.get("due") or "").strip() or None
        if due and not plans._DATE.match(due):
            warnings.append(f"目标「{title}」截止日期格式不兼容，已忽略截止日期")
            due = None

        category = str(raw.get("category") or "").strip() or None
        if category and category not in plans.CATEGORIES:
            category = "other"

        steps_out: list[dict[str, Any]] = []
        raw_steps = raw.get("steps") if isinstance(raw.get("steps"), list) else []
        for s in raw_steps[: plans._MAX_STEPS]:
            if isinstance(s, dict):
                stext = " ".join(str(s.get("text") or "").split())[:120]
                sstatus = s.get("status") if s.get("status") in plans.STATUSES else "pending"
                if stext:
                    entry: dict[str, Any] = {"text": stext, "status": sstatus}
                    if s.get("note"):
                        entry["note"] = str(s["note"])[:120]
                    steps_out.append(entry)
            elif isinstance(s, str) and s.strip():
                steps_out.append({"text": " ".join(s.split())[:120], "status": "pending"})

        gid = str(raw.get("id") or "").strip()
        if not gid or gid in seen_ids or len(gid) > 64:
            gid = f"g_{uuid.uuid4().hex[:8]}"
        seen_ids.add(gid)

        raw_created = raw.get("created_at")
        created_at = (
            int(raw_created)
            if isinstance(raw_created, (int, float)) and not isinstance(raw_created, bool) and raw_created > 0
            else now_ms
        )

        goal_obj: dict[str, Any] = {
            "id": gid,
            "title": title,
            "steps": steps_out,
            "checkin": checkin,
            "due": due,
            "done": bool(raw.get("done", False)),
            "paused": bool(raw.get("paused", False)),
            "category": category,
            "created_at": created_at,
            "job_id": None,  # Strip any foreign job_id; rebuilt locally via _sync_job
        }
        if isinstance(raw.get("log"), list) and raw["log"]:
            goal_obj["log"] = [dict(x) for x in raw["log"] if isinstance(x, dict)][-plans._MAX_LOG :]
        valid_goals.append(goal_obj)

    if not apply:
        return len(valid_goals), warnings

    with plans._LOCK:
        existing = plans._read()
        if mode == "replace":
            from muse.cron.jobs import remove_job

            for old in existing:
                if old.get("job_id"):
                    with contextlib.suppress(Exception):
                        remove_job(old["job_id"])
            for g in valid_goals:
                g["job_id"] = None
                plans._sync_job(g)
            plans._write(valid_goals)
            return len(valid_goals), warnings

        by_id = {str(g.get("id")): g for g in existing}
        by_title = {str(g.get("title")): g for g in existing}
        next_goals = list(existing)
        imported = 0
        for g in valid_goals:
            target = by_id.get(g["id"]) or by_title.get(g["title"])
            if target is not None:
                target["steps"] = g["steps"]
                target["checkin"] = g["checkin"]
                target["due"] = g["due"]
                target["done"] = g["done"]
                target["paused"] = g["paused"]
                target["category"] = g["category"]
                plans._sync_job(target)
                imported += 1
            else:
                g["job_id"] = None
                plans._sync_job(g)
                next_goals.append(g)
                by_id[g["id"]] = g
                by_title[g["title"]] = g
                imported += 1
        plans._write(next_goals)
        return imported, warnings


def _preview_or_apply_bookmarks(
    sec_data: Any,
    *,
    mode: str,
    apply: bool,
    store: Any = None,
) -> tuple[int, list[str]]:
    warnings: list[str] = []
    if not isinstance(sec_data, list):
        return 0, ["收藏夹模块格式不正确，已跳过"]

    valid: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str, str]] = set()

    for idx, raw in enumerate(sec_data, 1):
        if not isinstance(raw, dict):
            warnings.append(f"第 {idx} 条收藏记录格式无效，已跳过")
            continue
        try:
            cid = bookmarks._normalize_chat_id(raw.get("chat_id"))
            tid = bookmarks._normalize_turn_id(raw.get("turn_id"))
            role = bookmarks._normalize_role(raw.get("role"), default="assistant")
            note = bookmarks._normalize_note(raw.get("note"))
            tags = bookmarks._normalize_tags(raw.get("tags"))
        except ValueError as exc:
            warnings.append(f"收藏记录第 {idx} 条跳过：{exc}")
            continue
        text = str(raw.get("text") or raw.get("content") or "").strip()
        if not text:
            warnings.append(f"收藏记录第 {idx} 条内容为空，已跳过")
            continue
        uniq = (cid, tid, role)
        if uniq in seen_keys:
            continue
        seen_keys.add(uniq)
        raw_at = raw.get("message_at_ms")
        msg_at_ms = (
            int(raw_at)
            if isinstance(raw_at, (int, float)) and not isinstance(raw_at, bool) and raw_at > 0
            else 0
        )
        valid.append({
            "chat_id": cid,
            "turn_id": tid,
            "role": role,
            "text": text,
            "chat_title": str(raw.get("chat_title") or "对话"),
            "speaker": str(raw.get("speaker") or ""),
            "note": note,
            "tags": tags,
            "message_at_ms": msg_at_ms,
        })

    if not apply:
        return len(valid), warnings

    if mode == "replace" and bookmarks.bookmarks_db_path().is_file():
        with bookmarks._open_db() as (conn, _):
            with bookmarks._tx_on(conn):
                conn.execute("DELETE FROM bookmarks")
                conn.execute("DELETE FROM bookmarks_fts")

    imported = 0
    for item in valid:
        try:
            bookmarks.add_bookmark(
                chat_id=item["chat_id"],
                turn_id=item["turn_id"],
                role=item["role"],
                text=item["text"],
                chat_title=item["chat_title"],
                speaker=item["speaker"],
                note=item["note"],
                tags=item["tags"],
                message_at_ms=item["message_at_ms"],
                store=store,
            )
            imported += 1
        except ValueError as exc:
            warnings.append(f"收藏条目导入跳过：{exc}")
    return imported, warnings


def _preview_or_apply_routines(
    sec_data: Any,
    *,
    mode: str,
    apply: bool,
) -> tuple[int, list[str]]:
    warnings: list[str] = []
    if not isinstance(sec_data, dict):
        return 0, ["例行与动态偏好模块格式不正确，已跳过"]

    routine_changes: dict[str, Any] = {}
    for key in _ROUTINE_SCALAR_KEYS:
        if key not in sec_data:
            continue
        val = sec_data[key]
        if mode == "merge" and key == "brief_time" and val is None:
            continue
        routine_changes[key] = val

    raw_feed = sec_data.get("feed") if isinstance(sec_data.get("feed"), dict) else sec_data
    feed_changes: dict[str, Any] = {}
    if isinstance(raw_feed, dict):
        if "instructions" in raw_feed and isinstance(raw_feed["instructions"], str):
            feed_changes["instructions"] = raw_feed["instructions"]
        if "daily" in raw_feed and isinstance(raw_feed["daily"], bool):
            feed_changes["daily"] = raw_feed["daily"]
        if "time" in raw_feed and isinstance(raw_feed["time"], str):
            if feed._TIME.match(raw_feed["time"]):
                feed_changes["time"] = raw_feed["time"]
            else:
                warnings.append("动态更新时间格式不正确，已跳过")

    has_any = bool(routine_changes or feed_changes)
    if not apply or not has_any:
        return (1 if has_any else 0), warnings

    applied_any = False
    if feed_changes:
        try:
            feed.update(feed_changes)
            applied_any = True
        except ValueError as exc:
            warnings.append(f"动态偏好恢复部分跳过：{exc}")

    if routine_changes:
        try:
            routines.update_routines(routine_changes)
            applied_any = True
        except ValueError as exc:
            msg = str(exc)
            if "不支持的日常字段" in msg:
                legacy_subset = {
                    k: routine_changes[k]
                    for k in ("brief_time", "checkins")
                    if k in routine_changes
                }
                if legacy_subset:
                    try:
                        routines.update_routines(legacy_subset)
                        applied_any = True
                    except ValueError as sub_exc:
                        warnings.append(f"日常提醒需在开启主对话后生效：{sub_exc}")
            else:
                # Even before a main chat exists, persist valid quiet-hours / interval preferences to routines.json
                if hasattr(routines, "_read_prefs") and hasattr(routines, "_write_prefs"):
                    with routines._LOCK:
                        prefs = routines._read_prefs()
                        prefs_changed = False
                        for pkey in ("quiet_start", "quiet_end"):
                            if pkey in routine_changes and routines._is_valid_hour(routine_changes[pkey]):
                                prefs[pkey] = int(routine_changes[pkey])
                                prefs_changed = True
                        if "checkin_interval_h" in routine_changes and routines._is_valid_interval(
                            routine_changes["checkin_interval_h"]
                        ):
                            prefs["checkin_interval_h"] = int(routine_changes["checkin_interval_h"])
                            prefs_changed = True
                        if prefs_changed:
                            routines._write_prefs(prefs)
                            applied_any = True
                if routine_changes.get("brief_time") or routine_changes.get("checkins"):
                    warnings.append(f"日常提醒恢复提示：{msg}")

    return (1 if applied_any else 0), warnings


def import_profile(
    payload: dict[str, Any],
    *,
    adapter: Any = None,
) -> dict[str, Any]:
    """Preview (`action='preview'`, dry-run) or apply (`action='apply'`) a profile backup."""
    action, mode, sanitized_sections, available, selected, warnings = _parse_and_validate_envelope(
        payload
    )
    is_apply = action == "apply"
    store = getattr(adapter, "store", None) if adapter is not None else None

    result_counts: dict[str, int] = {sec: 0 for sec in SECTIONS}

    if "companion" in selected:
        cnt, w = _preview_or_apply_companion(
            sanitized_sections["companion"], mode=mode, apply=is_apply
        )
        result_counts["companion"] = cnt
        warnings.extend(w)

    if "memory" in selected:
        cnt, w = _preview_or_apply_memory(
            sanitized_sections["memory"], mode=mode, apply=is_apply
        )
        result_counts["memory"] = cnt
        warnings.extend(w)

    if "skills" in selected:
        cnt, w = _preview_or_apply_skills(
            sanitized_sections["skills"], mode=mode, apply=is_apply
        )
        result_counts["skills"] = cnt
        warnings.extend(w)

    if "helpers" in selected:
        cnt, w = _preview_or_apply_helpers(
            sanitized_sections["helpers"], mode=mode, apply=is_apply, store=store, adapter=adapter
        )
        result_counts["helpers"] = cnt
        warnings.extend(w)

    if "snippets" in selected:
        if is_apply:
            scrubber = _SecretScrubber()
            cnt, w = snippets.apply_backup_items(
                sanitized_sections["snippets"],
                mode=mode,
                scrub_text=scrubber.scrub_str,
            )
        else:
            valid_snips, w = snippets.preview_backup_items(sanitized_sections["snippets"])
            cnt = len(valid_snips)
        result_counts["snippets"] = cnt
        warnings.extend(w)

    if "goals" in selected:
        cnt, w = _preview_or_apply_goals(
            sanitized_sections["goals"], mode=mode, apply=is_apply
        )
        result_counts["goals"] = cnt
        warnings.extend(w)

    if "bookmarks" in selected:
        cnt, w = _preview_or_apply_bookmarks(
            sanitized_sections["bookmarks"], mode=mode, apply=is_apply, store=store
        )
        result_counts["bookmarks"] = cnt
        warnings.extend(w)

    if "routines" in selected:
        cnt, w = _preview_or_apply_routines(
            sanitized_sections["routines"], mode=mode, apply=is_apply
        )
        result_counts["routines"] = cnt
        warnings.extend(w)

    if not is_apply:
        return {
            "ok": True,
            "mode": mode,
            "available_sections": available,
            "counts": result_counts,
            "warnings": warnings,
        }

    sync_fn = getattr(adapter, "sync_identity", None) if adapter is not None else None
    if callable(sync_fn):
        sync_fn()

    return {
        "ok": True,
        "mode": mode,
        "imported": result_counts,
        "warnings": warnings,
    }


__all__ = [
    "COUNT_KEYS",
    "EXCLUDED_STORES",
    "MAX_IMPORT_BYTES",
    "PROFILE_SCHEMA",
    "ProfileBackupError",
    "SECTIONS",
    "export_filename",
    "export_profile",
    "import_profile",
    "parse_sections",
]
