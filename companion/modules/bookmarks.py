"""Cross-session curated message Bookmarks stored in `<MUSE_HOME>/bookmarks.db` (SQLite WAL + FTS5 hybrid)."""

from __future__ import annotations

import contextlib
import json
import logging
import os
import random
import re
import sqlite3
import stat
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from muse.interceptors import scrub_url_secrets
from muse.paths import get_muse_home

from . import companion_state

logger = logging.getLogger(__name__)

DEFAULT_BOOKMARK_LIMIT = 50
MAX_BOOKMARK_LIMIT = 200
MAX_CONTENT_CHARS = 65_536
MAX_NOTE_CHARS = 2_000
MAX_TITLE_CHARS = 120
MAX_SPEAKER_CHARS = 60
MAX_TAG_CHARS = 32
MAX_TAGS_PER_ITEM = 12

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS bookmarks (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    role TEXT NOT NULL,
    chat_title TEXT NOT NULL DEFAULT '',
    speaker TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    message_at_ms INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    UNIQUE(chat_id, turn_id, role)
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_created ON bookmarks(created_at_ms DESC, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_bookmarks_chat ON bookmarks(chat_id, created_at_ms DESC);
"""

_FTS_DELETE_TRIGGER_SQL = """
CREATE TRIGGER IF NOT EXISTS bookmarks_fts_ad AFTER DELETE ON bookmarks
BEGIN
    DELETE FROM bookmarks_fts WHERE rowid = old.rowid;
END;
"""

_CARD_FENCE_RE = re.compile(r"```(card|json|ui)[ \t]*\n([\s\S]*?)\n```")
_CARD_TYPES = frozenset({"choices", "buttons", "widget", "pictures", "confirm", "approval"})

_CJK_RANGES = (
    (0x4E00, 0x9FFF),
    (0x3400, 0x4DBF),
    (0x20000, 0x2A6DF),
    (0x3040, 0x309F),
    (0x30A0, 0x30FF),
    (0xAC00, 0xD7AF),
)
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]+")
_ASCII_RUN_RE = re.compile(r"[A-Za-z0-9_.\-+#]+")
_TOKEN_RE = re.compile(r'"([^"]+)"|(\S+)')
_PUNCT_SPLIT_RE = re.compile(r"[，。！？；：、（）()【】\[\]「」『』《》〈〉\"'`/\\|]+")
_FTS_OPERATORS = frozenset({"AND", "OR", "NOT", "NEAR"})
_CJK_STOP_CHARS = frozenset("的了是在我有你他她它这那和与及或把被给向往从到吗呢吧啊着过就都也还很最让使")

_DB_LOCKS_GUARD = threading.RLock()
_DB_LOCKS: dict[str, threading.RLock] = {}


def bookmarks_db_path(home: Path | str | None = None) -> Path:
    """Resolve `<MUSE_HOME>/bookmarks.db` dynamically so `muse_home_override` stays isolated."""
    base = Path(home).expanduser() if home is not None else get_muse_home()
    return base / "bookmarks.db"


def _lock_for(db_path: Path) -> threading.RLock:
    key = str(db_path.resolve(strict=False))
    with _DB_LOCKS_GUARD:
        return _DB_LOCKS.setdefault(key, threading.RLock())


def _scrub_utf8(text: str) -> str:
    try:
        text.encode("utf-8")
        cleaned = text
    except UnicodeEncodeError:
        cleaned = text.encode("utf-8", "replace").decode("utf-8")
    return scrub_url_secrets(cleaned)


def _strip_internal_cards(text: str) -> str:
    if not text or "```" not in text:
        return _scrub_utf8((text or "").strip())

    def _replace(match: re.Match[str]) -> str:
        lang = match.group(1).lower()
        body = match.group(2)
        if lang in ("card", "ui"):
            return ""
        try:
            parsed = json.loads(body)
        except ValueError:
            return match.group(0)
        if isinstance(parsed, dict) and str(parsed.get("type") or "") in _CARD_TYPES:
            return ""
        return match.group(0)

    cleaned = _CARD_FENCE_RE.sub(_replace, text)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
    return _scrub_utf8(cleaned)


def _normalize_chat_id(raw_chat_id: Any) -> str:
    raw = str(raw_chat_id or "").strip()
    if raw.startswith("websocket:"):
        raw = raw[len("websocket:") :].strip()
    if not raw or "/" in raw or "\\" in raw or ".." in raw:
        raise ValueError("缺少有效的会话 ID")
    return raw


def _normalize_optional_chat_id(raw_chat_id: Any) -> str | None:
    raw = str(raw_chat_id or "").strip()
    if not raw:
        return None
    if raw.startswith("websocket:"):
        raw = raw[len("websocket:") :].strip()
    return raw or None


def _normalize_turn_id(raw_turn_id: Any) -> str:
    tid = str(raw_turn_id or "").strip()
    if not tid:
        raise ValueError("缺少消息回合 ID（turn_id）")
    return tid[:128]


def _normalize_role(raw_role: Any, *, default: str = "assistant") -> str:
    val = str(raw_role or "").strip().lower()
    if not val:
        return default
    if val in ("assistant", "reply", "bot"):
        return "assistant"
    if val == "user":
        return "user"
    raise ValueError("消息角色必须是 assistant 或 user")


def _normalize_tags(raw_tags: Any) -> list[str]:
    if raw_tags is None:
        return []
    candidates: list[str] = []
    if isinstance(raw_tags, str):
        candidates = [part.strip() for part in re.split(r"[,，\n]+", raw_tags) if part.strip()]
    elif isinstance(raw_tags, (list, tuple, set)):
        for item in raw_tags:
            if item is not None:
                s = " ".join(str(item).split()).strip()
                if s:
                    candidates.append(s)
    else:
        raise ValueError("标签格式不正确")

    cleaned: list[str] = []
    seen_low: set[str] = set()
    for tag in candidates:
        safe = _scrub_utf8(" ".join(tag.split()))[:MAX_TAG_CHARS].strip(" #")
        if not safe:
            continue
        low = safe.casefold()
        if low not in seen_low:
            seen_low.add(low)
            cleaned.append(safe)
        if len(cleaned) >= MAX_TAGS_PER_ITEM:
            break
    return cleaned


def _normalize_note(raw_note: Any) -> str:
    if raw_note is None:
        return ""
    if not isinstance(raw_note, str):
        raise ValueError("备注格式不正确")
    return _scrub_utf8(raw_note.strip())[:MAX_NOTE_CHARS]


def _has_cjk(text: str) -> bool:
    return any(any(lo <= ord(ch) <= hi for lo, hi in _CJK_RANGES) for ch in text)


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _ensure_fts_table(conn: sqlite3.Connection) -> str:
    existing = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bookmarks_fts'"
    ).fetchone()
    if existing is not None:
        return "unicode61" if "unicode61" in (existing["sql"] or "").lower() else "trigram"
    try:
        conn.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS bookmarks_fts "
            "USING fts5(chat_title, speaker, content, note, tags_text, tokenize='trigram')"
        )
        return "trigram"
    except sqlite3.OperationalError as exc:
        msg = str(exc).lower()
        if "trigram" not in msg and "tokenizer" not in msg:
            raise
        logger.warning("SQLite lacks FTS5 trigram tokenizer for bookmarks (%s); falling back to unicode61", type(exc).__name__)
        conn.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS bookmarks_fts "
            "USING fts5(chat_title, speaker, content, note, tags_text, tokenize='unicode61')"
        )
        return "unicode61"


@contextmanager
def _tx_on(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    deadline = time.monotonic() + 8.0
    while True:
        try:
            conn.execute("BEGIN IMMEDIATE")
            break
        except sqlite3.OperationalError as exc:
            if "locked" not in str(exc).lower() or time.monotonic() >= deadline:
                raise
            time.sleep(random.uniform(0.01, 0.05))
    try:
        yield conn
    except BaseException:
        with contextlib.suppress(sqlite3.Error):
            conn.execute("ROLLBACK")
        raise
    else:
        conn.execute("COMMIT")


def _secure_db_files(db_path: Path) -> None:
    if os.name == "nt":
        return
    for cand in (db_path, db_path.with_name(f"{db_path.name}-wal"), db_path.with_name(f"{db_path.name}-shm")):
        with contextlib.suppress(OSError):
            st = os.lstat(cand)
            if not stat.S_ISLNK(st.st_mode) and stat.S_ISREG(st.st_mode):
                os.chmod(cand, 0o600)


@contextmanager
def _open_db(home: Path | str | None = None) -> Iterator[tuple[sqlite3.Connection, str]]:
    db_path = bookmarks_db_path(home)
    lock = _lock_for(db_path)
    with lock:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(
            str(db_path),
            timeout=5.0,
            isolation_level=None,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA busy_timeout=5000")
            deadline = time.monotonic() + 5.0
            while True:
                try:
                    conn.execute("PRAGMA journal_mode=WAL")
                    break
                except sqlite3.OperationalError as exc:
                    if "locked" not in str(exc).lower() or time.monotonic() >= deadline:
                        break
                    time.sleep(random.uniform(0.01, 0.05))
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA foreign_keys=ON")
            _secure_db_files(db_path)
            with _tx_on(conn):
                for stmt in _SCHEMA_SQL.strip().split(";"):
                    if stmt.strip():
                        conn.execute(stmt.strip())
                tokenizer = _ensure_fts_table(conn)
                conn.execute(_FTS_DELETE_TRIGGER_SQL.strip())
            _secure_db_files(db_path)
            yield conn, tokenizer
        finally:
            with contextlib.suppress(Exception):
                conn.close()
            _secure_db_files(db_path)


def _extract_query_terms(query: str) -> tuple[list[str], list[str]]:
    cleaned = " ".join((query or "").strip().split())[:512]
    if not cleaned:
        return [], []

    primary: list[str] = []
    seen_primary: set[str] = set()

    def _add_primary(tok: str) -> None:
        t = tok.strip()
        if not t:
            return
        low = t.casefold()
        if low not in seen_primary:
            seen_primary.add(low)
            primary.append(t)

    for match in _TOKEN_RE.finditer(cleaned):
        phrase, bare = match.group(1), match.group(2)
        if phrase is not None:
            _add_primary(phrase)
            continue
        raw_tok = (bare or "").strip()
        if not raw_tok or raw_tok.upper() in _FTS_OPERATORS:
            continue
        if raw_tok.endswith("*") and len(raw_tok) > 1:
            raw_tok = raw_tok.rstrip("*")
        for piece in _PUNCT_SPLIT_RE.split(raw_tok):
            piece = piece.strip()
            if not piece or piece.upper() in _FTS_OPERATORS:
                continue
            _add_primary(piece)
            if _has_cjk(piece) and _ASCII_RUN_RE.search(piece):
                for m_cjk in _CJK_RUN_RE.finditer(piece):
                    _add_primary(m_cjk.group(0))
                for m_asc in _ASCII_RUN_RE.finditer(piece):
                    _add_primary(m_asc.group(0))

    sub_terms: list[str] = []
    seen_sub = set(seen_primary)
    for term in primary:
        if not _has_cjk(term):
            continue
        for m_cjk in _CJK_RUN_RE.finditer(term):
            run = m_cjk.group(0)
            if len(run) < 4:
                continue
            for n_gram in (3, 2):
                for i in range(0, len(run) - n_gram + 1):
                    gram = run[i : i + n_gram]
                    if all(ch in _CJK_STOP_CHARS for ch in gram):
                        continue
                    if n_gram == 2 and (gram[0] in _CJK_STOP_CHARS or gram[-1] in _CJK_STOP_CHARS):
                        continue
                    low = gram.casefold()
                    if low not in seen_sub:
                        seen_sub.add(low)
                        sub_terms.append(gram)
                        if len(sub_terms) >= 20:
                            return primary, sub_terms
    return primary, sub_terms


def _fts_usable(term: str, tokenizer: str) -> bool:
    return len(term) >= 3 if tokenizer == "trigram" else (bool(term) and not _has_cjk(term))


def _resolve_message_from_store(
    store: Any,
    chat_id: str,
    turn_id: str,
    role: str,
    *,
    fallback_text: str = "",
    fallback_title: str = "",
    fallback_speaker: str = "",
    fallback_at_ms: int = 0,
) -> tuple[str, str, str, int]:
    """Extract `(clean_content, chat_title, speaker, message_at_ms)` prioritizing `store.events(chat_id)`."""
    state_info: dict[str, Any] = {}
    with contextlib.suppress(Exception):
        state_info = companion_state.read_companion_state()
    main_chat_id = str(state_info.get("chat_id") or "")
    companion_name = str(state_info.get("name") or "").strip() or "伙伴"

    store_title = ""
    store_text = ""
    store_speaker = ""
    store_at_ms = 0

    if store is not None and hasattr(store, "exists"):
        try:
            exists = bool(store.exists(chat_id))
        except Exception:
            exists = False
        if exists:
            with contextlib.suppress(Exception):
                meta = store.meta(chat_id) if hasattr(store, "meta") else {}
                raw_t = store.title(chat_id).strip() if hasattr(store, "title") else ""
                store_title = raw_t or str(meta.get("title") or meta.get("helper") or "").strip()
            if not store_title and main_chat_id and chat_id == main_chat_id:
                store_title = "主要聊天"

            first_user_snippet = ""
            matched_parts: list[str] = []
            preferred_speaker = str(fallback_speaker or "").strip()
            speaker_specific_parts: list[str] = []

            with contextlib.suppress(Exception):
                for ev in store.events(chat_id):
                    ev_type = ev.get("event")
                    if ev_type not in ("user_message", "message"):
                        continue
                    if ev.get("kind") == "tool_hint" or ev.get("turn_phase") == "activity":
                        continue
                    source_meta = ev.get("source") if isinstance(ev.get("source"), dict) else {}
                    if source_meta.get("kind") == "notice":
                        continue

                    ev_text = _strip_internal_cards(str(ev.get("text") or ""))
                    if ev_type == "user_message" and not first_user_snippet and ev_text:
                        first_user_snippet = " ".join(ev_text.split())[:24]

                    if str(ev.get("turn_id") or "").strip() != turn_id:
                        continue

                    ev_at = int(ev.get("created_at_ms") or 0)
                    if role == "user" and ev_type == "user_message":
                        if ev_text:
                            matched_parts = [ev_text]
                        if ev_at > 0:
                            store_at_ms = ev_at
                        store_speaker = str(ev.get("speaker") or "").strip() or "我"
                    elif role == "assistant" and ev_type == "message":
                        ev_speaker = (
                            str(source_meta.get("label") or ev.get("speaker") or "").strip()
                            or companion_name
                        )
                        if ev_text:
                            matched_parts.append(ev_text)
                            if preferred_speaker and ev_speaker == preferred_speaker:
                                speaker_specific_parts.append(ev_text)
                        if ev_at > 0:
                            store_at_ms = ev_at
                        if not store_speaker or ev_speaker != companion_name:
                            store_speaker = ev_speaker

            chosen_parts = speaker_specific_parts if speaker_specific_parts else matched_parts
            if chosen_parts:
                store_text = "\n\n".join(chosen_parts).strip()
            if not store_title and first_user_snippet:
                store_title = first_user_snippet

    eff_text = _strip_internal_cards(store_text or fallback_text)[:MAX_CONTENT_CHARS].strip()
    if not eff_text:
        raise ValueError("找不到要收藏的消息内容")

    raw_title = store_title or fallback_title or ("主要聊天" if main_chat_id and chat_id == main_chat_id else "对话")
    eff_title = _scrub_utf8(" ".join(str(raw_title).split()))[:MAX_TITLE_CHARS].strip() or "对话"

    default_spk = "我" if role == "user" else companion_name
    raw_spk = store_speaker or fallback_speaker or default_spk
    eff_speaker = _scrub_utf8(" ".join(str(raw_spk).split()))[:MAX_SPEAKER_CHARS].strip()

    eff_at_ms = store_at_ms if store_at_ms > 0 else max(0, int(fallback_at_ms or 0))
    return eff_text, eff_title, eff_speaker, eff_at_ms


def _parse_tags_json(raw_json: Any) -> list[str]:
    try:
        loaded = json.loads(str(raw_json or "[]"))
    except ValueError:
        return []
    if not isinstance(loaded, list):
        return []
    return [str(t) for t in loaded if isinstance(t, str) and t.strip()]


def _row_to_item(row: sqlite3.Row, *, store: Any = None) -> dict[str, Any]:
    cid = str(row["chat_id"])
    chat_exists = True
    if store is not None and hasattr(store, "exists"):
        with contextlib.suppress(Exception):
            chat_exists = bool(store.exists(cid))
    return {
        "id": str(row["id"]),
        "chat_id": cid,
        "key": f"websocket:{cid}",
        "chat_title": str(row["chat_title"]),
        "turn_id": str(row["turn_id"]),
        "role": str(row["role"]),
        "text": str(row["content"]),
        "speaker": str(row["speaker"]),
        "note": str(row["note"]),
        "tags": _parse_tags_json(row["tags_json"]),
        "message_at_ms": int(row["message_at_ms"]),
        "created_at_ms": int(row["created_at_ms"]),
        "updated_at_ms": int(row["updated_at_ms"]),
        "chat_exists": chat_exists,
    }


def _sync_fts_row(
    conn: sqlite3.Connection,
    *,
    rowid: int,
    chat_title: str,
    speaker: str,
    content: str,
    note: str,
    tags: list[str],
) -> None:
    tags_text = " ".join(tags)
    conn.execute("DELETE FROM bookmarks_fts WHERE rowid = ?", (rowid,))
    conn.execute(
        "INSERT INTO bookmarks_fts (rowid, chat_title, speaker, content, note, tags_text) VALUES (?, ?, ?, ?, ?, ?)",
        (rowid, chat_title, speaker, content, note, tags_text),
    )


def _collect_all_tags(conn: sqlite3.Connection) -> list[str]:
    counts: dict[str, int] = {}
    canonical: dict[str, str] = {}
    for row in conn.execute("SELECT tags_json FROM bookmarks WHERE tags_json != '[]'").fetchall():
        for t in _parse_tags_json(row["tags_json"]):
            low = t.casefold()
            canonical.setdefault(low, t)
            counts[low] = counts.get(low, 0) + 1
    ordered = sorted(counts.keys(), key=lambda low: (-counts[low], canonical[low]))
    return [canonical[low] for low in ordered]


def list_bookmarks(
    *,
    query: str | None = None,
    chat_id: str | None = None,
    tag: str | None = None,
    limit: int = DEFAULT_BOOKMARK_LIMIT,
    store: Any = None,
    home: Path | str | None = None,
) -> dict[str, Any]:
    """List or hybrid-search bookmarks in `<MUSE_HOME>/bookmarks.db`."""
    try:
        cap = max(1, min(MAX_BOOKMARK_LIMIT, int(limit if limit is not None else DEFAULT_BOOKMARK_LIMIT)))
    except (TypeError, ValueError):
        cap = DEFAULT_BOOKMARK_LIMIT

    db_path = bookmarks_db_path(home)
    if not db_path.is_file():
        return {"bookmarks": [], "tags": [], "count": 0}

    clean_q = " ".join(str(query or "").strip().split())[:512]
    chat_filter = _normalize_optional_chat_id(chat_id)
    tag_filter = " ".join(str(tag or "").strip().split()).strip(" #").casefold() or None

    with _open_db(home) as (conn, tokenizer):
        all_tags = _collect_all_tags(conn)

        if not clean_q:
            where_clauses: list[str] = []
            params: list[Any] = []
            if chat_filter is not None:
                where_clauses.append("chat_id = ?")
                params.append(chat_filter)
            where_sql = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""
            rows = conn.execute(
                f"SELECT * FROM bookmarks {where_sql} ORDER BY created_at_ms DESC, updated_at_ms DESC",
                params,
            ).fetchall()
            items: list[dict[str, Any]] = []
            for r in rows:
                if tag_filter is not None:
                    row_tags = {t.casefold() for t in _parse_tags_json(r["tags_json"])}
                    if tag_filter not in row_tags:
                        continue
                items.append(_row_to_item(r, store=store))
                if len(items) >= cap:
                    break
            return {"bookmarks": items, "tags": all_tags, "count": len(items)}

        primary_terms, sub_terms = _extract_query_terms(clean_q)
        if not primary_terms:
            return {"bookmarks": [], "tags": all_tags, "count": 0}

        all_terms = [*primary_terms, *sub_terms]
        fts_terms = [t for t in all_terms if _fts_usable(t, tokenizer)][:16]
        like_terms = [t for t in all_terms if not _fts_usable(t, tokenizer)][:16]

        candidates: dict[str, tuple[sqlite3.Row, float | None]] = {}
        fetch_cap = max(80, cap * 6)

        if fts_terms:
            match_expr = " OR ".join('"' + t.replace('"', '""') + '"' for t in fts_terms)
            where_parts = ["bookmarks_fts MATCH ?"]
            fts_params: list[Any] = [match_expr]
            if chat_filter is not None:
                where_parts.append("b.chat_id = ?")
                fts_params.append(chat_filter)
            fts_sql = (
                "SELECT b.*, bm25(bookmarks_fts, 1.5, 1.0, 2.0, 2.5, 2.0) AS rank_bm25 "
                "FROM bookmarks_fts "
                "JOIN bookmarks b ON b.rowid = bookmarks_fts.rowid "
                f"WHERE {' AND '.join(where_parts)} "
                "ORDER BY rank_bm25 ASC, b.created_at_ms DESC LIMIT ?"
            )
            with contextlib.suppress(sqlite3.OperationalError):
                for row in conn.execute(fts_sql, [*fts_params, fetch_cap]).fetchall():
                    candidates[str(row["id"])] = (row, float(row["rank_bm25"] or 0.0))

        need_like = list(like_terms)
        if not candidates:
            for t in primary_terms:
                if t not in need_like:
                    need_like.append(t)
        if need_like:
            or_clauses: list[str] = []
            like_params: list[Any] = []
            for lt in need_like[:20]:
                pat = f"%{_escape_like(lt)}%"
                or_clauses.append(
                    "(chat_title LIKE ? ESCAPE '\\' OR speaker LIKE ? ESCAPE '\\' "
                    "OR content LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\')"
                )
                like_params.extend([pat, pat, pat, pat, pat])
            where_like = [f"({' OR '.join(or_clauses)})"]
            if chat_filter is not None:
                where_like.append("chat_id = ?")
                like_params.append(chat_filter)
            like_sql = (
                f"SELECT * FROM bookmarks WHERE {' AND '.join(where_like)} "
                "ORDER BY created_at_ms DESC LIMIT ?"
            )
            for row in conn.execute(like_sql, [*like_params, fetch_cap]).fetchall():
                bid = str(row["id"])
                if bid not in candidates:
                    candidates[bid] = (row, None)

    if not candidates:
        return {"bookmarks": [], "tags": all_tags, "count": 0}

    folded_q = clean_q.casefold()
    exact_scored: list[tuple[float, int, dict[str, Any]]] = []
    fuzzy_scored: list[tuple[float, int, dict[str, Any]]] = []
    for row, bm25_raw in candidates.values():
        row_tags = _parse_tags_json(row["tags_json"])
        if tag_filter is not None and tag_filter not in {t.casefold() for t in row_tags}:
            continue

        title_l = str(row["chat_title"]).casefold()
        speaker_l = str(row["speaker"]).casefold()
        content_l = str(row["content"]).casefold()
        note_l = str(row["note"]).casefold()
        tags_l = " ".join(row_tags).casefold()

        score = 0.0
        if folded_q in note_l:
            score += 6.5
        if folded_q in tags_l:
            score += 6.0
        if folded_q in content_l:
            score += 5.0
        if folded_q in title_l:
            score += 4.0
        if folded_q in speaker_l:
            score += 2.5

        p_hits = 0
        for term in primary_terms:
            tl = term.casefold()
            hit = False
            if tl in note_l:
                score += 3.2
                hit = True
            if tl in tags_l:
                score += 3.0
                hit = True
            if tl in title_l:
                score += 2.2
                hit = True
            cnt = content_l.count(tl)
            if cnt > 0:
                score += 1.6 + 0.25 * min(5, cnt)
                hit = True
            if tl in speaker_l:
                score += 1.0
                hit = True
            if hit:
                p_hits += 1

        if p_hits > 0:
            score += 3.5 * (p_hits / len(primary_terms))
            if p_hits == len(primary_terms):
                score += 2.0

        for st in sub_terms:
            sl = st.casefold()
            if sl in note_l or sl in content_l or sl in title_l or sl in tags_l:
                score += 0.55

        if score <= 0.0:
            continue

        if bm25_raw is not None:
            bm25_pos = max(0.0, -bm25_raw)
            score += (bm25_pos / (1.0 + 0.15 * bm25_pos)) * 1.8

        item = _row_to_item(row, store=store)
        if p_hits == len(primary_terms):
            exact_scored.append((score, int(row["created_at_ms"]), item))
        else:
            fuzzy_scored.append((score, int(row["created_at_ms"]), item))

    chosen = exact_scored if exact_scored else fuzzy_scored
    chosen.sort(key=lambda entry: (-entry[0], -entry[1]))
    results = [entry[2] for entry in chosen[:cap]]
    return {"bookmarks": results, "tags": all_tags, "count": len(results)}


def add_bookmark(
    *,
    chat_id: str,
    turn_id: str,
    role: str = "assistant",
    text: str | None = None,
    chat_title: str | None = None,
    speaker: str | None = None,
    note: str | None = None,
    tags: Any = None,
    message_at_ms: int | None = None,
    store: Any = None,
    home: Path | str | None = None,
    connection: sqlite3.Connection | None = None,
) -> dict[str, Any]:
    """Upsert a bookmark for `(chat_id, turn_id, role)`, reusing an active transaction if supplied."""
    cid = _normalize_chat_id(chat_id)
    tid = _normalize_turn_id(turn_id)
    norm_role = _normalize_role(role, default="assistant")
    clean_note = _normalize_note(note) if note is not None else None
    clean_tags = _normalize_tags(tags) if tags is not None else None

    eff_text, eff_title, eff_speaker, eff_msg_ms = _resolve_message_from_store(
        store,
        cid,
        tid,
        norm_role,
        fallback_text=str(text or ""),
        fallback_title=str(chat_title or ""),
        fallback_speaker=str(speaker or ""),
        fallback_at_ms=int(message_at_ms or 0),
    )

    now_ms = int(time.time() * 1000)
    if eff_msg_ms <= 0:
        eff_msg_ms = now_ms

    with contextlib.ExitStack() as stack:
        if connection is None:
            connection, _ = stack.enter_context(_open_db(home))
        transaction = contextlib.nullcontext(connection) if connection.in_transaction else _tx_on(connection)
        with transaction as conn:
            existing = conn.execute(
                "SELECT rowid, * FROM bookmarks WHERE chat_id = ? AND turn_id = ? AND role = ?",
                (cid, tid, norm_role),
            ).fetchone()
            if existing is not None:
                bid = str(existing["id"])
                rowid = int(existing["rowid"])
                final_note = clean_note if clean_note is not None else str(existing["note"])
                final_tags = clean_tags if clean_tags is not None else _parse_tags_json(existing["tags_json"])
                tags_json = json.dumps(final_tags, ensure_ascii=False)
                conn.execute(
                    "UPDATE bookmarks SET chat_title = ?, speaker = ?, content = ?, note = ?, "
                    "tags_json = ?, message_at_ms = ?, updated_at_ms = ? WHERE id = ?",
                    (eff_title, eff_speaker, eff_text, final_note, tags_json, eff_msg_ms, now_ms, bid),
                )
                _sync_fts_row(
                    conn,
                    rowid=rowid,
                    chat_title=eff_title,
                    speaker=eff_speaker,
                    content=eff_text,
                    note=final_note,
                    tags=final_tags,
                )
                updated_row = conn.execute("SELECT * FROM bookmarks WHERE id = ?", (bid,)).fetchone()
                assert updated_row is not None
                return _row_to_item(updated_row, store=store)

            bid = f"bm_{uuid.uuid4().hex[:12]}"
            final_note = clean_note or ""
            final_tags = clean_tags or []
            tags_json = json.dumps(final_tags, ensure_ascii=False)
            cur = conn.execute(
                "INSERT INTO bookmarks "
                "(id, chat_id, turn_id, role, chat_title, speaker, content, note, tags_json, message_at_ms, created_at_ms, updated_at_ms) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    bid,
                    cid,
                    tid,
                    norm_role,
                    eff_title,
                    eff_speaker,
                    eff_text,
                    final_note,
                    tags_json,
                    eff_msg_ms,
                    now_ms,
                    now_ms,
                ),
            )
            rowid = int(cur.lastrowid or 0)
            _sync_fts_row(
                conn,
                rowid=rowid,
                chat_title=eff_title,
                speaker=eff_speaker,
                content=eff_text,
                note=final_note,
                tags=final_tags,
            )
            created_row = conn.execute("SELECT * FROM bookmarks WHERE id = ?", (bid,)).fetchone()
            assert created_row is not None
            return _row_to_item(created_row, store=store)


def toggle_bookmark(
    *,
    chat_id: str,
    turn_id: str,
    role: str = "assistant",
    text: str | None = None,
    chat_title: str | None = None,
    speaker: str | None = None,
    note: str | None = None,
    tags: Any = None,
    message_at_ms: int | None = None,
    store: Any = None,
    home: Path | str | None = None,
) -> tuple[bool, dict[str, Any] | None]:
    """Toggle `(chat_id, turn_id, role)` bookmark: deletes when present, otherwise adds it."""
    cid = _normalize_chat_id(chat_id)
    tid = _normalize_turn_id(turn_id)
    norm_role = _normalize_role(role, default="assistant")

    db_path = bookmarks_db_path(home)
    if db_path.is_file():
        with _open_db(home) as (conn, _):
            with _tx_on(conn):
                cur = conn.execute(
                    "DELETE FROM bookmarks WHERE chat_id = ? AND turn_id = ? AND role = ?",
                    (cid, tid, norm_role),
                )
                if cur.rowcount > 0:
                    return False, None

    created = add_bookmark(
        chat_id=cid,
        turn_id=tid,
        role=norm_role,
        text=text,
        chat_title=chat_title,
        speaker=speaker,
        note=note,
        tags=tags,
        message_at_ms=message_at_ms,
        store=store,
        home=home,
    )
    return True, created


def update_bookmark(
    *,
    bookmark_id: str | None = None,
    chat_id: str | None = None,
    turn_id: str | None = None,
    role: str | None = None,
    note: str | None = None,
    tags: Any = None,
    has_note: bool = False,
    has_tags: bool = False,
    store: Any = None,
    home: Path | str | None = None,
) -> dict[str, Any]:
    """Update `note` and/or `tags` on an existing bookmark and keep FTS5 synchronized."""
    if not has_note and not has_tags:
        raise ValueError("请提供要更新的收藏备注或标签")

    bid_clean = str(bookmark_id or "").strip()
    if not bid_clean and not (chat_id and turn_id):
        raise ValueError("缺少收藏 ID 或消息定位参数")

    clean_note = _normalize_note(note) if has_note else None
    clean_tags = _normalize_tags(tags) if has_tags else None

    if not bookmarks_db_path(home).is_file():
        raise ValueError("找不到这条收藏记录")

    now_ms = int(time.time() * 1000)
    with _open_db(home) as (conn, _):
        with _tx_on(conn):
            if bid_clean:
                existing = conn.execute("SELECT rowid, * FROM bookmarks WHERE id = ?", (bid_clean,)).fetchone()
            else:
                cid = _normalize_chat_id(chat_id)
                tid = _normalize_turn_id(turn_id)
                norm_role = _normalize_role(role, default="assistant")
                existing = conn.execute(
                    "SELECT rowid, * FROM bookmarks WHERE chat_id = ? AND turn_id = ? AND role = ?",
                    (cid, tid, norm_role),
                ).fetchone()
            if existing is None:
                raise ValueError("找不到这条收藏记录")

            target_id = str(existing["id"])
            rowid = int(existing["rowid"])
            eff_note = clean_note if clean_note is not None else str(existing["note"])
            eff_tags = clean_tags if clean_tags is not None else _parse_tags_json(existing["tags_json"])
            tags_json = json.dumps(eff_tags, ensure_ascii=False)

            conn.execute(
                "UPDATE bookmarks SET note = ?, tags_json = ?, updated_at_ms = ? WHERE id = ?",
                (eff_note, tags_json, now_ms, target_id),
            )
            _sync_fts_row(
                conn,
                rowid=rowid,
                chat_title=str(existing["chat_title"]),
                speaker=str(existing["speaker"]),
                content=str(existing["content"]),
                note=eff_note,
                tags=eff_tags,
            )
            updated = conn.execute("SELECT * FROM bookmarks WHERE id = ?", (target_id,)).fetchone()
            assert updated is not None
            return _row_to_item(updated, store=store)


def remove_bookmark(
    *,
    bookmark_id: str | None = None,
    chat_id: str | None = None,
    turn_id: str | None = None,
    role: str | None = None,
    home: Path | str | None = None,
) -> None:
    """Delete a bookmark by `id` or by `(chat_id, turn_id, role)`."""
    bid_clean = str(bookmark_id or "").strip()
    has_locator = bool(str(chat_id or "").strip() and str(turn_id or "").strip())
    if not bid_clean and not has_locator:
        raise ValueError("缺少收藏 ID 或消息定位参数")

    if not bookmarks_db_path(home).is_file():
        raise ValueError("找不到这条收藏记录")

    with _open_db(home) as (conn, _):
        with _tx_on(conn):
            if bid_clean:
                cur = conn.execute("DELETE FROM bookmarks WHERE id = ?", (bid_clean,))
            else:
                cid = _normalize_chat_id(chat_id)
                tid = _normalize_turn_id(turn_id)
                norm_role = _normalize_role(role, default="assistant")
                cur = conn.execute(
                    "DELETE FROM bookmarks WHERE chat_id = ? AND turn_id = ? AND role = ?",
                    (cid, tid, norm_role),
                )
            if cur.rowcount == 0:
                raise ValueError("找不到这条收藏记录")


def change_bookmark(
    payload: dict[str, Any],
    *,
    store: Any = None,
    home: Path | str | None = None,
) -> dict[str, Any]:
    """Dispatch `companion.bookmarks.change` actions (`toggle` | `add` | `update` | `remove`)."""
    action = str(payload.get("action") or "").strip()
    list_q = str(payload.get("q") or payload.get("query") or "").strip() or None
    list_chat_id = str(payload.get("filter_chat_id") or "").strip() or None
    list_tag = str(payload.get("filter_tag") or payload.get("tag") or "").strip() or None
    raw_limit = payload.get("limit")
    limit = (
        int(raw_limit)
        if isinstance(raw_limit, int) and not isinstance(raw_limit, bool)
        else DEFAULT_BOOKMARK_LIMIT
    )

    raw_text = payload.get("text") if "text" in payload else payload.get("content")
    if raw_text is not None and not isinstance(raw_text, str):
        raise ValueError("消息文本格式不正确")

    raw_msg_ms = payload.get("message_at_ms")
    msg_ms = int(raw_msg_ms) if isinstance(raw_msg_ms, (int, float)) and not isinstance(raw_msg_ms, bool) else None

    if action == "toggle":
        bookmarked, item = toggle_bookmark(
            chat_id=payload.get("chat_id"),
            turn_id=payload.get("turn_id"),
            role=payload.get("role") or "assistant",
            text=raw_text,
            chat_title=payload.get("chat_title"),
            speaker=payload.get("speaker"),
            note=payload.get("note") if "note" in payload else None,
            tags=payload.get("tags") if "tags" in payload else None,
            message_at_ms=msg_ms,
            store=store,
            home=home,
        )
        listing = list_bookmarks(
            query=list_q,
            chat_id=list_chat_id,
            tag=list_tag,
            limit=limit,
            store=store,
            home=home,
        )
        return {"bookmarked": bookmarked, "item": item, **listing}

    if action == "add":
        item = add_bookmark(
            chat_id=payload.get("chat_id"),
            turn_id=payload.get("turn_id"),
            role=payload.get("role") or "assistant",
            text=raw_text,
            chat_title=payload.get("chat_title"),
            speaker=payload.get("speaker"),
            note=payload.get("note") if "note" in payload else None,
            tags=payload.get("tags") if "tags" in payload else None,
            message_at_ms=msg_ms,
            store=store,
            home=home,
        )
        listing = list_bookmarks(
            query=list_q,
            chat_id=list_chat_id,
            tag=list_tag,
            limit=limit,
            store=store,
            home=home,
        )
        return {"bookmarked": True, "item": item, **listing}

    if action == "update":
        has_note = "note" in payload
        has_tags = "tags" in payload
        item = update_bookmark(
            bookmark_id=payload.get("id"),
            chat_id=payload.get("chat_id"),
            turn_id=payload.get("turn_id"),
            role=payload.get("role"),
            note=payload.get("note") if has_note else None,
            tags=payload.get("tags") if has_tags else None,
            has_note=has_note,
            has_tags=has_tags,
            store=store,
            home=home,
        )
        listing = list_bookmarks(
            query=list_q,
            chat_id=list_chat_id,
            tag=list_tag,
            limit=limit,
            store=store,
            home=home,
        )
        return {"bookmarked": True, "item": item, **listing}

    if action == "remove":
        remove_bookmark(
            bookmark_id=payload.get("id"),
            chat_id=payload.get("chat_id"),
            turn_id=payload.get("turn_id"),
            role=payload.get("role"),
            home=home,
        )
        listing = list_bookmarks(
            query=list_q,
            chat_id=list_chat_id,
            tag=list_tag,
            limit=limit,
            store=store,
            home=home,
        )
        return {"bookmarked": False, "item": None, **listing}

    raise ValueError("不支持的收藏夹操作")


__all__ = [
    "DEFAULT_BOOKMARK_LIMIT",
    "MAX_BOOKMARK_LIMIT",
    "add_bookmark",
    "bookmarks_db_path",
    "change_bookmark",
    "list_bookmarks",
    "remove_bookmark",
    "toggle_bookmark",
    "update_bookmark",
]
