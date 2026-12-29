#!/usr/bin/env python3
"""在 Codex 生命周期钩子中观察初始标题并同步状态文件。"""
from __future__ import annotations

import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from pathlib import Path
from typing import Any, TextIO

# 同目录拆分子模块，关闭字节码写入避免在插件目录产生 __pycache__ 残留。
sys.dont_write_bytecode = True

from title_rules import (  # noqa: E402
    DEFAULT_LANGUAGE,
    DEFAULT_STATUS_MODE,
    NO_BRANCH_NAMES,
    PHASE_INITIALIZING,
    PHASE_MANAGED,
    PHASE_RETRYABLE_ERROR,
    PHASE_SOURCE_UNCONFIRMED,
    PROJECTLESS_TITLES,
    SUMMARY_LOCK_MAX_TURNS,
    SUPPORTED_LANGUAGES,
    TITLE_SEGMENTS,
    automatic_status_is_valid,
    context_for_state,
    emit,
    format_requested_title,
    merge_protected_title,
    normalize_custom_statuses,
    parse_three_part_title,
    protected_segments,
    should_auto_lock_middle,
)
from transport import (  # noqa: E402
    RESULT_IO_ERROR,
    RESULT_NAME_CONFLICT,
    RESULT_THREAD_NOT_READY,
    RESULT_UPDATED,
    compare_and_set_thread_name,
    read_thread_info,
    read_thread_name,
)

SESSION_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
RESULT_INITIAL_TITLE_PENDING = "initial_title_pending"
RESULT_INITIAL_TITLE_STABLE = "initial_title_stable"
RESULT_INITIAL_TITLE_TIMEOUT = "initial_title_timeout"
INITIAL_EMPTY_STOP_LIMIT = 3
SESSION_LOCK_TIMEOUT_SECONDS = 3.0
SESSION_LOCK_POLL_SECONDS = 0.05
CLEANUP_INTERVAL_SECONDS = 24 * 60 * 60
STALE_STATE_TTL_SECONDS = 30 * 24 * 60 * 60
EMPTY_STATE_TTL_SECONDS = 7 * 24 * 60 * 60
SESSION_DATA_SUFFIXES = (".state.json", ".txt", ".applied")


def read_config(config_file: Path) -> tuple[str, str, tuple[str, ...]]:
    try:
        config = json.loads(config_file.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return DEFAULT_LANGUAGE, DEFAULT_STATUS_MODE, ()
    if not isinstance(config, dict):
        return DEFAULT_LANGUAGE, DEFAULT_STATUS_MODE, ()
    language = config.get("language") if config.get("language") in SUPPORTED_LANGUAGES else DEFAULT_LANGUAGE
    status_mode = "strict" if config.get("statusMode") == "strict" else DEFAULT_STATUS_MODE
    custom_statuses = normalize_custom_statuses(config.get("customStatuses"))
    return language, status_mode, custom_statuses


def read_language(config_file: Path) -> str:
    return read_config(config_file)[0]


def project_context(cwd: str, language: str) -> tuple[bool, str, str]:
    try:
        common_dir = subprocess.check_output(
            ["git", "-C", cwd, "rev-parse", "--git-common-dir"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        common_path = Path(cwd, common_dir).resolve()
        project = common_path.parent.name
        branch = subprocess.check_output(
            ["git", "-C", cwd, "branch", "--show-current"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip() or NO_BRANCH_NAMES[language]
    except (OSError, subprocess.CalledProcessError):
        return False, "", ""
    return True, project, branch


def load_state(state_file: Path) -> tuple[str, dict[str, Any] | None]:
    if not state_file.exists():
        return "missing", None
    try:
        state = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return RESULT_IO_ERROR, None
    if not isinstance(state, dict) or state.get("version") != 1:
        return RESULT_IO_ERROR, None
    if "segment_protection_active" not in state:
        parsed = parse_three_part_title(state.get("last_applied_name"))
        active = parsed is not None and state.get("last_result") in {
            RESULT_UPDATED,
            "legacy_baseline_migrated",
        }
        state["segment_protection_active"] = active
        state["locked_segments"] = ["initial_request"] if active else []
    elif not isinstance(state.get("locked_segments"), list):
        state["locked_segments"] = (
            ["initial_request"] if state.get("segment_protection_active") else []
        )
    if "initial_takeover_pending" not in state:
        state["initial_takeover_pending"] = False
    if "auto_name_guard" not in state:
        state["auto_name_guard"] = False
    if not isinstance(state.get("user_turn_count"), int) or state["user_turn_count"] < 0:
        state["user_turn_count"] = 0
    return "ok", state


def write_state(state_file: Path, state: dict[str, Any]) -> bool:
    temp_path: Path | None = None
    try:
        state_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=state_file.parent,
            prefix=f".{state_file.name}.",
            suffix=".tmp",
            delete=False,
        ) as temp_file:
            temp_path = Path(temp_file.name)
            json.dump(state, temp_file, ensure_ascii=False, separators=(",", ":"))
            temp_file.write("\n")
            temp_file.flush()
            os.fsync(temp_file.fileno())
        os.replace(temp_path, state_file)
        return True
    except OSError:
        if temp_path is not None:
            try:
                temp_path.unlink(missing_ok=True)
            except OSError:
                pass
        return False


def acquire_session_lock(lock_file: Path) -> TextIO | None:
    handle: TextIO | None = None
    try:
        handle = lock_file.open("a+", encoding="utf-8")
        deadline = time.monotonic() + SESSION_LOCK_TIMEOUT_SECONDS
        while True:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                return handle
            except InterruptedError:
                continue
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    handle.close()
                    return None
                time.sleep(SESSION_LOCK_POLL_SECONDS)
    except OSError:
        if handle is not None:
            try:
                handle.close()
            except OSError:
                pass
        return None


def release_session_lock(handle: TextIO) -> None:
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass
    try:
        handle.close()
    except OSError:
        pass


def _try_unlink_idle_lock(lock_path: Path) -> None:
    """仅当确认无人持有 flock 时才安全清理孤儿锁文件，避免破坏 POSIX 互斥锁。"""
    descriptor: int | None = None
    try:
        descriptor = os.open(lock_path, os.O_RDWR)
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock_path.unlink(missing_ok=True)
    except OSError:
        return
    finally:
        if descriptor is not None:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_UN)
            except OSError:
                pass
            os.close(descriptor)


def cleanup_stale_sessions(state_dir: Path, active_session_id: str) -> None:
    """按 24 小时节流以会话为单位清理陈旧或空初始化状态，绝不误删活跃老会话锁文件。"""
    marker = state_dir / ".last-cleanup"
    now = time.time()
    try:
        if marker.exists() and now - marker.stat().st_mtime < CLEANUP_INTERVAL_SECONDS:
            return
        marker.write_text(f"{int(now)}\n", encoding="utf-8")
    except OSError:
        return

    try:
        entries = list(state_dir.iterdir())
    except OSError:
        return

    session_data_files: dict[str, list[tuple[Path, float]]] = defaultdict(list)
    lock_files: dict[str, tuple[Path, float]] = {}

    for entry in entries:
        name = entry.name
        if name in {"config.json", ".last-cleanup"}:
            continue
        try:
            mtime = entry.stat().st_mtime
        except OSError:
            continue
        if name.startswith(".") and name.endswith(".lock"):
            sid = name[1:-5]
            if sid and sid != active_session_id:
                lock_files[sid] = (entry, mtime)
            continue
        for suffix in SESSION_DATA_SUFFIXES:
            if name.endswith(suffix):
                sid = name[: -len(suffix)]
                if sid and sid != active_session_id:
                    session_data_files[sid].append((entry, mtime))
                break

    removed_sessions: set[str] = set()
    for sid, files in session_data_files.items():
        latest_mtime = max(mtime for _, mtime in files)
        age = now - latest_mtime
        should_remove = age >= STALE_STATE_TTL_SECONDS
        if not should_remove and age >= EMPTY_STATE_TTL_SECONDS:
            state_path = state_dir / f"{sid}.state.json"
            if state_path.exists():
                try:
                    data = json.loads(state_path.read_text(encoding="utf-8"))
                    should_remove = (
                        isinstance(data, dict)
                        and not data.get("last_applied_name")
                        and data.get("phase") == PHASE_INITIALIZING
                    )
                except (OSError, UnicodeError, json.JSONDecodeError):
                    should_remove = False
        if not should_remove:
            continue
        all_deleted = True
        for file_path, _ in files:
            try:
                file_path.unlink(missing_ok=True)
            except OSError:
                all_deleted = False
        if all_deleted:
            removed_sessions.add(sid)

    for sid, (lock_path, mtime) in lock_files.items():
        if sid in session_data_files and sid not in removed_sessions:
            continue
        if sid in removed_sessions or now - mtime >= STALE_STATE_TTL_SECONDS:
            _try_unlink_idle_lock(lock_path)


def read_applied(applied_file: Path) -> str:
    try:
        return applied_file.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError):
        return ""


def read_requested_title(title_file: Path) -> tuple[str, str, str]:
    try:
        content = title_file.read_text(encoding="utf-8")
    except FileNotFoundError:
        return "missing", "", ""
    except (OSError, UnicodeError):
        return RESULT_IO_ERROR, "", ""
    lines = content.splitlines()
    first_line = lines[0] if lines else ""
    cleaned = re.sub(r"[\x00-\x1f\x7f]", "", first_line).strip()[:100]
    return "ok", cleaned, content


def title_file_rejected(
    state: dict[str, Any],
    title_file: Path,
    language: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> bool:
    file_result, file_content, _ = read_requested_title(title_file)
    if file_result != "ok":
        return False
    requested = format_requested_title(
        file_content, language, custom_statuses=custom_statuses
    )
    return not requested or not automatic_status_is_valid(
        state,
        requested,
        language,
        status_mode=status_mode,
        custom_statuses=custom_statuses,
    )


def new_initial_state(
    session_id: str,
    result: str,
    name: str,
    origin: str = "startup",
) -> dict[str, Any]:
    return {
        "version": 1,
        "session_id": session_id,
        "phase": PHASE_INITIALIZING,
        "origin": origin,
        "candidate_name": name or None,
        "initial_observations": 1 if name else 0,
        "empty_stop_count": 0,
        "last_applied_name": None,
        "segment_protection_active": False,
        "locked_segments": [],
        "initial_takeover_pending": False,
        "auto_name_guard": False,
        "pending_update": None,
        "last_result": result if result != "ok" else RESULT_INITIAL_TITLE_PENDING,
        "last_error": None,
    }


def managed_state(session_id: str, name: str, result: str) -> dict[str, Any]:
    segment_protection_active = parse_three_part_title(name) is not None
    return {
        "version": 1,
        "session_id": session_id,
        "phase": PHASE_MANAGED,
        "candidate_name": name,
        "initial_observations": 0,
        "empty_stop_count": 0,
        "last_applied_name": name,
        "segment_protection_active": segment_protection_active,
        "locked_segments": ["initial_request"] if segment_protection_active else [],
        "initial_takeover_pending": False,
        "auto_name_guard": False,
        "pending_update": None,
        "last_result": result,
        "last_error": None,
    }


def observe_initial_name(state: dict[str, Any], current: str, event: str) -> bool:
    if current:
        candidate = state.get("candidate_name")
        if current != candidate:
            state["candidate_name"] = current
            state["initial_observations"] = 1
        elif event == "Stop":
            state["initial_observations"] = int(state.get("initial_observations", 0)) + 1
        state["empty_stop_count"] = 0
        if event == "Stop" and state["initial_observations"] >= 2:
            state["phase"] = PHASE_MANAGED
            state["last_applied_name"] = current
            state["segment_protection_active"] = False
            state["locked_segments"] = []
            state["last_result"] = RESULT_INITIAL_TITLE_STABLE
            state["last_error"] = None
            return True
        state["last_result"] = RESULT_INITIAL_TITLE_PENDING
        return False

    state["candidate_name"] = None
    state["initial_observations"] = 0
    if event == "Stop":
        state["empty_stop_count"] = int(state.get("empty_stop_count", 0)) + 1
        if state["empty_stop_count"] >= INITIAL_EMPTY_STOP_LIMIT:
            state["phase"] = PHASE_MANAGED
            state["last_applied_name"] = ""
            state["segment_protection_active"] = False
            state["locked_segments"] = []
            state["last_result"] = RESULT_INITIAL_TITLE_TIMEOUT
            state["last_error"] = None
            return True
    state["last_result"] = RESULT_INITIAL_TITLE_PENDING
    return False


def mark_source_unconfirmed(state: dict[str, Any], state_file: Path, current: str) -> str:
    state["phase"] = PHASE_SOURCE_UNCONFIRMED
    state["pending_update"] = None
    state["initial_takeover_pending"] = False
    state["last_result"] = RESULT_NAME_CONFLICT
    state["observed_name"] = current
    state["last_error"] = None
    return RESULT_NAME_CONFLICT if write_state(state_file, state) else RESULT_IO_ERROR


def reconcile_visible_title(state: dict[str, Any], state_file: Path, current: str) -> str:
    expected = state.get("last_applied_name")
    if isinstance(expected, str) and current == expected:
        return "ok"
    if not state.get("segment_protection_active"):
        return mark_source_unconfirmed(state, state_file, current)

    expected_title = parse_three_part_title(expected)
    current_title = parse_three_part_title(current)
    if (
        expected_title is None
        or current_title is None
        or expected_title[0] != current_title[0]
    ):
        return mark_source_unconfirmed(state, state_file, current)

    locked = protected_segments(state)
    for segment, expected_part, current_part in zip(
        TITLE_SEGMENTS, expected_title[2], current_title[2]
    ):
        if expected_part != current_part:
            locked.add(segment)
    state["phase"] = PHASE_MANAGED
    state["last_applied_name"] = current
    state["candidate_name"] = current
    state["locked_segments"] = [segment for segment in TITLE_SEGMENTS if segment in locked]
    state["last_result"] = "external_segments_locked"
    state["last_error"] = None
    return "ok" if write_state(state_file, state) else RESULT_IO_ERROR


def finish_pending_update(
    state: dict[str, Any],
    state_file: Path,
    title_file: Path,
    pending: dict[str, str],
) -> str:
    state["phase"] = PHASE_MANAGED
    state["last_applied_name"] = pending["desired_name"]
    state["candidate_name"] = pending["desired_name"]
    state["initial_takeover_pending"] = False
    parsed = parse_three_part_title(pending["desired_name"])
    if parsed is not None:
        state["segment_protection_active"] = True
        turn_count = int(state.get("user_turn_count") or 0)
        if should_auto_lock_middle(parsed[2][0], parsed[2][1], turn_count, parsed[0]):
            locked = protected_segments(state)
            locked.add("initial_request")
            state["locked_segments"] = [
                segment for segment in TITLE_SEGMENTS if segment in locked
            ]
    state["pending_update"] = None
    state["last_result"] = RESULT_UPDATED
    state["last_error"] = None
    if not write_state(state_file, state):
        return RESULT_IO_ERROR
    try:
        if title_file.read_text(encoding="utf-8") == pending["title_file_content"]:
            title_file.unlink(missing_ok=True)
    except OSError:
        pass
    return RESULT_UPDATED


def recover_pending_update(
    state: dict[str, Any],
    database: Path,
    state_file: Path,
    title_file: Path,
) -> str:
    pending = state.get("pending_update")
    if not isinstance(pending, dict):
        return "ok"
    result, current = read_thread_name(database, state["session_id"])
    if result != "ok":
        state["last_result"] = result
        state["last_error"] = result
        if result == RESULT_IO_ERROR:
            state["phase"] = PHASE_RETRYABLE_ERROR
        write_state(state_file, state)
        return result
    desired = pending["desired_name"]
    expected = pending["expected_name"]
    if current == desired:
        return finish_pending_update(state, state_file, title_file, pending)
    if current != expected:
        if state.get("initial_takeover_pending"):
            if parse_three_part_title(current) is not None:
                return mark_source_unconfirmed(state, state_file, current)
            state["last_applied_name"] = current
            state["candidate_name"] = current
            pending["expected_name"] = current
            state["pending_update"] = pending
            state["last_result"] = RESULT_NAME_CONFLICT
            state["last_error"] = None
            return (
                RESULT_NAME_CONFLICT
                if write_state(state_file, state)
                else RESULT_IO_ERROR
            )
        reconcile_result = reconcile_visible_title(state, state_file, current)
        if reconcile_result != "ok":
            return reconcile_result
        desired = merge_protected_title(state, current, desired)
        if not desired:
            return mark_source_unconfirmed(state, state_file, current)
        pending["expected_name"] = current
        pending["desired_name"] = desired
        state["pending_update"] = pending
        state["last_result"] = "update_pending"
        state["last_error"] = None
        if not write_state(state_file, state):
            return RESULT_IO_ERROR
        expected = current
    else:
        desired = merge_protected_title(state, current, desired)
        if not desired:
            return mark_source_unconfirmed(state, state_file, current)
        pending["desired_name"] = desired
        state["pending_update"] = pending
        if not write_state(state_file, state):
            return RESULT_IO_ERROR
    result = compare_and_set_thread_name(database, state["session_id"], expected, desired)
    if result == RESULT_UPDATED:
        return finish_pending_update(state, state_file, title_file, pending)
    state["last_result"] = result
    state["last_error"] = result if result == RESULT_IO_ERROR else None
    if result == RESULT_IO_ERROR:
        state["phase"] = PHASE_RETRYABLE_ERROR
    write_state(state_file, state)
    return result


def restore_after_codex_auto_name(
    state: dict[str, Any],
    database: Path,
    state_file: Path,
    event: str,
) -> None:
    """插件在 Codex 起名前接管时，若 Codex 首轮后生成的名字覆盖了插件标题，恢复一次。"""
    result, current = read_thread_name(database, state["session_id"])
    if result != "ok":
        return
    expected = state.get("last_applied_name")
    if current == expected:
        if event == "UserPromptSubmit":
            state["auto_name_guard"] = False
            write_state(state_file, state)
        return
    state["auto_name_guard"] = False
    if (
        current
        and isinstance(expected, str)
        and expected
        and parse_three_part_title(current) is None
        and compare_and_set_thread_name(database, state["session_id"], current, expected)
        == RESULT_UPDATED
    ):
        state["last_result"] = "auto_name_restored"
        state["last_error"] = None
    write_state(state_file, state)


def apply_requested_title(
    state: dict[str, Any],
    database: Path,
    state_file: Path,
    title_file: Path,
    fallback_title: str,
    language: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> str:
    session_id = state["session_id"]
    if state.get("pending_update"):
        return recover_pending_update(state, database, state_file, title_file)

    result, current = read_thread_name(database, session_id)
    if result != "ok":
        state["last_result"] = result
        state["last_error"] = result
        if result == RESULT_IO_ERROR:
            state["phase"] = PHASE_RETRYABLE_ERROR
        write_state(state_file, state)
        return result

    expected = state.get("last_applied_name")
    if not isinstance(expected, str):
        return mark_source_unconfirmed(state, state_file, current)
    if current != expected:
        reconcile_result = reconcile_visible_title(state, state_file, current)
        if reconcile_result != "ok":
            return reconcile_result

    file_result, file_content, file_text = read_requested_title(title_file)
    if file_result == RESULT_IO_ERROR:
        state["last_result"] = RESULT_IO_ERROR
        state["last_error"] = RESULT_IO_ERROR
        write_state(state_file, state)
        return RESULT_IO_ERROR
    use_fallback = (
        file_result == "missing"
        and state.get("last_result") == RESULT_INITIAL_TITLE_TIMEOUT
        and current == ""
    )
    if file_result == "missing" and not use_fallback:
        return "unchanged"
    requested = (
        fallback_title
        if use_fallback
        else format_requested_title(
            file_content, language, custom_statuses=custom_statuses
        )
    )
    if not requested:
        state["last_result"] = "invalid_title"
        state["last_error"] = "invalid_title"
        write_state(state_file, state)
        return "invalid_title"
    if (
        int(state.get("user_turn_count") or 0) > SUMMARY_LOCK_MAX_TURNS
        and state.get("segment_protection_active")
        and parse_three_part_title(current) is not None
    ):
        locked = protected_segments(state)
        if "initial_request" not in locked:
            locked.add("initial_request")
            state["locked_segments"] = [
                segment for segment in TITLE_SEGMENTS if segment in locked
            ]
    desired = merge_protected_title(state, current, requested)
    if not desired:
        return mark_source_unconfirmed(state, state_file, current)
    if not use_fallback and not automatic_status_is_valid(
        state,
        desired,
        language,
        status_mode=status_mode,
        custom_statuses=custom_statuses,
    ):
        state["last_result"] = "invalid_title"
        state["last_error"] = "invalid_title"
        write_state(state_file, state)
        return "invalid_title"
    pending = {
        "expected_name": current,
        "desired_name": desired,
        "title_file_content": file_text,
    }
    if desired == current:
        return finish_pending_update(state, state_file, title_file, pending)

    state["pending_update"] = pending
    state["last_result"] = "update_pending"
    state["last_error"] = None
    if not write_state(state_file, state):
        return RESULT_IO_ERROR

    result = compare_and_set_thread_name(database, session_id, current, desired)
    if result == RESULT_UPDATED:
        return finish_pending_update(state, state_file, title_file, pending)
    state["last_result"] = result
    state["last_error"] = result if result != RESULT_NAME_CONFLICT else None
    if result == RESULT_IO_ERROR:
        state["phase"] = PHASE_RETRYABLE_ERROR
    write_state(state_file, state)
    return result


def emit_state_context(
    event: str,
    state: dict[str, Any] | None,
    phase_result: str,
    current: str,
    title_file: Path,
    language: str,
    *,
    result: str = "ok",
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> None:
    rejected = bool(
        state
        and title_file_rejected(
            state,
            title_file,
            language,
            status_mode=status_mode,
            custom_statuses=custom_statuses,
        )
    )
    context = context_for_state(
        state, phase_result, current, title_file, language, rejected=rejected
    )
    emit(event, context, result, language)


def initialize_missing_state(
    event: str,
    source: str,
    session_id: str,
    database: Path,
    state_file: Path,
    applied_file: Path,
) -> tuple[str, dict[str, Any] | None, str]:
    """处理尚无 state.json 时的迁移/初始化，顺带识别无头 exec 线程避免多余查库。"""
    if source == "exec":
        return "skip_exec", None, ""

    applied = read_applied(applied_file)
    current_result, current, thread_source = read_thread_info(database, session_id)
    if thread_source == "exec":
        return "skip_exec", None, ""

    if applied:
        if current_result == "ok" and current == applied:
            state = managed_state(session_id, applied, "legacy_baseline_migrated")
            return ("ok", state, current) if write_state(state_file, state) else (RESULT_IO_ERROR, None, "")
        if current_result == RESULT_THREAD_NOT_READY:
            state = managed_state(session_id, applied, RESULT_THREAD_NOT_READY)
            return ("ok", state, "") if write_state(state_file, state) else (RESULT_IO_ERROR, None, "")
        if event == "UserPromptSubmit" and current_result == "ok":
            state = new_initial_state(session_id, "ok", current, "resumed_after_new_prompt")
            return ("ok", state, current) if write_state(state_file, state) else (RESULT_IO_ERROR, None, "")
        return PHASE_SOURCE_UNCONFIRMED, None, (current if current_result == "ok" else "")

    if event == "SessionStart" and source == "startup":
        state = new_initial_state(session_id, current_result, current)
        return ("ok", state, current) if write_state(state_file, state) else (RESULT_IO_ERROR, None, "")

    if event == "UserPromptSubmit":
        state = new_initial_state(session_id, current_result, current, "resumed_after_new_prompt")
        return ("ok", state, current) if write_state(state_file, state) else (RESULT_IO_ERROR, None, "")

    return PHASE_SOURCE_UNCONFIRMED, None, (current if current_result == "ok" else "")


def run_session_transaction(payload: dict[str, Any]) -> int:
    event = payload.get("hook_event_name", "")
    session_id = payload.get("session_id", "")
    if event not in {"SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"}:
        return 0
    if not isinstance(session_id, str) or not SESSION_ID_PATTERN.fullmatch(session_id):
        return 0

    home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
    state_dir = home / "session-titles"
    language, status_mode, custom_statuses = read_config(state_dir / "config.json")
    try:
        state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    except OSError:
        emit(event, result=RESULT_IO_ERROR, language=language)
        return 0

    state_file = state_dir / f"{session_id}.state.json"
    title_file = state_dir / f"{session_id}.txt"
    applied_file = state_dir / f"{session_id}.applied"
    database = home / "state_5.sqlite"
    source = payload.get("source", "")

    if event == "SessionStart":
        cleanup_stale_sessions(state_dir, session_id)

    load_result, state = load_state(state_file)
    if event == "PostToolUse" and not title_file.exists() and not (
        load_result == "ok" and state and state.get("pending_update")
    ):
        emit(event, language=language)
        return 0
    if load_result == RESULT_IO_ERROR:
        _, current = read_thread_name(database, session_id)
        emit_state_context(
            event, None, RESULT_IO_ERROR, current, title_file, language, result=RESULT_IO_ERROR
        )
        return 0

    has_project, project, branch = project_context(payload.get("cwd") or os.getcwd(), language)
    fallback_title = f"{project}·{branch}" if has_project else PROJECTLESS_TITLES[language]

    if load_result == "missing":
        init_status, state, init_current = initialize_missing_state(
            event, source, session_id, database, state_file, applied_file
        )
        if init_status == "skip_exec":
            print("{}")
            return 0
        if init_status == RESULT_IO_ERROR:
            emit(event, result=RESULT_IO_ERROR, language=language)
            return 0
        if init_status != "ok":
            emit_state_context(event, None, PHASE_SOURCE_UNCONFIRMED, init_current, title_file, language)
            return 0

    if state is None or state.get("session_id") != session_id:
        emit(event, result=RESULT_IO_ERROR, language=language)
        return 0

    if state.get("pending_update"):
        result = recover_pending_update(state, database, state_file, title_file)
        if result not in {RESULT_UPDATED, "ok", "unchanged"}:
            if event == "Stop":
                emit(event, result=result, language=language)
            else:
                _, current = read_thread_name(database, session_id)
                emit_state_context(
                    event,
                    state,
                    result,
                    current,
                    title_file,
                    language,
                    result=result,
                    status_mode=status_mode,
                    custom_statuses=custom_statuses,
                )
            return 0

    if state.get("auto_name_guard") and state.get("phase") == PHASE_MANAGED:
        restore_after_codex_auto_name(state, database, state_file, event)

    if state.get("phase") == PHASE_INITIALIZING:
        current_result, current = read_thread_name(database, session_id)
        if current_result != "ok":
            state["last_result"] = current_result
            state["last_error"] = current_result
            if not write_state(state_file, state):
                current_result = RESULT_IO_ERROR
            if event == "Stop":
                emit(event, result=current_result, language=language)
            else:
                emit_state_context(
                    event,
                    state,
                    current_result,
                    "",
                    title_file,
                    language,
                    result=current_result,
                    status_mode=status_mode,
                    custom_statuses=custom_statuses,
                )
            return 0
        if title_file.exists() and event in {"PostToolUse", "Stop"}:
            state["auto_name_guard"] = not current
            state["candidate_name"] = current
            state["last_applied_name"] = current
            state["segment_protection_active"] = False
            state["locked_segments"] = []
            state["initial_takeover_pending"] = True
            state["last_result"] = RESULT_INITIAL_TITLE_STABLE
            state["last_error"] = None
            if not write_state(state_file, state):
                emit(event, result=RESULT_IO_ERROR, language=language)
                return 0
            result = apply_requested_title(
                state,
                database,
                state_file,
                title_file,
                fallback_title,
                language,
                status_mode=status_mode,
                custom_statuses=custom_statuses,
            )
            emit(event, result=result, language=language)
            return 0
        became_managed = observe_initial_name(state, current, event)
        if event == "UserPromptSubmit":
            state["user_turn_count"] = int(state.get("user_turn_count") or 0) + 1
        if not write_state(state_file, state):
            emit(event, result=RESULT_IO_ERROR, language=language)
            return 0
        if became_managed and event == "Stop":
            result = apply_requested_title(
                state,
                database,
                state_file,
                title_file,
                fallback_title,
                language,
                status_mode=status_mode,
                custom_statuses=custom_statuses,
            )
            emit(event, result=result, language=language)
            return 0
        if event == "Stop":
            emit(event, language=language)
            return 0
        emit_state_context(
            event,
            state,
            "ok",
            current,
            title_file,
            language,
            status_mode=status_mode,
            custom_statuses=custom_statuses,
        )
        return 0

    if state.get("phase") == PHASE_SOURCE_UNCONFIRMED:
        _, current = read_thread_name(database, session_id)
        if event == "Stop":
            emit(event, language=language)
        else:
            emit_state_context(
                event,
                state,
                PHASE_SOURCE_UNCONFIRMED,
                current,
                title_file,
                language,
                status_mode=status_mode,
                custom_statuses=custom_statuses,
            )
        return 0

    if event in {"Stop", "PostToolUse"}:
        result = apply_requested_title(
            state,
            database,
            state_file,
            title_file,
            fallback_title,
            language,
            status_mode=status_mode,
            custom_statuses=custom_statuses,
        )
        emit(event, result=result, language=language)
        return 0

    prompt_apply_result = "ok"
    if (
        event == "UserPromptSubmit"
        and state.get("phase") == PHASE_MANAGED
        and title_file.exists()
    ):
        # 先按上一轮的 user_turn_count 补偿同步上一轮遗留的标题文件，避免吞掉第 5 轮定型或提前误锁第 4 轮
        prompt_apply_result = apply_requested_title(
            state,
            database,
            state_file,
            title_file,
            fallback_title,
            language,
            status_mode=status_mode,
            custom_statuses=custom_statuses,
        )

    if event == "UserPromptSubmit":
        state["user_turn_count"] = int(state.get("user_turn_count") or 0) + 1
        if (
            state["user_turn_count"] > SUMMARY_LOCK_MAX_TURNS
            and state.get("segment_protection_active")
            and parse_three_part_title(state.get("last_applied_name")) is not None
        ):
            locked = protected_segments(state)
            if "initial_request" not in locked:
                locked.add("initial_request")
                state["locked_segments"] = [
                    segment for segment in TITLE_SEGMENTS if segment in locked
                ]
        write_state(state_file, state)

    current_result, current = read_thread_name(database, session_id)
    if current_result == "ok" and current != state.get("last_applied_name"):
        reconcile_result = reconcile_visible_title(state, state_file, current)
        if reconcile_result == RESULT_IO_ERROR:
            emit_state_context(
                event, None, RESULT_IO_ERROR, current, title_file, language, result=RESULT_IO_ERROR
            )
            return 0
        if reconcile_result != "ok":
            emit_state_context(
                event,
                state,
                RESULT_NAME_CONFLICT,
                current,
                title_file,
                language,
                status_mode=status_mode,
                custom_statuses=custom_statuses,
            )
            return 0

    current_for_context = current if current_result == "ok" else ""
    result_for_context = current_result if current_result != "ok" else prompt_apply_result
    emit_state_context(
        event,
        state,
        result_for_context,
        current_for_context,
        title_file,
        language,
        result=result_for_context,
        status_mode=status_mode,
        custom_statuses=custom_statuses,
    )
    return 0


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, OSError):
        return 0
    if not isinstance(payload, dict):
        return 0

    event = payload.get("hook_event_name", "")
    session_id = payload.get("session_id", "")
    if event not in {"SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"}:
        return 0
    if not isinstance(session_id, str) or not SESSION_ID_PATTERN.fullmatch(session_id):
        return 0

    home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
    state_dir = home / "session-titles"
    language = read_language(state_dir / "config.json")
    try:
        state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    except OSError:
        emit(event, result=RESULT_IO_ERROR, language=language)
        return 0

    lock_file = state_dir / f".{session_id}.lock"
    lock_handle = acquire_session_lock(lock_file)
    if lock_handle is None:
        title_file = state_dir / f"{session_id}.txt"
        emit_state_context(event, None, RESULT_IO_ERROR, "", title_file, language, result=RESULT_IO_ERROR)
        return 0
    try:
        return run_session_transaction(payload)
    finally:
        release_session_lock(lock_handle)


if __name__ == "__main__":
    raise SystemExit(main())
