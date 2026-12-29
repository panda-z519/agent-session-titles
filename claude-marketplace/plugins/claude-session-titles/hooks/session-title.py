#!/usr/bin/env python3
"""通过 Claude Code 官方会话钩子安全同步三段式标题。"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any

# 同目录拆分子模块，关闭字节码写入避免在插件目录产生 __pycache__ 残留。
sys.dont_write_bytecode = True

from storage import (  # noqa: E402
    STATE_VERSION,
    acquire_session_lock,
    cleanup_stale_sessions,
    ensure_title_directory,
    load_state,
    read_applied_title,
    read_config,
    read_requested_title,
    title_directory,
    write_state,
    write_text_atomically,
)
from title_rules import (  # noqa: E402
    DEFAULT_STATUS_MODE,
    GENERIC_INITIAL_REQUEST,
    INITIAL_PROGRESS,
    INITIAL_STATUSES,
    SUMMARY_LOCK_MAX_TURNS,
    VALID_STATUSES,
    extract_initial_request,
    format_title,
    invalid_file_context,
    io_error_context,
    is_known_auto_status,
    is_valid_status,
    lock_error_context,
    normalize_status,
    parse_title,
    protected_context,
    should_auto_lock_middle,
    writing_guidance,
)

VALID_EVENTS = {"SessionStart", "UserPromptSubmit"}
SESSION_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
# 只有因名称无法解析而触发的保护，才允许在用户改回三段后恢复。
RESTORABLE_PROTECTION_REASONS = {"current_title_unparseable", "legacy_current_unparseable"}


def emit(event: str, *, context: str = "", title: str = "") -> None:
    output: dict[str, str] = {"hookEventName": event}
    if title:
        output["sessionTitle"] = title
    if context:
        output["additionalContext"] = context
    print(json.dumps({"hookSpecificOutput": output}, ensure_ascii=False))


def new_state(
    session_id: str,
    language: str,
    *,
    middle_provisional: bool = False,
    user_turn_count: int = 0,
) -> dict[str, Any]:
    return {
        "version": STATE_VERSION,
        "session_id": session_id,
        "language": language,
        "confirmed_parts": None,
        "effective_parts": None,
        "locked_parts": [False, not middle_provisional, False],
        "pending_request": None,
        "middle_provisional": middle_provisional,
        "user_turn_count": user_turn_count,
        "applied_sync_pending": False,
        "whole_name_protected": False,
        "protection_reason": None,
    }


def protect_whole_name(state: dict[str, Any], reason: str) -> None:
    state["confirmed_parts"] = None
    state["effective_parts"] = None
    state["pending_request"] = None
    state["locked_parts"] = [True, True, True]
    state["middle_provisional"] = False
    state["applied_sync_pending"] = False
    state["whole_name_protected"] = True
    state["protection_reason"] = reason


def resume_restored_title(state: dict[str, Any], current: str, language: str) -> bool:
    """因名称无法解析而整名保护的会话，用户改回合法三段后恢复自动更新。"""
    if state["protection_reason"] not in RESTORABLE_PROTECTION_REASONS or not current:
        return False
    parts = parse_title(current, language)
    if parts is None:
        return False
    state["whole_name_protected"] = False
    state["protection_reason"] = None
    state["locked_parts"] = [parts[0] not in VALID_STATUSES[language], True, False]
    state["confirmed_parts"] = parts.copy()
    state["effective_parts"] = parts.copy()
    state["pending_request"] = None
    state["middle_provisional"] = False
    state["applied_sync_pending"] = True
    return True


def bootstrap_state_from_current(
    session_id: str,
    current: str,
    language: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> dict[str, Any]:
    """无状态基线但已有会话名时的统一初始化：合法三段式收编管理，非三段自由名称整名保护。"""
    parts = parse_title(current, language)
    if parts is None:
        state = new_state(session_id, language)
        protect_whole_name(state, "custom_title_without_baseline")
        return state

    is_provisional = (
        parts[2] == INITIAL_PROGRESS[language]
        or parts[1] == GENERIC_INITIAL_REQUEST[language]
    )
    state = new_state(session_id, language, middle_provisional=is_provisional)
    state["confirmed_parts"] = parts.copy()
    state["effective_parts"] = parts.copy()
    if is_provisional:
        state["locked_parts"] = [False, False, False]
    else:
        status_locked = not is_known_auto_status(
            parts[0],
            language,
            status_mode=status_mode,
            custom_statuses=custom_statuses,
        )
        state["locked_parts"] = [status_locked, True, False]
    state["applied_sync_pending"] = True
    return state


def current_custom_title(payload: dict[str, Any]) -> str:
    value = payload.get("session_title")
    return value.strip() if isinstance(value, str) else ""


def migrate_legacy_applied(
    session_id: str,
    language: str,
    applied_file: Path,
    current: str,
) -> tuple[str, dict[str, Any] | None]:
    result, applied = read_applied_title(applied_file)
    if result != "ok":
        return result, None
    applied_parts = parse_title(applied, language)
    if applied_parts is None:
        state = new_state(session_id, language)
        protect_whole_name(state, "legacy_baseline_unparseable")
        return "ok", state

    state = new_state(session_id, language)
    state["effective_parts"] = applied_parts
    if not current:
        state["pending_request"] = {"parts": applied_parts, "source": "legacy"}
        return "ok", state

    current_parts = parse_title(current, language)
    if current_parts is None:
        protect_whole_name(state, "legacy_current_unparseable")
        return "ok", state
    state["confirmed_parts"] = applied_parts
    for index, current_part in enumerate(current_parts):
        if current_part != applied_parts[index]:
            state["locked_parts"][index] = True
            state["effective_parts"][index] = current_part
    return "ok", state


def resolve_state(
    session_id: str,
    language: str,
    state_file: Path,
    applied_file: Path,
    current: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> tuple[str, dict[str, Any] | None, bool]:
    """解析已有状态，返回 (status, state, freshly_bootstrapped)。"""
    result, state = load_state(state_file, session_id)
    if result == "ok" and state is not None:
        if state["language"] != language:
            protect_whole_name(state, "language_changed")
            state["language"] = language
            return ("ok", state, False) if write_state(state_file, state) else ("error", None, False)
        return "ok", state, False
    if result == "error":
        return "error", None, False

    legacy_result, legacy_state = migrate_legacy_applied(
        session_id, language, applied_file, current
    )
    if legacy_result == "error":
        return "error", None, False
    if legacy_result == "ok" and legacy_state is not None:
        if not write_state(state_file, legacy_state):
            return "error", None, False
        return "ok", legacy_state, False

    if current:
        bootstrapped = bootstrap_state_from_current(
            session_id,
            current,
            language,
            status_mode=status_mode,
            custom_statuses=custom_statuses,
        )
        return "ok", bootstrapped, True
    return "missing", None, False


def reconcile_current_title(
    state: dict[str, Any],
    current: str,
    language: str,
) -> bool:
    """将当前可见标题合并进逐段锁定状态，并返回状态是否变化。"""
    if state["whole_name_protected"]:
        return resume_restored_title(state, current, language)
    confirmed = state["confirmed_parts"]
    pending = state["pending_request"]
    effective = state["effective_parts"]

    if not current:
        if confirmed is not None:
            protect_whole_name(state, "confirmed_custom_title_missing")
            return True
        return False

    current_parts = parse_title(current, language)
    if current_parts is None:
        if confirmed is None and pending is not None:
            # 首个标题确认前出现的非三段名称通常是桌面端首轮后的自动命名，不视为人工改名。
            return False
        protect_whole_name(state, "current_title_unparseable")
        return True
    if effective is None:
        protect_whole_name(state, "custom_title_without_baseline")
        return True

    if pending is not None and current_parts == pending["parts"]:
        if pending.get("finalize_middle", False):
            state["middle_provisional"] = False
            state["locked_parts"][1] = True
        state["confirmed_parts"] = current_parts.copy()
        state["effective_parts"] = current_parts.copy()
        state["pending_request"] = None
        state["applied_sync_pending"] = True
        return True

    if confirmed is None:
        if pending is None:
            protect_whole_name(state, "custom_title_before_initial_confirmation")
            return True
        for index, current_part in enumerate(current_parts):
            if current_part != pending["parts"][index]:
                state["locked_parts"][index] = True
                if index == 1:
                    state["middle_provisional"] = False
        if pending.get("finalize_middle", False) and current_parts[1] == pending["parts"][1]:
            state["middle_provisional"] = False
            state["locked_parts"][1] = True
        state["confirmed_parts"] = current_parts.copy()
        state["effective_parts"] = current_parts.copy()
        state["pending_request"] = None
        state["applied_sync_pending"] = True
        return True

    changed = False
    pending_parts = pending["parts"] if pending is not None else None
    for index, current_part in enumerate(current_parts):
        expected_part = effective[index]
        if current_part == expected_part:
            continue
        if pending_parts is not None and current_part == pending_parts[index]:
            state["effective_parts"][index] = current_part
            if index == 1 and pending.get("finalize_middle", False):
                state["middle_provisional"] = False
                state["locked_parts"][1] = True
            changed = True
            continue
        state["effective_parts"][index] = current_part
        state["locked_parts"][index] = True
        if index == 1:
            state["middle_provisional"] = False
        changed = True
    return changed


def accept_instant_title(
    state: dict[str, Any],
    current: str,
    requested: list[str] | None,
    language: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> bool:
    """桌面端 PostToolUse 会把 .txt 原文即时设为会话名。

    若当前可见标题（经同义状态归一化后）与请求标题一致，则确认为 Agent 写入而非人工改名，
    避免把「测试中」等零歧义状态变体误锁成人工状态词。
    """
    if requested is None or not current:
        return False
    current_parts = parse_title(current, language)
    if current_parts is None:
        return False
    normalized_current = current_parts.copy()
    normalized_current[0] = normalize_status(
        normalized_current[0], language, custom_statuses=custom_statuses
    )
    if current_parts != requested and normalized_current != requested:
        return False

    if state["whole_name_protected"]:
        if not is_valid_status(
            requested[0],
            language,
            status_mode=status_mode,
            custom_statuses=custom_statuses,
        ):
            return False
        state["whole_name_protected"] = False
        state["protection_reason"] = None
        state["locked_parts"] = [False, True, False]
        state["effective_parts"] = requested.copy()

    effective = state["effective_parts"]
    if effective is None:
        return False
    if (
        state["pending_request"] is None
        and effective == requested
        and state["confirmed_parts"] == requested
    ):
        return False
    if not state["locked_parts"][0] and not is_valid_status(
        requested[0],
        language,
        status_mode=status_mode,
        custom_statuses=custom_statuses,
    ):
        return False

    for index in range(3):
        if not state["locked_parts"][index]:
            effective[index] = requested[index]
    if state["middle_provisional"] and should_auto_lock_middle(
        effective[0],
        effective[1],
        int(state.get("user_turn_count") or 0),
        language,
    ):
        state["middle_provisional"] = False
        state["locked_parts"][1] = True
    state["confirmed_parts"] = effective.copy()
    state["pending_request"] = None
    state["applied_sync_pending"] = True
    return True


def requested_parts_for_state(
    state: dict[str, Any],
    requested: list[str],
    language: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> list[str] | None:
    effective = state["effective_parts"]
    if effective is None:
        desired = requested.copy()
    else:
        desired = effective.copy()
        for index in range(3):
            if not state["locked_parts"][index]:
                desired[index] = requested[index]
    if not state["locked_parts"][0] and not is_valid_status(
        desired[0],
        language,
        status_mode=status_mode,
        custom_statuses=custom_statuses,
    ):
        return None
    if len(format_title(desired, language)) > 100:
        return None
    return desired


def persist_reconciled_state(
    state_file: Path,
    applied_file: Path,
    state: dict[str, Any],
    changed: bool,
) -> tuple[bool, bool]:
    if changed and not write_state(state_file, state):
        return False, False
    if not state["applied_sync_pending"]:
        return True, True
    confirmed_parts = state["confirmed_parts"]
    if confirmed_parts is None:
        return True, False
    confirmed_title = format_title(confirmed_parts, state["language"])
    if not write_text_atomically(applied_file, confirmed_title + "\n"):
        return True, False
    state["applied_sync_pending"] = False
    write_state(state_file, state)
    return True, True


def legacy_retry_suffix(language: str, legacy_saved: bool) -> str:
    if legacy_saved:
        return ""
    return (
        " Legacy .applied compatibility data will be retried later."
        if language == "en"
        else "旧版 .applied 兼容基线暂未写入，后续事件会重试。"
    )


def process_session_start(
    payload: dict[str, Any],
    session_id: str,
    title_file: Path,
    state_file: Path,
    applied_file: Path,
    language: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> None:
    current = current_custom_title(payload)
    result, state, bootstrapped = resolve_state(
        session_id,
        language,
        state_file,
        applied_file,
        current,
        status_mode=status_mode,
        custom_statuses=custom_statuses,
    )
    if result == "error":
        emit("SessionStart", context=io_error_context(language))
        return
    if state is None:
        emit("SessionStart", context=writing_guidance(title_file, language))
        return

    if bootstrapped:
        changed = True
    else:
        _, file_parts = read_requested_title(
            title_file, language, custom_statuses=custom_statuses
        )
        changed = accept_instant_title(
            state,
            current,
            file_parts,
            language,
            status_mode=status_mode,
            custom_statuses=custom_statuses,
        ) or reconcile_current_title(state, current, language)

    saved, legacy_saved = persist_reconciled_state(
        state_file, applied_file, state, changed
    )
    if not saved:
        emit("SessionStart", context=io_error_context(language))
        return
    if state["whole_name_protected"]:
        emit("SessionStart", context=protected_context(language))
        return
    context = writing_guidance(title_file, language, state) + legacy_retry_suffix(
        language, legacy_saved
    )
    emit("SessionStart", context=context)


def process_user_prompt(
    payload: dict[str, Any],
    session_id: str,
    title_file: Path,
    state_file: Path,
    applied_file: Path,
    language: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> None:
    current = current_custom_title(payload)
    result, state, bootstrapped = resolve_state(
        session_id,
        language,
        state_file,
        applied_file,
        current,
        status_mode=status_mode,
        custom_statuses=custom_statuses,
    )
    if result == "error":
        emit("UserPromptSubmit", context=io_error_context(language))
        return

    requested_result, requested = read_requested_title(
        title_file, language, custom_statuses=custom_statuses
    )
    turn_for_pending = 1
    if state is not None:
        prev_turns = int(state.get("user_turn_count") or 0)
        # 1. 先按上一轮的轮次结算上一轮桌面端即时写入或外部改名
        if bootstrapped:
            changed = True
        else:
            changed = accept_instant_title(
                state,
                current,
                requested,
                language,
                status_mode=status_mode,
                custom_statuses=custom_statuses,
            ) or reconcile_current_title(state, current, language)
        # 2. 若本轮已超过 5 轮且上一轮无待落盘的 .txt，先锁死中间段防止后续绕过
        next_turns = prev_turns + 1
        state["user_turn_count"] = next_turns
        turn_for_pending = prev_turns if (requested_result == "ok" and prev_turns > 0) else next_turns
        if (
            turn_for_pending > SUMMARY_LOCK_MAX_TURNS
            and state["middle_provisional"]
            and state["effective_parts"] is not None
        ):
            state["middle_provisional"] = False
            state["locked_parts"][1] = True
        changed = True
        saved, legacy_saved = persist_reconciled_state(
            state_file, applied_file, state, changed
        )
        if not saved:
            emit("UserPromptSubmit", context=io_error_context(language))
            return
        if state["whole_name_protected"]:
            emit("UserPromptSubmit", context=protected_context(language))
            return
    else:
        legacy_saved = True

    title_file_requested = requested_result == "ok"
    if requested_result == "error":
        emit("UserPromptSubmit", context=io_error_context(language))
        return
    if requested_result == "invalid":
        emit("UserPromptSubmit", context=invalid_file_context(title_file, language))
        return
    if requested is None:
        if state is None:
            requested = [
                INITIAL_STATUSES[language],
                extract_initial_request(payload.get("prompt"), language),
                INITIAL_PROGRESS[language],
            ]
        elif state["pending_request"] is not None:
            requested = state["pending_request"]["parts"].copy()
        else:
            emit(
                "UserPromptSubmit",
                context=writing_guidance(title_file, language, state),
            )
            return

    newly_initialized = state is None
    if newly_initialized:
        desired = requested.copy()
        if not is_valid_status(
            desired[0],
            language,
            status_mode=status_mode,
            custom_statuses=custom_statuses,
        ):
            emit("UserPromptSubmit", context=invalid_file_context(title_file, language))
            return
        state = new_state(
            session_id,
            language,
            middle_provisional=True,
            user_turn_count=1,
        )
        state["effective_parts"] = desired.copy()
    else:
        desired = requested_parts_for_state(
            state,
            requested,
            language,
            status_mode=status_mode,
            custom_statuses=custom_statuses,
        )
        if desired is None:
            emit("UserPromptSubmit", context=invalid_file_context(title_file, language))
            return

    pending = state["pending_request"]
    pending_middle_finalization = bool(pending and pending.get("finalize_middle", False))
    finalize_middle_requested = state["middle_provisional"] and (
        pending_middle_finalization
        or (
            title_file_requested
            and should_auto_lock_middle(desired[0], desired[1], turn_for_pending, language)
        )
    )

    shown = parse_title(current, language) if current else None
    if (
        not newly_initialized
        and state["pending_request"] is None
        and desired == state["effective_parts"]
        and (shown is None or shown == desired)
    ):
        if finalize_middle_requested:
            state["middle_provisional"] = False
            state["locked_parts"][1] = True
            if not write_state(state_file, state):
                emit("UserPromptSubmit", context=io_error_context(language))
                return
        context = writing_guidance(title_file, language, state) + legacy_retry_suffix(
            language, legacy_saved
        )
        emit("UserPromptSubmit", context=context)
        return

    request_source = pending.get("source", "initial_prompt") if pending else "initial_prompt"
    if title_file_requested:
        request_source = "title_file"
    state["pending_request"] = {
        "parts": desired.copy(),
        "source": request_source,
        "finalize_middle": finalize_middle_requested,
    }
    if not write_state(state_file, state):
        emit("UserPromptSubmit", context=io_error_context(language))
        return
    emit(
        "UserPromptSubmit",
        title=format_title(desired, language),
        context=writing_guidance(title_file, language, state),
    )


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, OSError):
        return 0
    if not isinstance(payload, dict):
        return 0

    event = payload.get("hook_event_name")
    session_id = payload.get("session_id")
    if event not in VALID_EVENTS:
        return 0
    if not isinstance(session_id, str) or not SESSION_ID_PATTERN.fullmatch(session_id):
        return 0

    directory = title_directory()
    if not ensure_title_directory(directory):
        emit(event, context="会话标题目录暂时无法创建，保留现有名称。")
        return 0
    language, status_mode, custom_statuses = read_config(directory)
    title_file = directory / f"{session_id}.txt"
    state_file = directory / f"{session_id}.state.json"
    applied_file = directory / f"{session_id}.applied"
    lock_file = directory / f"{session_id}.lock"

    with acquire_session_lock(lock_file) as acquired:
        if not acquired:
            emit(event, context=lock_error_context(language))
            return 0
        if event == "SessionStart":
            cleanup_stale_sessions(directory, session_id)
            process_session_start(
                payload,
                session_id,
                title_file,
                state_file,
                applied_file,
                language,
                status_mode=status_mode,
                custom_statuses=custom_statuses,
            )
        else:
            process_user_prompt(
                payload,
                session_id,
                title_file,
                state_file,
                applied_file,
                language,
                status_mode=status_mode,
                custom_statuses=custom_statuses,
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
