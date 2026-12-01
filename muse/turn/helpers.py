"""Pure helpers extracted from `ChatTurnActor`: turn records, LLM stream aggregation, undo, cancelled
tool rows, usage accounting, steer persistence/cancellation and queued `turn_end` cleanup."""

from __future__ import annotations

import asyncio
import contextlib
import uuid
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any, Optional

from ..context import build_content_parts_sync, run_in_turn_thread
from ..notices import render_notice
from ..streaming import translate_retry_status

CLARIFY_PLACEHOLDER = "[Awaiting user response]"
CANCELLED_TOOL_RESULT = "[Cancelled by user]"
CLARIFY_TIMEOUT_S = 3600.0
SLASH_CONFIRM_TIMEOUT_S = 300.0
STEER_DROPPED_NOTICE = "刚才插的话没来得及处理（这一轮已经结束），需要的话请重新发一次。"
BUSY_COMMAND_NOTICE = "还在回复中，/{cmd} 要等这一轮结束后再发（或先发 /stop）。"


@dataclass(slots=True)
class InboundMessage:
    text: str
    turn_id: str
    media_urls: list[dict[str, Any]] = field(default_factory=list)
    files: list[tuple[str, str]] = field(default_factory=list)
    internal: bool = False
    is_retry: bool = False
    model_override: Optional[dict[str, Any]] = None
    persist_override: bool = False


@dataclass(slots=True)
class PendingClarify:
    clarify_id: str
    chat_id: str
    turn_id_a: str
    tool_call_id: str
    tool_message_id: int
    question: str
    choices: list[str]
    multi_select: bool
    future: asyncio.Future[tuple[str, str, list[tuple[str, str]]]]
    created_at: float
    timeout_s: float = CLARIFY_TIMEOUT_S


@dataclass(slots=True)
class PendingSlashConfirm:
    confirm_id: str
    chat_id: str
    command: str
    confirm_turn_id: str
    target_turn_id: Optional[str]
    created_at: float
    timeout_s: float = SLASH_CONFIRM_TIMEOUT_S


async def consume_llm_stream(
    actor: Any, messages: list[dict[str, Any]], turn_id: str, streamer: Any, scope: Any,
) -> tuple[str, list[dict[str, Any]], dict[str, Any], Any]:
    """Aggregate one provider stream into `(text, tool_calls, msg_extra, usage)` while live-streaming."""
    raw_parts, reasoning_parts, tool_calls, thinking_blocks, encrypted_items = [], [], [], [], []
    msg_extra_content, usage, actor._last_model_meta = None, None, None
    async for ev in actor.stream_llm(messages=messages, model_override=actor._model_override, cancel_scope=scope):
        scope.check()
        etype = type(ev).__name__
        if etype == "RetryStatusEvent":
            await actor.sink.emit(
                actor.chat_id, translate_retry_status(ev, chat_id=actor.chat_id, turn_id=turn_id), persist=False,
            )
        elif etype == "TextDelta" and (chunk := str(getattr(ev, "text", "") or "")):
            raw_parts.append(chunk)
            await streamer.push_delta(chunk)
        elif etype == "ReasoningDelta" and (chunk := str(getattr(ev, "text", "") or "")):
            reasoning_parts.append(chunk)
            await streamer.push_reasoning(chunk)
        elif etype == "ToolCallComplete":
            fn: dict[str, Any] = {
                "name": str(getattr(ev, "name", "")), "arguments": str(getattr(ev, "arguments", "") or ""),
            }
            if getattr(ev, "thought_signature", None):
                fn["thought_signature"] = ev.thought_signature
            tc: dict[str, Any] = {
                "id": str(getattr(ev, "id", "") or uuid.uuid4().hex[:12]), "type": "function", "function": fn,
            }
            if getattr(ev, "extra_content", None):
                tc["extra_content"] = ev.extra_content
            tool_calls.append(tc)
        elif etype == "ThinkingBlockComplete" and callable(getattr(ev, "to_block_dict", None)):
            thinking_blocks.append(ev.to_block_dict())
        elif etype == "EncryptedReasoningItem" and callable(getattr(ev, "to_storage_dict", None)):
            encrypted_items.append(ev.to_storage_dict())
        elif etype == "MessageCarrierEvent" and getattr(ev, "extra_content", None):
            msg_extra_content = ev.extra_content
        elif etype == "UsageInfo":
            usage = ev
        elif etype == "StreamDone" and getattr(ev, "usage", None) is not None:
            usage = ev.usage

    raw_extra = (
        ("reasoning_content", "".join(reasoning_parts) or None),
        ("extra_content", msg_extra_content),
        ("reasoning_details", thinking_blocks or None),
        ("codex_reasoning_items", encrypted_items or None),
        ("model_meta", actor._resolve_turn_model_meta()),
    )
    return "".join(raw_parts), tool_calls, {k: v for k, v in raw_extra if v is not None}, usage


def undo_db_exchange(db: Any, session_id: str, target_turn_id: Optional[str]) -> None:
    """Deactivate the `target_turn_id` exchange in `muse.db` (clarify-aware), else the last exchange."""
    rows = db.get_messages(session_id, active_only=True)
    if target_turn_id and (matching := [r for r in rows if r.get("turn_id") == target_turn_id]):
        first, first_id = matching[0], int(matching[0]["id"])
        if first.get("role") == "tool" and first.get("tool_name") == "clarify":
            if tail_ids := [int(r["id"]) for r in rows if int(r["id"]) > first_id]:
                db.deactivate_messages(tail_ids)
            prev_tid = next((str(r.get("turn_id") or "") for r in reversed(rows) if int(r["id"]) < first_id and r.get("role") == "assistant"), "") or None
            prev_extra = first.get("extra") if isinstance(first.get("extra"), dict) else {}
            db.update_message(first_id, content=CANCELLED_TOOL_RESULT, turn_id=prev_tid, extra={**prev_extra, "awaiting_user": False, "undone": True})
            return
        if drop_ids := [int(r["id"]) for r in rows if int(r["id"]) >= first_id]:
            db.deactivate_messages(drop_ids)
            return
    try:
        db.undo_last_exchange(session_id, turn_id=target_turn_id)
    except TypeError:
        db.undo_last_exchange(session_id)


def write_cancelled_tool_results(actor: Any, session_id: str, turn_id: str) -> None:
    """Close every in-flight tool call with a `[Cancelled by user]` row so history stays well-formed."""
    for tc in actor._active_tool_calls:
        tc_id = str(tc.get("id") or "")
        if not tc_id or tc_id in actor._completed_tool_ids:
            continue
        fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
        with contextlib.suppress(Exception):
            actor.db.append_message(
                session_id, actor.chat_id, "tool", CANCELLED_TOOL_RESULT, turn_id=turn_id,
                tool_call_id=tc_id, tool_name=str(fn.get("name") or tc.get("name") or ""),
                extra={"cancelled": True},
            )
        actor._completed_tool_ids.add(tc_id)


def record_usage(actor: Any, session_id: str, usage: Any) -> None:
    if usage is None or not callable(getattr(actor.db, "record_usage", None)):
        return
    in_tok, out_tok = int(getattr(usage, "input_tokens", 0) or 0), int(getattr(usage, "output_tokens", 0) or 0)
    if not (in_tok or out_tok):
        return
    ov = actor._model_override or {}
    with contextlib.suppress(Exception):
        actor.db.record_usage(
            session_id, str(actor.model_name or ov.get("model") or "unknown"),
            provider=str(actor.provider_name or ov.get("provider") or ""),
            base_url=str(actor.base_url or ov.get("base_url") or ""),
            source=actor._session_source, chat_id=actor.chat_id,
            input_tokens=in_tok, output_tokens=out_tok,
            cache_read_tokens=int(getattr(usage, "cache_read_tokens", 0) or 0),
            cache_write_tokens=int(getattr(usage, "cache_write_tokens", 0) or 0),
            reasoning_tokens=int(getattr(usage, "reasoning_tokens", 0) or 0),
        )


async def persist_steered(actor: Any, session_id: str, turn_id: str, steered: Iterable[InboundMessage]) -> None:
    """Write tool-phase steer messages as `user` rows bound to the ACTIVE turn (never their own id)."""
    for sm in steered:
        s_extra: dict[str, Any] = {"steered_turn_id": sm.turn_id}
        if sm.files:
            s_parts = await run_in_turn_thread(build_content_parts_sync, sm.text, sm.files)
            s_extra["files"] = [list(f) for f in sm.files]
            if s_parts:
                s_extra["content_parts"] = s_parts
        actor.db.append_message(session_id, actor.chat_id, "user", sm.text, turn_id=turn_id, extra=s_extra)


async def ack_steer(sink: Any, chat_id: str) -> None:
    await sink.post_notice(chat_id, render_notice("gateway.busy.steered_head") + render_notice("gateway.busy.steered_tail"))


async def cancel_steer_queue(actor: Any, *, notify: bool = True) -> int:
    """Drain unconsumed steers and emit a transient `turn_end(cancelled)` per `steered_from` id."""
    leftover, actor._steer_queue = list(actor._steer_queue), []
    for sm in leftover:
        with contextlib.suppress(Exception):
            await actor.sink.emit(actor.chat_id, {
                "event": "turn_end", "turn_phase": "complete", "turn_id": sm.turn_id,
                "outcome": "cancelled", "steered": True,
            }, persist=False)
    if leftover and notify:
        with contextlib.suppress(Exception):
            await actor.sink.post_notice(actor.chat_id, STEER_DROPPED_NOTICE)
    return len(leftover)


async def emit_cancelled_turns(
    actor: Any, items: Iterable[InboundMessage], *, skip: Optional[str] = None, include_internal: bool = True,
) -> None:
    """Persist `turn_end(cancelled)` for every queued inbox turn dropped by `/stop`."""
    for item in items:
        if item.turn_id and item.turn_id != skip and (include_internal or not item.internal):
            await actor._emit_turn_end(item.turn_id, outcome="cancelled", persist=True)


def fallback_goal_control(db: Any, chat_id: str, command: str) -> None:
    """Goal control without a `GoalLoopController`: mutate the `goals` row directly."""
    low = command.strip().lower()
    if low in ("/goal stop", "/goal clear"):
        db.clear_goal(chat_id)
    elif low in ("/goal pause", "/goal resume") and (goal := db.get_goal(chat_id)):
        st = "paused" if low == "/goal pause" else "active"
        db.upsert_goal(
            chat_id, status=st, objective=str(goal.get("objective") or ""),
            session_key=goal.get("session_key"), gate=goal.get("gate"),
            iteration=int(goal.get("iteration") or 0),
            max_iterations=int(goal.get("max_iterations") or 25),
            state={**dict(goal.get("state") or {}), "status": st},
        )


def goal_is_active(actor: Any) -> bool:
    with contextlib.suppress(Exception):
        if actor.goal_controller is not None:
            st = actor.goal_controller.load_state(actor.chat_id)
            return bool(st is not None and st.status == "active")
        if actor.db is not None and callable(getattr(actor.db, "get_goal", None)):
            g = actor.db.get_goal(actor.chat_id)
            return bool(isinstance(g, dict) and g.get("status") == "active")
    return False
