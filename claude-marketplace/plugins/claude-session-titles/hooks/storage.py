"""Claude Code 会话标题存储层：目录管理、文件锁、原子读写与安全会话级清理。"""
from __future__ import annotations

import fcntl
import json
import os
import tempfile
import time
from collections import defaultdict
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from title_rules import (
    DEFAULT_LANGUAGE,
    DEFAULT_STATUS_MODE,
    VALID_STATUSES,
    normalize_custom_statuses,
    parse_requested_title,
    valid_parts,
)

STATE_VERSION = 2
SESSION_LOCK_TIMEOUT_SECONDS = 2.0
SESSION_LOCK_RETRY_SECONDS = 0.05
CLEANUP_INTERVAL_SECONDS = 24 * 60 * 60
STALE_STATE_TTL_SECONDS = 30 * 24 * 60 * 60

SESSION_DATA_SUFFIXES = (".state.json", ".txt", ".applied")


def title_directory() -> Path:
    configured = os.environ.get("CC_TITLE_DIR")
    return Path(configured).expanduser() if configured else Path.home() / ".cc-session-titles"


def ensure_title_directory(directory: Path) -> bool:
    try:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        return True
    except OSError:
        return False


@contextmanager
def acquire_session_lock(path: Path) -> Iterator[bool]:
    """在有限等待内串行化同一会话的状态读写。"""
    try:
        descriptor = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    except OSError:
        yield False
        return

    acquired = False
    try:
        deadline = time.monotonic() + SESSION_LOCK_TIMEOUT_SECONDS
        while True:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    break
                time.sleep(SESSION_LOCK_RETRY_SECONDS)
            except OSError:
                break
        yield acquired
    finally:
        if acquired:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_UN)
            except OSError:
                pass
        os.close(descriptor)


def read_config(directory: Path) -> tuple[str, str, tuple[str, ...]]:
    try:
        config = json.loads((directory / "config.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, OSError, UnicodeError, json.JSONDecodeError):
        return DEFAULT_LANGUAGE, DEFAULT_STATUS_MODE, ()
    if not isinstance(config, dict):
        return DEFAULT_LANGUAGE, DEFAULT_STATUS_MODE, ()
    language = config.get("language")
    resolved_lang = language if language in VALID_STATUSES else DEFAULT_LANGUAGE
    status_mode = "strict" if config.get("statusMode") == "strict" else DEFAULT_STATUS_MODE
    custom_statuses = normalize_custom_statuses(config.get("customStatuses"))
    return resolved_lang, status_mode, custom_statuses


def read_language(directory: Path) -> str:
    return read_config(directory)[0]


def read_requested_title(
    path: Path,
    language: str,
    custom_statuses: tuple[str, ...] = (),
) -> tuple[str, list[str] | None]:
    try:
        content = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return "missing", None
    except (OSError, UnicodeError):
        return "error", None

    lines = content.splitlines()
    if len(lines) != 1:
        return "invalid", None
    parts = parse_requested_title(lines[0], language, custom_statuses=custom_statuses)
    return ("ok", parts) if parts is not None else ("invalid", None)


def read_applied_title(path: Path) -> tuple[str, str]:
    try:
        value = path.read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        return "missing", ""
    except (OSError, UnicodeError):
        return "error", ""
    return ("ok", value) if value else ("error", "")


def write_text_atomically(path: Path, value: str) -> bool:
    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as temporary_file:
            temporary_path = Path(temporary_file.name)
            temporary_file.write(value)
            temporary_file.flush()
            os.fsync(temporary_file.fileno())
        os.replace(temporary_path, path)
        return True
    except OSError:
        if temporary_path is not None:
            try:
                temporary_path.unlink(missing_ok=True)
            except OSError:
                pass
        return False


def valid_state(state: Any, session_id: str) -> bool:
    if not isinstance(state, dict):
        return False
    language = state.get("language")
    if (
        state.get("version") != STATE_VERSION
        or state.get("session_id") != session_id
        or language not in VALID_STATUSES
        or not isinstance(state.get("whole_name_protected"), bool)
        or not isinstance(state.get("middle_provisional"), bool)
        or not isinstance(state.get("applied_sync_pending"), bool)
    ):
        return False
    locked = state.get("locked_parts")
    if not (
        isinstance(locked, list)
        and len(locked) == 3
        and all(isinstance(item, bool) for item in locked)
    ):
        return False
    for key in ("confirmed_parts", "effective_parts"):
        value = state.get(key)
        if value is not None and not valid_parts(value, language):
            return False
    pending = state.get("pending_request")
    return pending is None or (
        isinstance(pending, dict)
        and valid_parts(pending.get("parts"), language)
        and isinstance(pending.get("finalize_middle", False), bool)
    )


def load_state(path: Path, session_id: str) -> tuple[str, dict[str, Any] | None]:
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return "missing", None
    except (OSError, UnicodeError, json.JSONDecodeError):
        return "error", None
    if not valid_state(state, session_id):
        return "error", None
    if not isinstance(state.get("user_turn_count"), int) or state["user_turn_count"] < 0:
        state["user_turn_count"] = 0
    return "ok", state


def write_state(path: Path, state: dict[str, Any]) -> bool:
    content = json.dumps(state, ensure_ascii=False, separators=(",", ":")) + "\n"
    return write_text_atomically(path, content)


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


def cleanup_stale_sessions(directory: Path, active_session_id: str) -> None:
    """按 24 小时节流以会话为单位惰性清理：绝不误删活跃老会话的锁文件。"""
    marker = directory / ".last-cleanup"
    now = time.time()
    try:
        if marker.exists() and now - marker.stat().st_mtime < CLEANUP_INTERVAL_SECONDS:
            return
        marker.write_text(f"{int(now)}\n", encoding="utf-8")
    except OSError:
        return

    try:
        entries = list(directory.iterdir())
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
        if name.endswith(".lock"):
            sid = name[:-5]
            if sid and sid != active_session_id:
                lock_files[sid] = (entry, mtime)
            continue
        for suffix in SESSION_DATA_SUFFIXES:
            if name.endswith(suffix):
                sid = name[: -len(suffix)]
                if sid and sid != active_session_id:
                    session_data_files[sid].append((entry, mtime))
                break

    # 1. 仅当某会话所有业务文件都超过 30 天未更新时，才整体移除其业务文件。
    removed_sessions: set[str] = set()
    for sid, files in session_data_files.items():
        latest_mtime = max(mtime for _, mtime in files)
        if now - latest_mtime < STALE_STATE_TTL_SECONDS:
            continue
        all_deleted = True
        for file_path, _ in files:
            try:
                file_path.unlink(missing_ok=True)
            except OSError:
                all_deleted = False
        if all_deleted:
            removed_sessions.add(sid)

    # 2. 仅清理已无业务文件的孤儿锁（且必须已过 TTL 并在非阻塞 flock 空闲时移除）。
    for sid, (lock_path, mtime) in lock_files.items():
        if sid in session_data_files and sid not in removed_sessions:
            continue
        if sid in removed_sessions or now - mtime >= STALE_STATE_TTL_SECONDS:
            _try_unlink_idle_lock(lock_path)
