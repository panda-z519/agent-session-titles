"""Codex 会话标题纯规则模块：状态校验与归一化、三段解析、60 字符预算裁剪与提示文案。"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from transport import RESULT_IO_ERROR

DEFAULT_LANGUAGE = "zh"
SUPPORTED_LANGUAGES = {"zh", "en"}
VALID_STATUSES = {
    "zh": {"聊天", "摸底", "方案", "开发中", "测试", "修复", "待确认", "已完成", "搁置"},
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
MAX_TITLE_CHARS = 60
TITLE_SEGMENTS = ("status", "initial_request", "progress")
SUMMARY_LOCK_MAX_TURNS = 5
IMPLEMENTATION_STATUSES = {
    "zh": frozenset({"开发中", "测试", "修复", "已完成"}),
    "en": frozenset({"Building", "Testing", "Fixing", "Completed"}),
}
DEFAULT_STATUS_MODE = "flexible"
STATUS_MODES = frozenset({"flexible", "strict"})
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
CJK_OR_EAST_ASIAN_PATTERN = re.compile(r"[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]")
URL_OR_FILE_EXT_PATTERN = re.compile(r"(?:https?://|file://|~/|\.[a-z0-9]{1,5}\b)", re.IGNORECASE)
SENSITIVE_STATUS_PATTERN = re.compile(
    r"(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|"
    r"secret|authorization\s*:|bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|"
    r"密码|密钥|令牌)",
    re.IGNORECASE,
)
ERROR_STATUS_PATTERN = re.compile(
    r"^(?:(?:type|syntax|reference|range)?error|exception|fatal|panic)\s*:|"
    r"^traceback\s*\(|^uncaught\s+\w*error\b|^invalid\s+[a-z0-9_-]+\s+name\b|^failed\s+to\s+",
    re.IGNORECASE,
)
GENERIC_SUMMARIES = {
    "zh": frozenset(
        {"当前任务", "新会话", "任务", "问题", "方案", "项目", "会话", "标题", "工作", "需求", "无项目会话"}
    ),
    "en": frozenset(
        {"current task", "new session", "task", "issue", "problem", "work", "project", "session", "title", "general session"}
    ),
}
TITLE_SEPARATORS = {"zh": "｜", "en": " | "}
PROJECTLESS_TITLES = {"zh": "摸底｜新会话", "en": "Scoping | New session"}
NO_BRANCH_NAMES = {"zh": "无分支", "en": "no branch"}
WORKTREE_PREFIX_PATTERN = re.compile(r"^(?:(?:\[工作树\]|\[worktree\])\s*)+")

PHASE_INITIALIZING = "initializing"
PHASE_MANAGED = "managed"
PHASE_SOURCE_UNCONFIRMED = "source_unconfirmed"
PHASE_RETRYABLE_ERROR = "retryable_error"

STATUS_GUIDANCE = {
    "zh": "状态优先从聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置中选择"
    "（闲聊或问答、不需要动手干活时用「聊天」）；需要细分环节或环境时可直接用 2–6 字无标点短状态"
    "（如调研、排查、审查中、测试发版中、待发布、生产发布中、生产验收中、运维中、运行中、受阻）。",
    "en": "Prefer Status from Chatting, Scoping, Planning, Building, Testing, Fixing, "
    "Awaiting confirmation, Completed, or Paused (use Chatting for casual conversation or "
    "Q&A); when a specific phase or environment matters, use a concise 1–3 word status without "
    "punctuation (e.g. Investigating, Reviewing, Prod deploy, Prod QA, Operating, Blocked). ",
}
INVALID_TITLE_FEEDBACK = {
    "zh": "上次写入的标题格式或状态词不合规，未生效；请使用常用状态或 2–6 字无标点短状态重新写入。",
    "en": " The last title written was rejected because its format or status word is "
    "invalid; rewrite it using a standard status or a concise 1–3 word status without punctuation.",
}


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
        or SENSITIVE_STATUS_PATTERN.search(cleaned)
        or ERROR_STATUS_PATTERN.search(cleaned)
    ):
        return False
    if language == "en":
        if CJK_OR_EAST_ASIAN_PATTERN.search(cleaned) or not EN_FLEX_STATUS_ALLOWED.fullmatch(cleaned):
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


def parse_three_part_title(value: Any) -> tuple[str, str, tuple[str, str, str]] | None:
    if not isinstance(value, str):
        return None
    prefix_match = WORKTREE_PREFIX_PATTERN.match(value.strip())
    prefix = prefix_match.group(0) if prefix_match else ""
    title = WORKTREE_PREFIX_PATTERN.sub("", value).strip()
    matches: list[tuple[str, str, tuple[str, str, str]]] = []
    for language, separator in TITLE_SEPARATORS.items():
        parts = tuple(part.strip() for part in title.split(separator))
        if len(parts) == 3 and all(parts):
            matches.append((language, prefix, parts))
    return matches[0] if len(matches) == 1 else None


def truncate_segment(text: str, limit: int, language: str) -> str:
    cleaned = text.strip()
    if limit <= 0 or not cleaned:
        return ""
    if len(cleaned) <= limit:
        return cleaned
    clipped = cleaned[:limit]
    cut_floor = max(1, limit // 2)
    if language == "en":
        pos = clipped.rfind(" ")
        if pos >= cut_floor:
            clipped = clipped[:pos]
    else:
        for sep in ("，", "、", "；", "：", " ", ","):
            pos = clipped.rfind(sep)
            if pos >= cut_floor:
                clipped = clipped[:pos]
                break
    return clipped.rstrip(" \t，。；：！？、,.;:!?") or cleaned[:limit].rstrip()


def fit_three_part_title(
    parts: tuple[str, str, str],
    language: str,
    max_chars: int = MAX_TITLE_CHARS,
) -> str:
    """三步预算裁剪：保留状态 → 按上限控中间段 → 剩余预算给进展段 → 强制去尾空格。"""
    separator = TITLE_SEPARATORS[language]
    status, initial, progress = (part.strip() for part in parts)
    if not status or not initial or not progress:
        return ""
    joined = separator.join((status, initial, progress))
    if len(joined) <= max_chars:
        return joined

    budget = max_chars - len(status) - len(separator) * 2
    if budget < 2:
        return joined[:max_chars].rstrip()

    # 若中间段占掉超过一半以上预算导致进展过短，则先为进展留出至少 1/3 空间。
    max_initial = max(1, budget - max(1, min(len(progress), budget // 3)))
    if len(initial) > max_initial:
        initial = truncate_segment(initial, max_initial, language)
    avail_progress = max(1, budget - len(initial))
    if len(progress) > avail_progress:
        progress = truncate_segment(progress, avail_progress, language)
    return separator.join((status, initial, progress))[:max_chars].rstrip()


def format_requested_title(
    value: str,
    language: str,
    custom_statuses: tuple[str, ...] = (),
) -> str:
    title = WORKTREE_PREFIX_PATTERN.sub("", value).strip()
    separator = TITLE_SEPARATORS[language]
    parts = tuple(part.strip() for part in title.split(separator))
    if len(parts) != 3 or any(not part for part in parts):
        return ""
    normalized_parts = (
        normalize_status(parts[0], language, custom_statuses=custom_statuses),
        parts[1],
        parts[2],
    )
    return fit_three_part_title(normalized_parts, language, MAX_TITLE_CHARS)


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


def protected_segments(state: dict[str, Any]) -> set[str]:
    values = state.get("locked_segments", [])
    if not isinstance(values, list):
        return set()
    return {value for value in values if value in TITLE_SEGMENTS}


def merge_protected_title(
    state: dict[str, Any],
    current: str,
    requested: str,
) -> str:
    if not state.get("segment_protection_active"):
        return requested
    current_title = parse_three_part_title(current)
    requested_title = parse_three_part_title(requested)
    if current_title is None or requested_title is None:
        return ""
    locked = protected_segments(state)
    parts = list(requested_title[2])
    for index, segment in enumerate(TITLE_SEGMENTS):
        if segment in locked:
            parts[index] = current_title[2][index]
    merged = fit_three_part_title(
        (parts[0], parts[1], parts[2]), requested_title[0], MAX_TITLE_CHARS
    )
    return f"{requested_title[1]}{merged}" if merged else ""


def automatic_status_is_valid(
    state: dict[str, Any],
    title: str,
    language: str,
    *,
    status_mode: str = DEFAULT_STATUS_MODE,
    custom_statuses: tuple[str, ...] = (),
) -> bool:
    parsed = parse_three_part_title(title)
    if parsed is None or parsed[0] != language:
        return False
    if "status" in protected_segments(state):
        return True
    return is_valid_status(
        parsed[2][0],
        language,
        status_mode=status_mode,
        custom_statuses=custom_statuses,
    )


def context_for_state(
    state: dict[str, Any] | None,
    phase_result: str,
    current: str,
    title_file: Path,
    language: str,
    *,
    rejected: bool = False,
) -> str:
    invalid = INVALID_TITLE_FEEDBACK[language] if rejected else ""
    if language == "en":
        if phase_result == PHASE_SOURCE_UNCONFIRMED or (
            state and state.get("phase") == PHASE_SOURCE_UNCONFIRMED
        ):
            return (
                f'The source of the current name "{current}" is unconfirmed. '
                "Keep the existing name and do not write the title file."
            )
        if state is None:
            return (
                "The title state cannot be saved right now. Keep the existing session name "
                "and do not write the title file."
            )
        if phase_result == RESULT_IO_ERROR:
            return (
                f"The title or session state cannot be read right now; title file: {title_file}. "
                "The pending title will be kept and a later hook event will retry it."
            )
        if state.get("phase") == PHASE_INITIALIZING:
            prompt = (
                "A new message was received in this resumed session. Title management is now "
                "starting, with the current name kept as the baseline. "
                if state.get("origin") == "resumed_after_new_prompt"
                else ""
            )
            return (
                f"{prompt}Initializing: waiting for the initial Codex title to stabilize. "
                f"Current name: {current or 'Codex has not generated an initial title yet'}; "
                f"title file: {title_file}. As soon as you understand the initial request, "
                "use a file-writing tool to write one line in the format "
                '"Status | Core change | Current progress". '
                f"{STATUS_GUIDANCE['en']}Use the middle part (<= 6 words) for the core functional change of the whole session; "
                "finalize it within 5 turns (auto-locked upon entering implementation/delivery or by turn 5), "
                "and only update status and progress afterward (keep total title <= 60 chars). Write during the work instead of waiting for the final "
                "response; even if this turn is only conversation and uses no other tool, "
                "write the file once before replying. The hook synchronizes after the "
                f"file-writing tool completes.{invalid}"
            )
        if state.get("phase") == PHASE_RETRYABLE_ERROR:
            return (
                f"Title synchronization failed temporarily; title file: {title_file}. "
                "The pending title will be kept and retried on a later hook event. While "
                "continuing, do not rewrite the file if the title remains accurate."
            )
        return (
            f"Current session name: {current}; title file: {title_file}. When the topic or phase "
            "changes significantly, use a file-writing tool to write one line in the format "
            '"Status | Core change | Current progress". '
            f"{STATUS_GUIDANCE['en']}Use the middle part (<= 6 words) for the core functional change of the whole session; "
            "finalize it within 5 turns (auto-locked upon entering implementation/delivery or by turn 5), "
            "and update only status and progress once locked (total <= 60 chars). "
            "Write during the work instead of waiting for the final response; do not rewrite "
            f"an accurate title.{invalid}"
        )

    if phase_result == PHASE_SOURCE_UNCONFIRMED or (
        state and state.get("phase") == PHASE_SOURCE_UNCONFIRMED
    ):
        return f"当前名称「{current}」的来源未确认。保留现有名称，不写标题文件。"
    if state is None:
        return "标题状态暂时无法保存。保留现有会话名，不写标题文件。"
    if phase_result == RESULT_IO_ERROR:
        return (
            f"标题或会话状态读取暂时失败；标题文件路径：{title_file}。"
            "待处理标题会保留，后续钩子事件会重试。"
        )
    if state.get("phase") == PHASE_INITIALIZING:
        prompt = (
            "历史会话已收到新消息，现开始纳入标题管理；保留当前名称作为基线。"
            if state.get("origin") == "resumed_after_new_prompt"
            else ""
        )
        return (
            f"{prompt}初始化中：等待 Codex 初始标题稳定。"
            f"当前名称：{current or 'Codex 尚未生成初始标题'}；标题文件：{title_file}。"
            "一旦理解用户的初始需求，就用写入文件的工具写一行"
            f"「状态｜核心改动｜当前进展」；{STATUS_GUIDANCE['zh']}"
            "中间段用简短词组（16 字以内）概括整个会话的核心功能改动，在 5 轮内定型（进入实施/交付态或满 5 轮自动锁定不再改）；"
            "末段随阶段或进展变化更新，整条标题不超过 60 字。"
            "在工作过程中写入，不要等最终回复；即使本轮只是聊天、只回复不用其他工具，"
            f"也要在回复前先写一次。写入工具完成后钩子会立即同步。{invalid}"
        )
    if state.get("phase") == PHASE_RETRYABLE_ERROR:
        return (
            f"标题同步暂时失败；标题文件：{title_file}。"
            "待处理标题会保留并在后续钩子事件重试。"
            "继续工作时如标题仍准确，不要重复写文件。"
        )
    return (
        f"当前会话名：{current}；标题文件：{title_file}。"
        "主题或阶段明显变化时，"
        f"用写入文件的工具写一行「状态｜核心改动｜当前进展」；{STATUS_GUIDANCE['zh']}"
        "中间段用简短词组（16 字以内）概括整个会话的核心功能改动，5 轮内定型（进入实施/交付态或满 5 轮自动锁定不再改）；末段概括目前进展，整条标题不超过 60 字。"
        f"在工作过程中及时写入，不要等最终回复；标题仍准确时不要重复写。{invalid}"
    )


def emit(
    event: str,
    context: str = "",
    result: str = "ok",
    language: str = DEFAULT_LANGUAGE,
) -> None:
    if event in {"Stop", "PostToolUse"}:
        if result == RESULT_IO_ERROR:
            message = (
                "Session title synchronization failed temporarily. The title file has been "
                "kept and will be retried later."
                if language == "en"
                else "会话标题同步暂时失败，标题文件已保留，后续会重试。"
            )
            if event == "Stop":
                print(json.dumps({"systemMessage": message}, ensure_ascii=False))
            else:
                print("{}")
        else:
            print("{}")
    else:
        print(
            json.dumps(
                {
                    "hookSpecificOutput": {
                        "hookEventName": event,
                        "additionalContext": context,
                    }
                },
                ensure_ascii=False,
            )
        )
