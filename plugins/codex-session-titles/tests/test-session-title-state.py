#!/usr/bin/env python3
"""在隔离的临时 Codex 状态库中验证标题管理状态机。"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import sqlite3
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import closing
from pathlib import Path


ROOT = Path(__file__).resolve().parent
HOOK = ROOT.parent / "hooks" / "session-title.sh"
# RFC 6455 固定值；下方测试用 RFC 示例校验，避免钩子和模拟服务端共用同一个错误常量。
WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


class FakeAppServer:
    """模拟 Codex 后台 app-server 的控制套接字：WebSocket 握手后处理 JSON-RPC。"""

    def __init__(self, socket_path: Path, database: Path, fail_rename: bool = False) -> None:
        self.database = database
        self.fail_rename = fail_rename
        self.calls: list[tuple[str, dict]] = []
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.listener.bind(str(socket_path))
        self.listener.listen(4)
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.listener.close()

    def serve(self) -> None:
        while True:
            try:
                connection, _ = self.listener.accept()
            except OSError:
                return
            with connection:
                try:
                    self.handle(connection)
                except (OSError, EOFError):
                    pass

    @staticmethod
    def recv_exact(connection: socket.socket, size: int) -> bytes:
        data = b""
        while len(data) < size:
            chunk = connection.recv(size - len(data))
            if not chunk:
                raise EOFError
            data += chunk
        return data

    def handle(self, connection: socket.socket) -> None:
        request = b""
        while b"\r\n\r\n" not in request:
            request += connection.recv(4096)
        key = next(
            line.split(b":", 1)[1].strip()
            for line in request.split(b"\r\n")
            if line.lower().startswith(b"sec-websocket-key:")
        )
        accept = base64.b64encode(hashlib.sha1(key + WEBSOCKET_GUID.encode()).digest())
        connection.sendall(
            b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
            b"Connection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n"
        )
        while True:
            first, second = self.recv_exact(connection, 2)
            size = second & 0x7F
            if size == 126:
                size = struct.unpack("!H", self.recv_exact(connection, 2))[0]
            mask = self.recv_exact(connection, 4)
            payload = bytes(
                byte ^ mask[index % 4]
                for index, byte in enumerate(self.recv_exact(connection, size))
            )
            message = json.loads(payload)
            method = message.get("method")
            self.calls.append((method, message.get("params") or {}))
            if "id" not in message:
                continue
            # 先插入一条无关广播，验证客户端只认自己请求的响应。
            self.send(connection, {"method": "remoteControl/status/changed", "params": {}})
            if method == "thread/name/set":
                if self.fail_rename:
                    self.send(connection, {"id": message["id"], "error": {"message": "boom"}})
                    continue
                params = message["params"]
                with closing(sqlite3.connect(self.database)) as db, db:
                    db.execute(
                        "UPDATE threads SET name = ? WHERE id = ?",
                        (params["name"], params["threadId"]),
                    )
            self.send(connection, {"id": message["id"], "result": {}})

    @staticmethod
    def send(connection: socket.socket, message: dict) -> None:
        payload = json.dumps(message).encode()
        connection.sendall(struct.pack("!BB", 0x81, len(payload)) + payload)


class SessionTitleStateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="title-state-")
        self.root = Path(self.temp.name)
        self.home = self.root / "home"
        self.codex_home = self.home / ".codex"
        self.title_dir = self.codex_home / "session-titles"
        self.codex_home.mkdir(parents=True)
        self.title_dir.mkdir()
        self.cwd = self.root / "workspace"
        self.cwd.mkdir()
        self.database = self.codex_home / "state_5.sqlite"
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, archived INTEGER)")

    def tearDown(self) -> None:
        self.temp.cleanup()

    def add_thread(self, session_id: str, name: str | None = None) -> None:
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute(
                "INSERT INTO threads (id, name, archived) VALUES (?, ?, 0)",
                (session_id, name),
            )

    def set_name(self, session_id: str, name: str) -> None:
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("UPDATE threads SET name = ? WHERE id = ?", (name, session_id))

    def get_name(self, session_id: str) -> str | None:
        with closing(sqlite3.connect(self.database)) as db, db:
            row = db.execute("SELECT name FROM threads WHERE id = ?", (session_id,)).fetchone()
        return row[0] if row else None

    def state_path(self, session_id: str) -> Path:
        return self.title_dir / f"{session_id}.state.json"

    def title_path(self, session_id: str) -> Path:
        return self.title_dir / f"{session_id}.txt"

    def read_state(self, session_id: str) -> dict:
        return json.loads(self.state_path(session_id).read_text(encoding="utf-8"))

    def write_title(self, session_id: str, title: str) -> None:
        self.title_path(session_id).write_text(title + "\n", encoding="utf-8")

    def run_hook(
        self,
        event: str,
        session_id: str,
        source: str | None = None,
        cwd: Path | None = None,
    ) -> dict:
        payload = {
            "hook_event_name": event,
            "session_id": session_id,
            "cwd": str(cwd or self.cwd),
        }
        if source is not None:
            payload["source"] = source
        env = os.environ.copy()
        env["HOME"] = str(self.home)
        env["CODEX_HOME"] = str(self.codex_home)
        result = subprocess.run(
            ["bash", str(HOOK)],
            input=json.dumps(payload, ensure_ascii=False),
            text=True,
            capture_output=True,
            env=env,
            check=True,
        )
        return json.loads(result.stdout)

    def test_new_session_waits_for_stable_codex_name_without_title_file(self) -> None:
        session_id = "new-session"
        self.add_thread(session_id)

        start = self.run_hook("SessionStart", session_id, "startup")
        self.assertIn("初始化中：等待 Codex 初始标题稳定", start["hookSpecificOutput"]["additionalContext"])
        self.assertNotIn("<!--", start["hookSpecificOutput"]["additionalContext"])
        self.assertIsNone(self.get_name(session_id), "SessionStart must not race Codex initial naming")

        self.set_name(session_id, "Codex 自动标题")
        self.run_hook("Stop", session_id)
        self.set_name(session_id, "Codex 自动标题 (2)")
        self.run_hook("Stop", session_id)
        self.assertEqual(self.get_name(session_id), "Codex 自动标题 (2)")
        self.assertEqual(self.read_state(session_id)["phase"], "initializing",
                         "a changing app title resets the settling window")

    def test_title_file_takes_over_initial_name_immediately(self) -> None:
        session_id = "new-session-title-file"
        self.add_thread(session_id)
        self.run_hook("SessionStart", session_id, "startup")

        # 标题文件到达即视为明确意图，以当时可见名称为基线直接接管，不再等待稳定
        self.write_title(session_id, "开发中｜会话标题自动化｜接入标题状态机")
        self.set_name(session_id, "Codex 自动标题")
        self.run_hook("Stop", session_id)

        self.assertEqual(self.get_name(session_id), "开发中｜会话标题自动化｜接入标题状态机")
        self.assertFalse(self.title_path(session_id).exists())
        state = self.read_state(session_id)
        self.assertEqual(state["phase"], "managed")
        self.assertEqual(state["last_result"], "updated")

    def test_title_file_before_codex_names_thread_is_applied_and_survives_auto_name(self) -> None:
        # 复现 CLI 真实时序：Agent 写入标题时 Codex 尚未起名，首轮结束后才生成名字
        session_id = "title-before-auto-name"
        self.add_thread(session_id)
        self.run_hook("SessionStart", session_id, "startup")
        self.write_title(session_id, "聊天｜聊聊今天的状态｜轻松回应")
        self.run_hook("PostToolUse", session_id)
        self.assertEqual(self.get_name(session_id), "聊天｜聊聊今天的状态｜轻松回应")
        self.assertTrue(self.read_state(session_id)["auto_name_guard"])

        self.run_hook("Stop", session_id)
        self.set_name(session_id, "记录今日状态")
        self.run_hook("UserPromptSubmit", session_id)

        self.assertEqual(self.get_name(session_id), "聊天｜聊聊今天的状态｜轻松回应")
        state = self.read_state(session_id)
        self.assertEqual(state["phase"], "managed")
        self.assertFalse(state["auto_name_guard"])
        # 守护只生效一次，之后的外部改名仍按原规则保护
        self.set_name(session_id, "用户手动改名")
        self.run_hook("UserPromptSubmit", session_id)
        self.assertEqual(self.get_name(session_id), "用户手动改名")

    def test_auto_name_guard_clears_when_codex_does_not_overwrite(self) -> None:
        session_id = "guard-no-overwrite"
        self.add_thread(session_id)
        self.run_hook("SessionStart", session_id, "startup")
        self.write_title(session_id, "开发中｜会话标题自动化｜接管空名称")
        self.run_hook("PostToolUse", session_id)
        self.run_hook("UserPromptSubmit", session_id)

        self.assertEqual(self.get_name(session_id), "开发中｜会话标题自动化｜接管空名称")
        self.assertFalse(self.read_state(session_id)["auto_name_guard"])

    def test_missing_thread_record_retries_without_losing_title(self) -> None:
        session_id = "late-thread"
        start = self.run_hook("SessionStart", session_id, "startup")
        self.assertIn("初始化中：等待 Codex 初始标题稳定", start["hookSpecificOutput"]["additionalContext"])
        self.write_title(session_id, "摸底｜历史会话标题管理｜等待会话记录建档")

        self.run_hook("Stop", session_id)
        self.assertEqual(self.read_state(session_id)["last_result"], "thread_not_ready")
        self.assertTrue(self.title_path(session_id).exists())

        self.add_thread(session_id)
        self.run_hook("Stop", session_id)
        self.set_name(session_id, "App 首次标题")
        self.run_hook("Stop", session_id)
        self.run_hook("Stop", session_id)
        self.assertEqual(self.get_name(session_id), "摸底｜历史会话标题管理｜等待会话记录建档")
        self.assertFalse(self.title_path(session_id).exists())

    def test_missing_database_is_not_created(self) -> None:
        session_id = "missing-database"
        self.database.unlink()

        result = self.run_hook("SessionStart", session_id, "startup")

        self.assertFalse(self.database.exists(), "只读失败时不得创建空状态库")
        context = result["hookSpecificOutput"]["additionalContext"]
        self.assertIn("读取暂时失败", context)
        self.assertEqual(self.read_state(session_id)["last_result"], "io_error")

    def test_empty_codex_title_uses_projectless_fallback_after_grace(self) -> None:
        session_id = "empty-auto-title"
        self.add_thread(session_id)
        self.run_hook("SessionStart", session_id, "startup")
        for _ in range(3):
            self.run_hook("Stop", session_id)
        self.assertEqual(self.get_name(session_id), "摸底｜新会话")
        self.assertEqual(self.read_state(session_id)["last_result"], "updated")

    def test_resumed_untracked_session_is_adopted_after_new_prompt(self) -> None:
        session_id = "old-session"
        self.add_thread(session_id, "已有会话名称")

        result = self.run_hook("SessionStart", session_id, "resume")
        context = result["hookSpecificOutput"]["additionalContext"]
        self.assertIn("来源未确认", context)
        self.assertFalse(self.state_path(session_id).exists())
        self.assertEqual(self.get_name(session_id), "已有会话名称")
        prompted = self.run_hook("UserPromptSubmit", session_id)
        self.assertIn("历史会话已收到新消息", prompted["hookSpecificOutput"]["additionalContext"])
        self.assertIn("标题文件：", prompted["hookSpecificOutput"]["additionalContext"])
        self.assertEqual(self.read_state(session_id)["phase"], "initializing")
        self.assertEqual(self.get_name(session_id), "已有会话名称")

        self.write_title(session_id, "开发中｜历史会话标题管理｜重新纳入标题更新")
        self.run_hook("Stop", session_id)
        self.run_hook("Stop", session_id)
        self.assertEqual(self.get_name(session_id), "开发中｜历史会话标题管理｜重新纳入标题更新")
        self.assertFalse(self.title_path(session_id).exists())

    def test_legacy_applied_baseline_migrates_only_when_name_matches(self) -> None:
        managed_id = "legacy-managed"
        self.add_thread(managed_id, "旧钩子标题")
        (self.title_dir / f"{managed_id}.applied").write_text("旧钩子标题\n", encoding="utf-8")
        managed = self.run_hook("SessionStart", managed_id, "resume")
        self.assertIn("标题文件：", managed["hookSpecificOutput"]["additionalContext"])
        self.assertEqual(self.read_state(managed_id)["phase"], "managed")

        changed_id = "legacy-name-conflict"
        self.add_thread(changed_id, "Codex 新名称")
        (self.title_dir / f"{changed_id}.applied").write_text("旧钩子标题\n", encoding="utf-8")
        unconfirmed = self.run_hook("SessionStart", changed_id, "resume")
        self.assertIn("来源未确认", unconfirmed["hookSpecificOutput"]["additionalContext"])
        self.assertFalse(self.state_path(changed_id).exists())
        self.assertEqual(self.get_name(changed_id), "Codex 新名称")

        prompted = self.run_hook("UserPromptSubmit", changed_id)
        self.assertIn("历史会话已收到新消息", prompted["hookSpecificOutput"]["additionalContext"])
        self.assertEqual(self.read_state(changed_id)["phase"], "initializing")
        self.assertEqual(self.get_name(changed_id), "Codex 新名称")

    def test_name_change_after_adoption_is_not_called_manual_but_never_overwritten(self) -> None:
        session_id = "renamed-session"
        self.add_thread(session_id, "App 初始标题")
        self.run_hook("SessionStart", session_id, "startup")
        self.write_title(session_id, "方案｜会话标题自动化｜设计三段标题格式")
        self.run_hook("Stop", session_id)
        self.assertEqual(self.get_name(session_id), "方案｜会话标题自动化｜设计三段标题格式")

        self.set_name(session_id, "外部改名")
        self.write_title(session_id, "测试｜会话标题自动化｜验证不覆盖外部名称")
        result = self.run_hook("Stop", session_id)
        self.assertEqual(self.get_name(session_id), "外部改名")
        self.assertEqual(self.read_state(session_id)["phase"], "source_unconfirmed")
        self.assertEqual(self.read_state(session_id)["last_result"], "name_conflict")
        self.assertTrue(self.title_path(session_id).exists(), "conflicting title is retained for review")
        self.assertNotIn("用户管理", result.get("systemMessage", ""))
        prompted = self.run_hook("UserPromptSubmit", session_id)
        self.assertIn("来源未确认", prompted["hookSpecificOutput"]["additionalContext"])
        self.assertNotIn("标题文件：", prompted["hookSpecificOutput"]["additionalContext"])
        self.assertEqual(self.get_name(session_id), "外部改名")

    def test_user_prompt_compensates_pending_title_and_preserves_external_rename(self) -> None:
        session_id = "prompt-compensation"
        self.add_thread(session_id, "App 初始标题")
        self.run_hook("SessionStart", session_id, "startup")
        self.run_hook("Stop", session_id)
        self.assertEqual(self.read_state(session_id)["phase"], "managed")

        desired = "修复｜会话标题自动化｜补偿未执行的停止钩子"
        self.write_title(session_id, desired)
        compensated = self.run_hook("UserPromptSubmit", session_id)

        self.assertEqual(self.get_name(session_id), desired)
        self.assertFalse(self.title_path(session_id).exists())
        self.assertIn(
            f"当前会话名：{desired}",
            compensated["hookSpecificOutput"]["additionalContext"],
        )

        self.set_name(session_id, "外部改名")
        self.write_title(session_id, "测试｜会话标题自动化｜不得覆盖外部名称")
        conflicted = self.run_hook("UserPromptSubmit", session_id)

        self.assertEqual(self.get_name(session_id), "外部改名")
        self.assertTrue(self.title_path(session_id).exists())
        self.assertEqual(self.read_state(session_id)["phase"], "source_unconfirmed")
        self.assertIn("来源未确认", conflicted["hookSpecificOutput"]["additionalContext"])

    def test_invalid_title_is_retained_until_corrected(self) -> None:
        session_id = "invalid-sidecar-title"
        self.add_thread(session_id, "App 初始标题")
        self.run_hook("SessionStart", session_id, "startup")
        self.write_title(session_id, "超长非法状态描述句子｜会话标题自动化｜超出护栏")
        self.run_hook("Stop", session_id)
        self.assertEqual(self.get_name(session_id), "App 初始标题")
        self.assertEqual(self.read_state(session_id)["last_result"], "invalid_title")
        self.assertTrue(self.title_path(session_id).exists())

    def test_chinese_context_lists_statuses_and_reports_rejected_title(self) -> None:
        session_id = "chat-invalid-status"
        self.add_thread(session_id)
        start = self.run_hook("SessionStart", session_id, "startup")
        context = start["hookSpecificOutput"]["additionalContext"]
        self.assertIn("状态优先从聊天、摸底、方案", context)
        self.assertIn("生产发布中", context)
        self.assertIn("即使本轮只是聊天", context)

        # 含非法标点的状态词会被拦截并反馈「未生效」
        self.write_title(session_id, "进行中！｜聊聊身体近况｜已收到近况")
        self.set_name(session_id, "记录近期身体状况")
        self.run_hook("PostToolUse", session_id)
        self.assertEqual(self.read_state(session_id)["last_result"], "invalid_title")
        prompt = self.run_hook("UserPromptSubmit", session_id)
        self.assertIn("未生效", prompt["hookSpecificOutput"]["additionalContext"])

        self.write_title(session_id, "聊天｜聊聊身体近况｜已收到近况")
        self.run_hook("PostToolUse", session_id)
        self.assertEqual(self.get_name(session_id), "聊天｜聊聊身体近况｜已收到近况")
        after = self.run_hook("UserPromptSubmit", session_id)
        self.assertNotIn("未生效", after["hookSpecificOutput"]["additionalContext"])

    def test_flexible_statuses_and_strict_mode_config(self) -> None:
        # 1. 默认灵活模式支持「审查中」「生产发布中」「生产验收中」且进入交付态自动锁定中间段
        flex_sid = "codex-flex-status"
        self.add_thread(flex_sid, "初始自动标题")
        self.run_hook("SessionStart", flex_sid, "startup")
        self.write_title(flex_sid, "生产发布中｜发布成本票二期｜滚动重启 K3s")
        self.run_hook("PostToolUse", flex_sid)
        self.assertEqual(self.get_name(flex_sid), "生产发布中｜发布成本票二期｜滚动重启 K3s")

        self.write_title(flex_sid, "生产验收中｜试图改写中间段｜线上接口核验")
        self.run_hook("PostToolUse", flex_sid)
        self.assertEqual(self.get_name(flex_sid), "生产验收中｜发布成本票二期｜线上接口核验")

        # 2. strict 模式拒绝未配置灵活词，但放行 customStatuses
        config_file = self.title_dir / "config.json"
        config_file.write_text(
            json.dumps(
                {"language": "zh", "statusMode": "strict", "customStatuses": ["审查中"]},
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        strict_sid = "codex-strict-status"
        self.add_thread(strict_sid, "严格模式初始名")
        self.run_hook("SessionStart", strict_sid, "startup")
        self.write_title(strict_sid, "生产发布中｜严格模式拒绝｜测试")
        self.run_hook("Stop", strict_sid)
        self.assertEqual(self.get_name(strict_sid), "严格模式初始名")
        self.assertEqual(self.read_state(strict_sid)["last_result"], "invalid_title")

        self.write_title(strict_sid, "审查中｜严格模式自定义放行｜代码复核")
        self.run_hook("Stop", strict_sid)
        self.assertEqual(self.get_name(strict_sid), "审查中｜严格模式自定义放行｜代码复核")

        # 3. 英文 customStatuses 大小写归一化与 JS 端一致
        config_file.write_text(
            json.dumps(
                {"language": "en", "statusMode": "strict", "customStatuses": ["Prod Deploy"]},
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        en_sid = "codex-en-custom-case"
        self.add_thread(en_sid, "Initial title")
        self.run_hook("SessionStart", en_sid, "startup")
        self.write_title(en_sid, "prod deploy | Billing v2 | Rollout")
        self.run_hook("Stop", en_sid)
        self.assertEqual(self.get_name(en_sid), "Prod Deploy | Billing v2 | Rollout")

    def test_database_write_failure_keeps_title_for_retry(self) -> None:
        session_id = "retry-session"
        self.add_thread(session_id, "App 初始标题")
        self.run_hook("SessionStart", session_id, "startup")
        self.write_title(session_id, "测试｜会话标题自动化｜暂时写入失败")
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute(
                "CREATE TRIGGER fail_title_update BEFORE UPDATE OF name ON threads "
                "BEGIN SELECT RAISE(ABORT, 'simulated database write failure'); END"
            )

        self.run_hook("Stop", session_id)
        state = self.read_state(session_id)
        self.assertEqual(state["last_result"], "io_error")
        self.assertEqual(state["phase"], "retryable_error")
        self.assertIsNotNone(state.get("pending_update"))
        self.assertTrue(self.title_path(session_id).exists())
        self.assertEqual(self.get_name(session_id), "App 初始标题")

        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("DROP TRIGGER fail_title_update")
        self.run_hook("Stop", session_id)
        self.assertEqual(self.get_name(session_id), "测试｜会话标题自动化｜暂时写入失败")
        self.assertFalse(self.title_path(session_id).exists())
        self.assertIsNone(self.read_state(session_id).get("pending_update"))

    def test_worktree_session_uses_plain_three_part_title(self) -> None:
        repo = self.root / "repo"
        worktree = self.root / "worktree"
        repo.mkdir()
        subprocess.run(["git", "init", "-q", "-b", "main", str(repo)], check=True)
        subprocess.run(
            ["git", "-C", str(repo), "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
             "commit", "--allow-empty", "-q", "-m", "base"],
            check=True,
        )
        subprocess.run(
            ["git", "-C", str(repo), "worktree", "add", "-q", "-b", "feature-title", str(worktree), "main"],
            check=True,
        )
        session_id = "worktree-session"
        self.add_thread(session_id, "Codex 自动标题")
        self.run_hook("SessionStart", session_id, "startup", worktree)
        # 旧版遗留的前缀写法也能解析，但应用后只保留三段
        self.write_title(session_id, "[工作树] 开发中｜会话标题自动化｜工作树标题同步")
        self.run_hook("Stop", session_id, cwd=worktree)
        self.assertEqual(self.get_name(session_id), "开发中｜会话标题自动化｜工作树标题同步")

    def test_requested_title_requires_three_nonempty_parts(self) -> None:
        session_id = "three-part-title"
        self.add_thread(session_id, "App 初始标题")
        self.run_hook("SessionStart", session_id, "startup")

        self.write_title(session_id, "开发中｜只写了当前进展")
        self.run_hook("Stop", session_id)
        self.assertEqual(self.get_name(session_id), "App 初始标题")
        self.assertTrue(self.title_path(session_id).exists())

        self.write_title(session_id, "开发中｜会话标题自动化｜保留最初需求名称")
        self.run_hook("Stop", session_id)
        self.assertEqual(
            self.get_name(session_id),
            "开发中｜会话标题自动化｜保留最初需求名称",
        )
        self.assertFalse(self.title_path(session_id).exists())

    def start_fake_app_server(self, fail_rename: bool = False) -> FakeAppServer:
        # Unix 套接字路径有长度上限，实际文件放在短路径，再像 Codex 一样用符号链接指过去。
        socket_dir = Path(tempfile.mkdtemp(prefix="ast-", dir="/tmp"))
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", str(socket_dir)], check=False))
        socket_path = socket_dir / "control.sock"
        server = FakeAppServer(socket_path, self.database, fail_rename)
        self.addCleanup(server.close)
        control_dir = self.codex_home / "app-server-control"
        control_dir.mkdir()
        (control_dir / "app-server-control.sock").symlink_to(socket_path)
        return server

    def test_websocket_guid_matches_rfc_example(self) -> None:
        accept = base64.b64encode(
            hashlib.sha1(("dGhlIHNhbXBsZSBub25jZQ==" + WEBSOCKET_GUID).encode()).digest()
        )
        self.assertEqual(accept, b"s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")

    def test_running_app_server_receives_rename_so_open_cli_refreshes(self) -> None:
        session_id = "daemon-session"
        self.add_thread(session_id, "Codex 自动标题")
        server = self.start_fake_app_server()
        self.run_hook("SessionStart", session_id, "startup")

        self.write_title(session_id, "开发中｜会话标题自动化｜同步打开的终端窗口")
        self.run_hook("PostToolUse", session_id)

        self.assertIn(
            ("thread/name/set", {
                "threadId": session_id,
                "name": "开发中｜会话标题自动化｜同步打开的终端窗口",
            }),
            server.calls,
        )
        self.assertEqual(server.calls[0][0], "initialize")
        self.assertEqual(self.get_name(session_id), "开发中｜会话标题自动化｜同步打开的终端窗口")
        self.assertFalse(self.title_path(session_id).exists())
        self.assertEqual(self.read_state(session_id)["last_result"], "updated")

    def test_app_server_error_falls_back_to_database(self) -> None:
        session_id = "daemon-error-session"
        self.add_thread(session_id, "Codex 自动标题")
        server = self.start_fake_app_server(fail_rename=True)
        self.run_hook("SessionStart", session_id, "startup")

        self.write_title(session_id, "修复｜会话标题自动化｜服务端失败时兜底")
        self.run_hook("Stop", session_id)

        self.assertIn("thread/name/set", [method for method, _ in server.calls])
        self.assertEqual(self.get_name(session_id), "修复｜会话标题自动化｜服务端失败时兜底")
        self.assertFalse(self.title_path(session_id).exists())

    def test_trailing_space_in_db_and_truncation_never_deadlocks_cas(self) -> None:
        # 复现真实会话 01a2112f：数据库存了截断带尾空格的 60 字符名，不能触发 name_conflict 死锁
        session_id = "trailing-space-cas"
        db_name_with_trailing_space = (
            "待确认｜测试生产企业群关联不一致并迁移 V67 至 V69 后推送 dev｜迁移和主线合并已核实，等待确认生产流水线第 "
        )
        self.add_thread(session_id, db_name_with_trailing_space)
        self.title_dir.mkdir(parents=True, exist_ok=True)
        state_file = self.title_dir / f"{session_id}.state.json"
        state_file.write_text(
            json.dumps(
                {
                    "version": 1,
                    "session_id": session_id,
                    "phase": "managed",
                    "origin": "startup",
                    "candidate_name": db_name_with_trailing_space.strip(),
                    "initial_observations": 0,
                    "empty_stop_count": 0,
                    "last_applied_name": db_name_with_trailing_space.strip(),
                    "segment_protection_active": True,
                    "locked_segments": ["initial_request"],
                    "initial_takeover_pending": False,
                    "auto_name_guard": False,
                    "pending_update": None,
                    "last_result": "updated",
                    "last_error": None,
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        self.write_title(
            session_id,
            "已完成｜测试生产企业群关联不一致并迁移 V67 至 V69 后推送 dev｜已完成现有证据验收，剩余真实场景待补",
        )

        self.run_hook("Stop", session_id)

        state = self.read_state(session_id)
        self.assertEqual(state["last_result"], "updated")
        applied = self.get_name(session_id)
        self.assertTrue(applied.startswith("已完成｜"))
        self.assertLessEqual(len(applied), 60)
        self.assertEqual(applied, applied.rstrip())

    def test_status_alias_normalized_and_exec_skipped(self) -> None:
        session_id = "alias-status"
        self.add_thread(session_id, "App 初始标题")
        self.run_hook("SessionStart", session_id, "startup")

        self.write_title(session_id, "测试中｜会话标题自动化｜同义状态词归一化")
        self.run_hook("PostToolUse", session_id)
        self.assertEqual(self.get_name(session_id), "测试｜会话标题自动化｜同义状态词归一化")

        # 无头 exec 会话应直接跳过，不创建状态文件
        exec_id = "headless-exec-session"
        exec_out = self.run_hook("SessionStart", exec_id, "exec")
        self.assertEqual(exec_out, {})
        self.assertFalse((self.title_dir / f"{exec_id}.state.json").exists())

    def test_stale_and_empty_state_files_cleaned_lazily(self) -> None:
        self.title_dir.mkdir(parents=True, exist_ok=True)
        old_state = self.title_dir / "old-session.state.json"
        old_state.write_text('{"version":1,"session_id":"old-session"}\n', encoding="utf-8")
        old_mtime = time.time() - 35 * 24 * 60 * 60
        os.utime(old_state, (old_mtime, old_mtime))

        empty_state = self.title_dir / "empty-init.state.json"
        empty_state.write_text(
            '{"version":1,"session_id":"empty-init","phase":"initializing","last_applied_name":null}\n',
            encoding="utf-8",
        )
        empty_mtime = time.time() - 10 * 24 * 60 * 60
        os.utime(empty_state, (empty_mtime, empty_mtime))

        config_file = self.title_dir / "config.json"
        config_file.write_text('{"language":"zh"}\n', encoding="utf-8")
        os.utime(config_file, (old_mtime, old_mtime))

        # 活跃老会话：锁文件 mtime 35 天前，但 state.json 是今天，绝不能删掉它的锁文件
        active_old_state = self.title_dir / "active-old.state.json"
        active_old_lock = self.title_dir / ".active-old.lock"
        active_old_state.write_text('{"version":1,"session_id":"active-old"}\n', encoding="utf-8")
        active_old_lock.write_text("", encoding="utf-8")
        os.utime(active_old_lock, (old_mtime, old_mtime))

        active_id = "fresh-session"
        self.add_thread(active_id, "新会话")
        self.run_hook("SessionStart", active_id, "startup")

        self.assertFalse(old_state.exists())
        self.assertFalse(empty_state.exists())
        self.assertTrue(config_file.exists())
        self.assertTrue(active_old_state.exists())
        self.assertTrue(active_old_lock.exists())
        self.assertTrue((self.title_dir / f"{active_id}.state.json").exists())

    def test_middle_refines_within_five_turns_and_locks_on_implementation_or_turn_five(self) -> None:
        # 1. 摸底阶段允许收窄中间段，进入「开发中」自动锁定，之后再写新中间段被忽略
        sid_impl = "codex-impl-lock"
        self.add_thread(sid_impl, "Codex 自动起名")
        self.run_hook("SessionStart", sid_impl, "startup")
        self.run_hook("UserPromptSubmit", sid_impl)
        self.write_title(sid_impl, "摸底｜初版需求摸底｜梳理目录")
        self.run_hook("Stop", sid_impl)
        self.assertEqual(self.get_name(sid_impl), "摸底｜初版需求摸底｜梳理目录")
        self.assertNotIn("initial_request", self.read_state(sid_impl)["locked_segments"])

        self.run_hook("UserPromptSubmit", sid_impl)
        self.write_title(sid_impl, "开发中｜核心改动 5 轮定型｜改造钩子")
        self.run_hook("Stop", sid_impl)
        self.assertEqual(self.get_name(sid_impl), "开发中｜核心改动 5 轮定型｜改造钩子")
        self.assertIn("initial_request", self.read_state(sid_impl)["locked_segments"])

        self.run_hook("UserPromptSubmit", sid_impl)
        self.write_title(sid_impl, "测试｜试图漂移成测试名｜跑测试")
        self.run_hook("Stop", sid_impl)
        self.assertEqual(self.get_name(sid_impl), "测试｜核心改动 5 轮定型｜跑测试")

        # 2. 一直停在方案讨论阶段，满 5 轮自动锁定，第 6 轮试图改写被忽略
        sid_turn = "codex-turn-lock"
        self.add_thread(sid_turn, "Codex 自动起名")
        self.run_hook("SessionStart", sid_turn, "startup")
        for turn in range(1, 6):
            self.run_hook("UserPromptSubmit", sid_turn)
            self.write_title(sid_turn, f"方案｜讨论第{turn}版核心改动｜细化步骤{turn}")
            self.run_hook("Stop", sid_turn)
        self.assertEqual(self.get_name(sid_turn), "方案｜讨论第5版核心改动｜细化步骤5")
        self.assertIn("initial_request", self.read_state(sid_turn)["locked_segments"])

        self.run_hook("UserPromptSubmit", sid_turn)
        self.write_title(sid_turn, "待确认｜第6轮试图改写｜等拍板")
        self.run_hook("Stop", sid_turn)
        self.assertEqual(self.get_name(sid_turn), "待确认｜讨论第5版核心改动｜等拍板")

        # 3. 第 5 轮遗留的 .txt 在第 6 轮 UserPromptSubmit 补偿同步时，不能吞掉第 5 轮定型中间段
        sid_comp = "codex-turn5-comp"
        self.add_thread(sid_comp, "Codex 自动起名")
        self.run_hook("SessionStart", sid_comp, "startup")
        for turn in range(1, 5):
            self.run_hook("UserPromptSubmit", sid_comp)
            self.write_title(sid_comp, f"方案｜第{turn}轮讨论｜步骤{turn}")
            self.run_hook("Stop", sid_comp)
        # 第 5 轮发消息并写了 .txt，但假设 Stop 漏跑，留到第 6 轮 UserPromptSubmit 补偿
        self.run_hook("UserPromptSubmit", sid_comp)
        self.write_title(sid_comp, "方案｜第5轮最终定型｜确认方案")
        self.run_hook("UserPromptSubmit", sid_comp)
        self.assertEqual(self.get_name(sid_comp), "方案｜第5轮最终定型｜确认方案")
        self.assertIn("initial_request", self.read_state(sid_comp)["locked_segments"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
