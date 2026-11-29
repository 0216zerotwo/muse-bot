"""Things the companion does on its own: the daily brief and check-ins (ported from nanobot).

Both are ordinary Hermes scheduled jobs delivered into the companion chat, so
they also show in the 任务 page with every other scheduled task. The brief runs
once a day at the user's chosen time; check-ins run a few times during the day
(never at night) and stay silent unless something is worth saying — Hermes
drops a job's reply when it is ``[SILENT]``.
"""

from __future__ import annotations

import json
import re
import threading
from pathlib import Path
from typing import Any, Optional

from .companion_state import read_companion_state
from .fs_atomic import atomic_write_json
from .paths import get_webui_dir

BRIEF_JOB_NAME = "每日早报"
BRIEF_PROMPT = (
    "给用户发今天的早报，用几条短消息：今天的日程（连了日历就去查）、"
    "值得处理的新邮件（连了邮箱就去看，只挑重要的）、今天该记得或跟进的事"
    "（从记忆和最近的聊天里找：生日、截止时间、约好的事）。"
    "某一项没有内容就跳过，不要编造。最后可以问一句今天想先做什么。"
)
CHECKIN_JOB_NAME = "主动关心"
DEFAULT_QUIET_START = 22
DEFAULT_QUIET_END = 9
DEFAULT_CHECKIN_INTERVAL_H = 3
ALLOWED_CHECKIN_INTERVALS = (2, 3, 4, 6)
# Every three hours from 9:00 to 21:00 in the user's timezone: quiet at night.
CHECKIN_SCHEDULE = "0 9,12,15,18,21 * * *"
_LOCK = threading.Lock()
SILENT = "[SILENT]"
CHECKIN_PROMPT = (
    "[这条消息不会直接给用户看。你在做定时的「主动关心」检查。]\n\n"
    "先回想你对用户的记忆，需要的话用会话搜索看看最近和用户聊了什么。"
    "然后想一想现在有没有值得主动找用户说的事，例如：\n"
    "- 接下来 24 小时内的生日、纪念日、截止时间、约好的事或出行\n"
    "- 用户提过想做、但还没有下文的事，现在适合跟进一下\n"
    "- 你答应过用户、还没完成的事\n\n"
    "如果有，直接写出要发给用户的那条消息：用你平时的口吻，简短，只说最重要的一件事，"
    "可以顺手问要不要你帮忙。\n"
    f"如果没有特别值得说的，只回复 {SILENT}。\n"
    "不要发送邮件、修改日程或做任何对外操作；需要时可以只读地查看日历或邮件。"
)
_TIME = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


def _deliver(chat_id: str) -> str:
    return f"companion:{chat_id}"


def _ours(name: str, chat_id: str) -> list[dict[str, Any]]:
    from muse.cron.jobs import list_jobs

    return [job for job in list_jobs(include_disabled=True)
            if job.get("name") == name and job.get("deliver") == _deliver(chat_id)]


def _brief_time(job: Optional[dict[str, Any]]) -> Optional[str]:
    if job is None or job.get("enabled") is False:
        return None
    schedule = job.get("schedule")
    expr = schedule.get("expr") if isinstance(schedule, dict) else None
    parts = str(expr or "").split()
    if len(parts) != 5 or not (parts[0].isdigit() and parts[1].isdigit()):
        return None
    return f"{int(parts[1]):02d}:{int(parts[0]):02d}"


def _prefs_path() -> Path:
    return get_webui_dir() / "routines.json"


def _is_valid_hour(value: Any) -> bool:
    return not isinstance(value, bool) and isinstance(value, int) and 0 <= value <= 23


def _is_valid_interval(value: Any) -> bool:
    return not isinstance(value, bool) and isinstance(value, int) and value in ALLOWED_CHECKIN_INTERVALS


def _read_prefs() -> dict[str, int]:
    try:
        raw = json.loads(_prefs_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    if not isinstance(raw, dict):
        raw = {}
    qs = raw.get("quiet_start", DEFAULT_QUIET_START)
    qe = raw.get("quiet_end", DEFAULT_QUIET_END)
    iv = raw.get("checkin_interval_h", DEFAULT_CHECKIN_INTERVAL_H)
    return {
        "quiet_start": qs if _is_valid_hour(qs) else DEFAULT_QUIET_START,
        "quiet_end": qe if _is_valid_hour(qe) else DEFAULT_QUIET_END,
        "checkin_interval_h": iv if _is_valid_interval(iv) else DEFAULT_CHECKIN_INTERVAL_H,
    }


def _write_prefs(prefs: dict[str, int]) -> None:
    atomic_write_json(_prefs_path(), prefs)


def checkin_hours(quiet_start: int, quiet_end: int, interval_h: int) -> list[int]:
    """Compute sorted active hours (`0..23`) outside `[quiet_start, quiet_end)`, with daytime fallback."""
    if not _is_valid_hour(quiet_start) or not _is_valid_hour(quiet_end):
        raise ValueError("免打扰时段必须在 0 到 23 点之间")
    if not _is_valid_interval(interval_h):
        raise ValueError("主动关心间隔只能是 2、3、4 或 6 小时")
    if quiet_start == quiet_end:
        return [12]
    active_span = (quiet_start - quiet_end) % 24
    hours = sorted({(quiet_end + offset) % 24 for offset in range(0, active_span, interval_h)})
    return hours or [12]


def checkin_schedule(quiet_start: int, quiet_end: int, interval_h: int) -> str:
    """Build a valid 5-field cron expression for active check-in hours."""
    hours = checkin_hours(quiet_start, quiet_end, interval_h)
    return f"0 {','.join(str(h) for h in hours)} * * *"


def read_routines() -> dict[str, Any]:
    """``{"brief_time": "08:00" | None, "checkins": bool, "quiet_start": int, "quiet_end": int, "checkin_interval_h": int}``."""
    with _LOCK:
        prefs = _read_prefs()
    chat_id = read_companion_state().get("chat_id")
    if not chat_id:
        return {"brief_time": None, "checkins": False, **prefs}
    briefs = _ours(BRIEF_JOB_NAME, chat_id)
    checkins = _ours(CHECKIN_JOB_NAME, chat_id)
    return {
        "brief_time": _brief_time(briefs[0] if briefs else None),
        "checkins": any(j.get("enabled", True) is not False for j in checkins),
        **prefs,
    }


def update_routines(changes: dict[str, Any]) -> dict[str, Any]:
    """Apply ``brief_time``, ``checkins``, ``quiet_start``, ``quiet_end``, and/or ``checkin_interval_h``."""
    allowed = {"brief_time", "checkins", "quiet_start", "quiet_end", "checkin_interval_h"}
    unknown = set(changes) - allowed
    if unknown:
        raise ValueError(f"不支持的日常字段：{', '.join(sorted(unknown))}")
    chat_id = read_companion_state().get("chat_id")
    if not chat_id:
        raise ValueError("主对话还没有准备好")
    if "brief_time" in changes:
        at = changes["brief_time"]
        if at is not None and (not isinstance(at, str) or not _TIME.match(at)):
            raise ValueError("早报时间格式不正确（应为 HH:MM）")
    if "checkins" in changes and not isinstance(changes["checkins"], bool):
        raise ValueError("主动关心开关格式不正确")
    if "quiet_start" in changes and not _is_valid_hour(changes["quiet_start"]):
        raise ValueError("免打扰开始时间必须在 0 到 23 点之间")
    if "quiet_end" in changes and not _is_valid_hour(changes["quiet_end"]):
        raise ValueError("免打扰结束时间必须在 0 到 23 点之间")
    if "checkin_interval_h" in changes and not _is_valid_interval(changes["checkin_interval_h"]):
        raise ValueError("主动关心间隔只能是 2、3、4 或 6 小时")

    with _LOCK:
        prefs = _read_prefs()
        prefs_changed = False
        for key in ("quiet_start", "quiet_end", "checkin_interval_h"):
            if key in changes and changes[key] != prefs[key]:
                prefs[key] = int(changes[key])
                prefs_changed = True
        if prefs_changed:
            _write_prefs(prefs)

    if "brief_time" in changes:
        at = changes["brief_time"]
        _replace(BRIEF_JOB_NAME, chat_id, None if at is None else _daily(at), BRIEF_PROMPT)

    existing_checkins = _ours(CHECKIN_JOB_NAME, chat_id)
    was_on = any(j.get("enabled", True) is not False for j in existing_checkins)
    want_on = changes["checkins"] if "checkins" in changes else was_on
    schedule = checkin_schedule(prefs["quiet_start"], prefs["quiet_end"], prefs["checkin_interval_h"])
    raw_sched = existing_checkins[0].get("schedule") if len(existing_checkins) == 1 else None
    current_expr = (
        raw_sched.get("expr")
        if isinstance(raw_sched, dict)
        else (raw_sched if isinstance(raw_sched, str) else None)
    )
    if want_on and (not was_on or current_expr != schedule):
        _replace(CHECKIN_JOB_NAME, chat_id, schedule, CHECKIN_PROMPT)
    elif not want_on and existing_checkins:
        _replace(CHECKIN_JOB_NAME, chat_id, None, CHECKIN_PROMPT)
    return read_routines()


def _daily(at: str) -> str:
    hour, minute = (int(part) for part in at.split(":"))
    return f"{minute} {hour} * * *"


def _replace(name: str, chat_id: str, schedule: Optional[str], prompt: str) -> None:
    from muse.cron.jobs import create_job, remove_job, update_job

    existing = _ours(name, chat_id)
    if schedule is None:
        for job in existing:
            remove_job(job["id"])
        return
    if len(existing) == 1:
        update_job(existing[0]["id"], {"schedule": schedule, "prompt": prompt, "enabled": True})
        return
    for job in existing:
        remove_job(job["id"])
    # attach_to_session: the reply also lands in the chat's history, so the companion
    # remembers what it said when the user answers.
    create_job(prompt=prompt, schedule=schedule, name=name, deliver=_deliver(chat_id), attach_to_session=True,
               failure_deliver="local")


def source_for_job(job_id: Optional[str]) -> Optional[dict[str, str]]:
    """How the app labels a message a scheduled job sent (动态 and push use it)."""
    if not job_id:
        return None
    try:
        from muse.cron.jobs import get_job

        job = get_job(str(job_id)) or {}
    except Exception:
        job = {}
    name = str(job.get("name") or "定时任务")
    return {"kind": "checkin" if name == CHECKIN_JOB_NAME else "cron", "label": name}
