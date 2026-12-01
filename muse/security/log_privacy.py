"""Layer 1 & 2 log privacy: `LogPrivacyFilter` and HTTP client URL query secret scrubber."""

from __future__ import annotations

import logging
import re
from typing import Any


_ALREADY_REDACTED = re.compile(r"^<\d+ 字>$|^\[REDACTED\]$")
_URL_QUERY_SECRET = re.compile(
    r"([?&](?:api[-_]?key|key|token|access[-_]?token|refresh[-_]?token|id[-_]?token"
    r"|secret|client[-_]?secret|password|passwd|pwd|auth|bearer|sig|signature)=)([^&#\s'\"<>]+)",
    re.IGNORECASE,
)
_SENSITIVE_FIELD_NAMES = (
    "msg|message|text|content|prompt|user_message|command|cmd|arguments|tool_args"
    "|payload|input|output|reply_to_text|secret|password|api_key|token"
)
_INLINE_PAYLOAD_KV = re.compile(
    rf"\b({_SENSITIVE_FIELD_NAMES})\s*=\s*('(?:\\.|[^'])*'|\"(?:\\.|[^\"])*\")",
    re.IGNORECASE,
)
_INLINE_COLON_LINE = re.compile(
    r"(?im)(.*?\b(?:prompt|user_message|command|cmd)\s*:\s*)(?!<\d+ 字>|\[REDACTED\])([^\r\n]+?)(?=\s+-\s+[A-Za-z_]+\s*:|$)"
)
_FMT_SPEC = re.compile(
    r"%(?:\(([^)]+)\))?[#0\- +]?(?:\d+|\*)?(?:\.(?:\d+|\*))?[hlL]?([diouxXeEfFgGcrsab%])"
)
_SENSITIVE_PREFIX_BEFORE_SPEC = re.compile(
    rf"\b(?:{_SENSITIVE_FIELD_NAMES})\s*(?:=|:)\s*['\"]?$",
    re.IGNORECASE,
)
_SENSITIVE_DICT_KEYS = frozenset(_SENSITIVE_FIELD_NAMES.split("|"))
_STRING_CONVS = frozenset({"s", "r", "a"})
_LEGACY_LOG_RULES: dict[str, tuple[tuple[str, tuple[int, ...]], ...]] = {
    "gateway.run": (("inbound message:", (3, 5)),),
    "agent.tool_executor": (("Tool %s returned error", (2,)),),
    "tools.terminal_tool": (("Execution error, retrying", (3,)), ("Execution failed after", (1,))),
}
_TARGET_LOGGERS = (
    "muse", "companion", "uvicorn.error", "httpx", "httpcore",
    "gateway.run", "agent.tool_executor", "tools.terminal_tool",
)


def _matches_target_logger(name: str) -> bool:
    return any(name == prefix or name.startswith(f"{prefix}.") for prefix in _TARGET_LOGGERS)


def _size_tag(value: Any) -> str:
    if value is None:
        return ""
    text = str(value)
    return "" if not text else (text if _ALREADY_REDACTED.match(text) else f"<{len(text)} 字>")


_TOKEN_PATTERNS = re.compile(
    r"\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}"
    r"|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xai-[A-Za-z0-9_-]{20,})\b"
)


def scrub_text_secrets(text: str) -> str:
    """`scrub_url_secrets` + well-known API key / token shapes -> `[REDACTED]` (persisted model text)."""
    return _TOKEN_PATTERNS.sub("[REDACTED]", scrub_url_secrets(text)) if text else text


def scrub_url_secrets(text: str) -> str:
    """Replace sensitive query string parameters (`?api_key=...`, `&token=...`) with `[REDACTED]`."""
    if not text or ("?" not in text and "&" not in text):
        return text
    return _URL_QUERY_SECRET.sub(r"\1[REDACTED]", text)


def _redact_inline_text(text: str) -> str:
    out = scrub_url_secrets(text)
    if "=" in out:
        def _repl_kv(match: re.Match[str]) -> str:
            key, quoted = match.group(1), match.group(2)
            inner = quoted[1:-1]
            if not inner or _ALREADY_REDACTED.match(inner):
                return match.group(0)
            return f"{key}={quoted[0]}<{len(inner)} 字>{quoted[0]}"

        out = _INLINE_PAYLOAD_KV.sub(_repl_kv, out)
    if ":" in out:
        def _repl_colon(match: re.Match[str]) -> str:
            head, tail = match.group(1), match.group(2).strip()
            if not tail or _ALREADY_REDACTED.match(tail):
                return match.group(0)
            return f"{head}<{len(tail)} 字>"

        out = _INLINE_COLON_LINE.sub(_repl_colon, out)
    return out


def _scan_format_specs(msg: str) -> tuple[dict[int, str], set[int], dict[str, set[str]]]:
    pos_convs: dict[int, str] = {}
    sensitive_pos: set[int] = set()
    named_convs: dict[str, set[str]] = {}
    idx, prev_end = 0, 0
    for match in _FMT_SPEC.finditer(msg):
        key_name, conv = match.group(1), match.group(2)
        if conv == "%":
            prev_end = match.end()
            continue
        if key_name is not None:
            named_convs.setdefault(key_name, set()).add(conv)
        else:
            pos_convs[idx] = conv
            if conv in _STRING_CONVS and _SENSITIVE_PREFIX_BEFORE_SPEC.search(msg[prev_end : match.start()]):
                sensitive_pos.add(idx)
            idx += 1
        prev_end = match.end()
    return pos_convs, sensitive_pos, named_convs


class LogPrivacyFilter(logging.Filter):
    """Redacts user text/commands/tool payloads to `<N 字>` and scrubs URL query secrets safely."""

    def filter(self, record: logging.LogRecord) -> bool:
        name = record.name or ""
        if not _matches_target_logger(name):
            return True
        if isinstance(record.msg, str) and record.args:
            msg = record.msg
            pos_convs, sensitive_pos, named_convs = _scan_format_specs(msg)
            if isinstance(record.args, tuple):
                args = list(record.args)
                for start, pos_list in _LEGACY_LOG_RULES.get(name, ()):
                    if msg.startswith(start):
                        for pos in pos_list:
                            if pos < len(args) and pos_convs.get(pos, "s") in _STRING_CONVS:
                                args[pos] = _size_tag(args[pos])
                for pos in sensitive_pos:
                    if pos < len(args):
                        args[pos] = _size_tag(args[pos])
                record.args = tuple(args)
            elif isinstance(record.args, dict):
                if named_convs:
                    new_map = dict(record.args)
                    for k, v in record.args.items():
                        convs = named_convs.get(k, set())
                        if k.lower() in _SENSITIVE_DICT_KEYS and convs and convs <= _STRING_CONVS:
                            new_map[k] = _size_tag(v)
                    record.args = new_map
                elif 0 in sensitive_pos:
                    record.args = (_size_tag(record.args),)
        try:
            rendered = record.getMessage()
        except Exception:
            rendered = str(record.msg)
        record.msg = _redact_inline_text(rendered)
        record.args = ()
        return True


def _ensure_filter(target: Any, flt: LogPrivacyFilter) -> None:
    if not any(isinstance(f, LogPrivacyFilter) for f in getattr(target, "filters", ())):
        target.addFilter(flt)


def install_privacy_hardening() -> LogPrivacyFilter:
    """Attach `LogPrivacyFilter` to `muse.*`, `companion.*`, `uvicorn.error`, and lock `httpx`/`httpcore`."""
    flt = LogPrivacyFilter()
    for http_logger in ("httpx", "httpcore"):
        lg = logging.getLogger(http_logger)
        lg.setLevel(logging.WARNING)
        _ensure_filter(lg, flt)
    for base in ("muse", "companion", "uvicorn.error", "gateway.run", "agent.tool_executor", "tools.terminal_tool"):
        _ensure_filter(logging.getLogger(base), flt)
    for existing_name, existing_obj in list(logging.root.manager.loggerDict.items()):
        if isinstance(existing_obj, logging.Logger) and existing_name.startswith(("muse.", "companion.", "httpx.", "httpcore.")):
            _ensure_filter(existing_obj, flt)
    for handler in logging.root.handlers:
        _ensure_filter(handler, flt)
    return flt
