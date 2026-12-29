"""Claude Code 会话标题纯规则模块：状态词校验与归一化、标题解析、首条需求提取与提示文案。"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any


DEFAULT_LANGUAGE = "zh"
VALID_STATUSES = {
    "zh": {
        "聊天",
        "摸底",
        "方案",
        "开发中",
        "测试",
        "修复",
        "待确认",
        "已完成",
        "搁置",
    },
    "en": {
        "Chatting",
        "Scoping",
        "Planning",
        "Building",
        "Testing",
        "Fixing",
        "Awaiting confirmation",
        "Completed",
        "Paused",
    },
}
# 仅做零歧义词形变体归一化（如「测试中」→「测试」），绝不映射有歧义的「进行中」「处理中」等词。
STATUS_ALIASES = {
    "zh": {
        "聊天中": "聊天",
        "摸底中": "摸底",
        "方案中": "方案",
        "开发": "开发中",
        "测试中": "测试",
        "修复中": "修复",
        "待确认中": "待确认",
        "等待确认": "待确认",
        "完成": "已完成",
        "已完结": "已完成",
        "搁置中": "搁置",
    },
    "en": {
        "chat": "Chatting",
        "scope": "Scoping",
        "plan": "Planning",
        "build": "Building",
        "test": "Testing",
        "fix": "Fixing",
        "waiting for confirmation": "Awaiting confirmation",
        "done": "Completed",
        "complete": "Completed",
        "finished": "Completed",
        "pause": "Paused",
    },
}
TITLE_SEPARATORS = {"zh": "｜", "en": " | "}
INITIAL_STATUSES = {"zh": "摸底", "en": "Scoping"}
INITIAL_PROGRESS = {"zh": "分析首条请求", "en": "Reviewing first request"}
GENERIC_INITIAL_REQUEST = {"zh": "处理首条请求", "en": "Handle first request"}
PART_NAMES = {
    "zh": ("状态", "初始需求", "当前进展"),
    "en": ("status", "initial request", "current progress"),
}
MAX_TITLE_LENGTH = 100
SUMMARY_LOCK_MAX_TURNS = 5
IMPLEMENTATION_STATUSES = {
    "zh": frozenset({"开发中", "测试", "修复", "已完成"}),
    "en": frozenset({"Building", "Testing", "Fixing", "Completed"}),
}
DEFAULT_STATUS_MODE = "flexible"
STATUS_MODES = frozenset({"flexible", "strict"})
RECOMMENDED_FLEXIBLE_STATUSES = {
    "zh": frozenset(
        {
            "调研",
            "排查",
            "审查中",
            "测试发版中",
            "测试验收中",
            "待发布",
            "生产发布中",
            "生产验收中",
            "运维中",
            "运行中",
            "受阻",
        }
    ),
    "en": frozenset(
        {
            "Researching",
            "Investigating",
            "Reviewing",
            "Staging deploy",
            "Prod deploy",
            "Prod QA",
            "Operating",
            "Blocked",
        }
    ),
}
PRE_IMPLEMENTATION_STATUSES = {
    "zh": frozenset({"聊天", "摸底", "调研", "排查", "方案", "待确认", "搁置"}),
    "en": frozenset(
        {
            "Chatting",
            "Scoping",
            "Researching",
            "Investigating",
            "Planning",
            "Awaiting confirmation",
            "Paused",
        }
    ),
}
ZH_PRE_IMPL_PATTERN = re.compile(
    r"(?:聊天|闲聊|问答|咨询|摸底|调研|排查|方案|规划|讨论|待确认|待拍板|待审批|待评审|确认中|搁置|暂缓)"
)
ZH_STRONG_IMPL_PATTERN = re.compile(
    r"(?:开发中|修复中|实施中|审查中|发布中|发版中|部署中|验收中|上线中|已完成)"
)
EN_PRE_IMPL_PATTERN = re.compile(
    r"\b(?:chat(?:ting)?|scop(?:e|ing)|research(?:ing)?|investigat(?:e|ing|ion)|"
    r"plan(?:ning)?|paus(?:e|ed|ing)|hold(?:ing)?|"
    r"(?:await(?:ing)?|wait(?:ing)?|pending|need(?:ing)?)\s+confirm\w*|confirming)\b",
    re.IGNORECASE,
)
STATUS_FORBIDDEN_PUNCT = re.compile(
    r"[，。；：！？、,.!?;:()（）\[\]【】{}<>《》\"'`~@#$%^&*+=\\/|｜]"
)
ZH_FLEX_STATUS_ALLOWED = re.compile(r"^[\u3400-\u9fffA-Za-z0-9-]+$")
EN_FLEX_STATUS_ALLOWED = re.compile(r"^[A-Za-z][A-Za-z0-9 -]*$")
URL_OR_FILE_EXT_PATTERN = re.compile(r"(?:https?://|file://|~/|\.[a-z0-9]{1,5}\b)", re.IGNORECASE)
ERROR_STATUS_PATTERN = re.compile(
    r"^(?:(?:type|syntax|reference|range)?error|exception|fatal|panic)\s*:|"
    r"^traceback\s*\(|^uncaught\s+\w*error\b|^invalid\s+[a-z0-9_-]+\s+name\b|^failed\s+to\s+",
    re.IGNORECASE,
)
GENERIC_SUMMARIES = {
    "zh": frozenset(
        {"当前任务", "新会话", "任务", "问题", "方案", "项目", "会话", "标题", "工作", "需求", "处理首条请求"}
    ),
    "en": frozenset(
        {"current task", "new session", "task", "issue", "problem", "work", "project", "session", "title", "handle first request"}
    ),
}
INITIAL_REQUEST_LIMITS = {"zh": 28, "en": 44}

CONTROL_CHARACTER_PATTERN = re.compile(r"[\x00-\x1f\x7f]")
# 旧版曾给工作树会话加前缀；解析时仍去掉，兼容已有标题。
WORKTREE_PREFIX_PATTERN = re.compile(r"^(?:(?:\[工作树\]|\[worktree\])\s*)+")
# 桌面端会在用户原话前插入系统提醒块，取首行前先去掉，避免误判为标签或私有路径。
LEADING_SYSTEM_REMINDER_PATTERN = re.compile(
    r"^(?:\s*<system-reminder>.*?</system-reminder>)+\s*", re.DOTALL
)
LEADING_SESSION_MENTION_PATTERN = re.compile(r"^(?:@\[[^\]]+\]\s*)+")
UUID_PREFIX_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b",
    re.IGNORECASE,
)
MARKDOWN_PREFIX_PATTERN = re.compile(r"^(?:#{1,6}|[-*>])\s*")
CJK_CHARACTER_PATTERN = re.compile(r"[぀-ヿ㐀-䶿一-鿿가-힯]")
SENSITIVE_PROMPT_PATTERN = re.compile(
    r"(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|"
    r"secret|authorization\s*:|bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|"
    r"密码|密钥|令牌|-----BEGIN [A-Z ]+PRIVATE KEY-----)",
    re.IGNORECASE,
)
PRIVATE_LOCATION_PATTERN = re.compile(
    r"(?:https?://|/Users/|/home/|[A-Za-z]:\\)", re.IGNORECASE
)


def strip_worktree_prefix(value: str) -> str:
    return WORKTREE_PREFIX_PATTERN.sub("", value).strip()


def normalize_status(
    value: str,
    language: str,
    custom_statuses: tuple[str, ...] = (),
) -> str:
    cleaned = value.strip()
    if cleaned in VALID_STATUSES[language]:
        return cleaned
    key = cleaned.casefold() if language == "en" else cleaned
    aliased = STATUS_ALIASES.get(language, {}).get(key)
    if aliased is not None:
        return aliased
    if custom_statuses:
        if language == "en":
            for item in custom_statuses:
                if item.casefold() == key:
                    return item
        elif cleaned in custom_statuses:
            return cleaned
    return cleaned


def normalize_custom_statuses(values: Any) -> tuple[str, ...]:
    if not isinstance(values, (list, tuple, set)):
        return ()
    seen: set[str] = set()
    output: list[str] = []
    for item in values:
        if not isinstance(item, str):
            continue
        cleaned = re.sub(r"\s+", " ", item).strip()
        if not cleaned or "｜" in cleaned or "|" in cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        output.append(cleaned)
    return tuple(output)


def is_valid_flexible_status(value: str, language: str) -> bool:
    cleaned = re.sub(r"\s+", " ", value).strip()
    if not cleaned or "｜" in cleaned or "|" in cleaned:
        return False
    if (
        STATUS_FORBIDDEN_PUNCT.search(cleaned)
        or URL_OR_FILE_EXT_PATTERN.search(cleaned)
        or SENSITIVE_PROMPT_PATTERN.search(cleaned)
        or ERROR_STATUS_PATTERN.search(cleaned)
    ):
        return False
    if language == "en":
        if CJK_CHARACTER_PATTERN.search(cleaned) or not EN_FLEX_STATUS_ALLOWED.fullmatch(cleaned):
            return False
        words = [part for part in cleaned.split(" ") if part]
        byte_len = len(cleaned.encode("utf-8"))
        return 1 <= len(words) <= 3 and 2 <= byte_len <= 24
    if not ZH_FLEX_STATUS_ALLOWED.fullmatch(cleaned) or re.search(r"[的了吗呢吧啊呀]$", cleaned):
        return False
    cjk_count = sum(1 for ch in cleaned if "\u3400" <= ch <= "\u9fff")
    byte_len = len(cleaned.encode("utf-8"))
    return cjk_count >= 2 and 2 <= len(cleaned) <= 8 and byte_len <= 18


def is_valid_status(
    value: str,
    language: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> bool:
    cleaned = normalize_status(value, language, custom_statuses=custom_statuses)
    if not cleaned:
        return False
    if cleaned in VALID_STATUSES[language]:
        return True
    if custom_statuses and cleaned in custom_statuses:
        return True
    if status_mode == "strict":
        return False
    return is_valid_flexible_status(cleaned, language)


def is_known_auto_status(
    value: str,
    language: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> bool:
    """判断无基线标题的状态段是否属于已知自动状态（区分 AI 常用/配置状态与用户手写状态）。"""
    cleaned = normalize_status(value, language, custom_statuses=custom_statuses)
    if not cleaned:
        return False
    if cleaned in VALID_STATUSES[language]:
        return True
    if custom_statuses and cleaned in custom_statuses:
        return True
    if status_mode == "strict":
        return False
    rec = RECOMMENDED_FLEXIBLE_STATUSES.get(language, frozenset())
    if language == "en":
        return any(item.casefold() == cleaned.casefold() for item in rec)
    return cleaned in rec


def is_pre_implementation_status(status: str, language: str) -> bool:
    canonical = normalize_status(status, language)
    if not canonical:
        return True
    pre = PRE_IMPLEMENTATION_STATUSES.get(language, PRE_IMPLEMENTATION_STATUSES["zh"])
    if language == "en":
        if any(item.casefold() == canonical.casefold() for item in pre):
            return True
        return bool(EN_PRE_IMPL_PATTERN.search(canonical))
    if canonical in pre:
        return True
    if ZH_STRONG_IMPL_PATTERN.search(canonical):
        return False
    return bool(ZH_PRE_IMPL_PATTERN.search(canonical))


def parse_title(value: str, language: str) -> list[str] | None:
    """解析可见标题，保留状态段原文（允许用户手动输入白名单外状态词）。"""
    if CONTROL_CHARACTER_PATTERN.search(value):
        return None
    cleaned = value.strip()
    core = strip_worktree_prefix(cleaned)
    parts = [part.strip() for part in core.split(TITLE_SEPARATORS[language])]
    if len(parts) != 3 or any(not part for part in parts) or len(core) > MAX_TITLE_LENGTH:
        return None
    return parts


def parse_requested_title(
    value: str,
    language: str,
    custom_statuses: tuple[str, ...] = (),
) -> list[str] | None:
    """解析模型写入的请求标题，并在单一入口统一执行零歧义状态与自定义词大小写归一化。"""
    parts = parse_title(value, language)
    if parts is None:
        return None
    normalized = parts.copy()
    normalized[0] = normalize_status(normalized[0], language, custom_statuses=custom_statuses)
    return normalized


def format_title(parts: list[str], language: str) -> str:
    return TITLE_SEPARATORS[language].join(parts)


def valid_parts(value: Any, language: str) -> bool:
    return (
        isinstance(value, list)
        and len(value) == 3
        and all(isinstance(part, str) and part.strip() for part in value)
        and len(TITLE_SEPARATORS[language].join(value)) <= MAX_TITLE_LENGTH
    )


def should_auto_lock_middle(
    status: str,
    middle: str,
    turn_count: int,
    language: str,
) -> bool:
    """实施/交付阶段（非前期探索/等待态且非泛泛占位词）提前定型锁定，或满 5 轮硬上限兜底锁定。"""
    text = middle.strip()
    if not text:
        return False
    canonical_status = normalize_status(status, language)
    generic = GENERIC_SUMMARIES.get(language, GENERIC_SUMMARIES["zh"])
    is_generic = (text.casefold() if language == "en" else text) in generic
    if canonical_status and not is_pre_implementation_status(canonical_status, language) and not is_generic:
        return True
    return turn_count >= SUMMARY_LOCK_MAX_TURNS


def extract_initial_request(prompt_value: Any, language: str) -> str:
    fallback = GENERIC_INITIAL_REQUEST[language]
    if not isinstance(prompt_value, str):
        return fallback
    prompt_value = LEADING_SYSTEM_REMINDER_PATTERN.sub("", prompt_value)
    if (
        "<pasted_content" in prompt_value
        or SENSITIVE_PROMPT_PATTERN.search(prompt_value)
        or PRIVATE_LOCATION_PATTERN.search(prompt_value)
    ):
        return fallback

    line = next((item.strip() for item in prompt_value.splitlines() if item.strip()), "")
    if not line or line.startswith("<") or "```" in line:
        return fallback
    line = LEADING_SESSION_MENTION_PATTERN.sub("", line).strip()
    if not line or UUID_PREFIX_PATTERN.match(line):
        return fallback
    line = MARKDOWN_PREFIX_PATTERN.sub("", line)
    line = line.replace("｜", " ").replace("|", " ")
    line = CONTROL_CHARACTER_PATTERN.sub(" ", line)
    line = re.sub(r"\s+", " ", line).strip(" \t\"'`“”‘’。.!！?？:：;；")
    if language == "zh":
        line = re.sub(r"^(?:请帮我|麻烦帮我|帮我|我需要|我想要|请)\s*", "", line)
    elif CJK_CHARACTER_PATTERN.search(line):
        # 英文标题不混入中日韩原文，先用通用描述，由 Agent 按任务改写中间段
        return fallback
    else:
        line = re.sub(
            r"^(?:please\s+|could you\s+|can you\s+|i need you to\s+|i want you to\s+)",
            "",
            line,
            flags=re.IGNORECASE,
        )
    if line.casefold() in {"继续", "开始", "continue", "go", "start"}:
        return fallback
    limit = INITIAL_REQUEST_LIMITS[language]
    if len(line) > limit:
        line = line[: limit - 1].rstrip() + "…"
    return line if len(line) >= 2 else fallback


def locked_part_context(state: dict[str, Any], language: str) -> str:
    effective = state.get("effective_parts")
    locked_items = []
    for index, locked in enumerate(state["locked_parts"]):
        if not locked:
            continue
        label = PART_NAMES[language][index]
        value = (
            effective[index]
            if isinstance(effective, list) and len(effective) == 3 and effective[index]
            else ""
        )
        if value:
            if language == "en":
                locked_items.append(f'{label} (keep "{value}")')
            else:
                locked_items.append(f"{label}（保持「{value}」）")
        else:
            locked_items.append(label)
    if not locked_items:
        return "No parts are locked yet. " if language == "en" else "暂无锁定字段。"
    if language == "en":
        return "Locked parts: " + ", ".join(locked_items) + ". "
    return "已锁定字段：" + "、".join(locked_items) + "。"


def writing_guidance(
    title_file: Path,
    language: str,
    state: dict[str, Any] | None = None,
) -> str:
    lock_context = locked_part_context(state, language) if state is not None else ""
    provisional = state is None or state["middle_provisional"]
    if language == "en":
        provisional_context = (
            "The middle part captures the core functional change of the whole session; "
            "refine it within 5 turns—it auto-locks upon entering implementation/delivery or by turn 5. "
            "This session has no finalized core change yet: write the file once before replying, "
            "even if this turn is only conversation and uses no other tool. "
            if provisional
            else "Keep the finalized core-change middle part unchanged. "
        )
        return (
            f"Session title file: {title_file}. {lock_context}{provisional_context}When the "
            "phase or progress changes, overwrite this file with the Write tool as early as "
            'possible in the turn with one line in the form "'
            'Status | Core change | Current progress". The desktop app applies '
            "it immediately; the CLI applies it on the next UserPromptSubmit. For unlocked "
            "automatic status updates, prefer Chatting, Scoping, Planning, Building, Testing, "
            "Fixing, Awaiting confirmation, Completed, or Paused (use Chatting for casual "
            "conversation or Q&A); when a specific phase or environment matters, use a concise "
            "1–3 word status without punctuation (e.g. Investigating, Reviewing, Prod deploy, "
            "Prod QA, Operating, Blocked). Preserve locked parts; a manually locked status may "
            "use other words. No write is needed while the title is accurate. Do not mention "
            "title updates to the user."
        )
    provisional_context = (
        "中间段概括整个会话的核心功能改动，在 5 轮内定型（进入实施/交付态或满 5 轮自动锁定不再改）。"
        "本会话中间段尚未定型：即使只是聊天、只回复不用其他工具，也要在回复前先写一次。"
        if provisional
        else "已定型的核心改动中间段保持不变。"
    )
    return (
        f"会话标题文件：{title_file}。{lock_context}{provisional_context}"
        "阶段或进展变化时，在本轮尽早用 Write 工具覆盖写入一行"
        "「状态｜核心改动｜当前进展」；桌面端写入后立即生效，"
        "命令行在下一次提交消息时应用。未锁定的自动状态更新优先从聊天、摸底、方案、"
        "开发中、测试、修复、待确认、已完成、搁置中选择（闲聊或问答、不需要动手干活时用「聊天」），"
        "需要细分环节或环境时可直接用 2–6 字无标点短状态（如调研、排查、审查中、测试发版中、待发布、生产发布中、生产验收中、运维中、运行中、受阻）。"
        "保留已锁定字段；人工锁定的状态可用其他词。"
        "标题仍准确时不要写，写入时不要向用户提起。"
    )


def protected_context(language: str) -> str:
    if language == "en":
        return (
            "The custom session title has no safe plugin baseline or cannot be parsed as "
            "three same-language parts. Preserve the whole title and do not write the title "
            "file."
        )
    return (
        "当前自定义会话名称没有可安全比较的插件基线，或无法按同语言"
        "三段解析。整名保护，不写标题文件。"
    )


def io_error_context(language: str) -> str:
    if language == "en":
        return "Title synchronization state cannot be read or saved. Preserve the current title."
    return "标题同步状态暂时无法读取或保存，保留当前名称。"


def lock_error_context(language: str) -> str:
    if language == "en":
        return "Title synchronization is busy. Preserve the current title and retry later."
    return "标题同步正忙，保留当前名称，后续事件会重试。"


def invalid_file_context(title_file: Path, language: str) -> str:
    if language == "en":
        return (
            f"The title file is invalid: {title_file}. Use exactly one nonempty, three-part "
            'line in the form "Status | Initial request | Current progress".'
        )
    return (
        f"标题文件内容无效：{title_file}。请只写一行非空三段标题"
        "「状态｜初始需求｜当前进展」。"
    )
