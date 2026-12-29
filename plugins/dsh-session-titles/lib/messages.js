/** 插件文案：系统提示段、工具描述和工具结果。 */

export const MESSAGES = {
  zh: {
    toolDescription:
      "维护会话三段式标题：状态｜核心改动｜当前进展。整条标题默认上限 80 字节（中文共约 24 字：核心改动 4–8 字、进展 6–12 字）；状态优先用常用词，也可按环节/环境使用 2–6 字无标点短状态（如审查中、生产发布中、生产验收中、运维中）；中间段写整个会话的核心功能改动描述，前 5 轮内定型，进入实施/交付态或满 5 轮后自动锁定不再改动，常规推进阶段不传 summary。标题仍准确时不要调用。",
    statusDescription:
      "状态词：常用为聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置；需要细分环节或环境时可用 2–6 字无标点短状态（如调研、排查、审查中、待发布、生产发布中、生产验收中、运维中、运行中、受阻）",
    progressDescription: "当前进展，简短词组（建议 6–12 字，不要包含分隔符）",
    summaryDescription:
      "整个会话的核心功能改动描述（建议 4–8 字，如「接入 DSH 标题插件」）；首次调用时提供，仅前 5 轮内目标更明确时修正，定型后无需再传",
    legacyInitialDescription: "旧字段，可省略；新调用请使用 summary",
    section: [
      "## 会话标题",
      "本会话标题采用「状态｜核心改动｜当前进展」三段式（默认上限 80 字节，中文整条不超过约 24 字）。",
      "- 状态优先用 聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置（闲聊/问答用「聊天」）；需要细分环节或环境时可直接用 2–6 字无标点短状态（如 调研、排查、审查中、测试发版中、待发布、生产发布中、生产验收中、运维中、运行中、受阻）；已完成会话返工时及时切回当前状态。",
      "- 中间段用 4–8 字概括整个会话的核心功能改动（纯问答写核心议题），5 轮内定型；进入实施/交付态或满 5 轮后自动锁定不再改；常规推进只更新状态和进展，不要传 summary。",
      "- 示例：开发中｜接入 DSH 标题插件｜实现 provider；审查中｜修复登录页样式｜核对 PR；生产发布中｜订单服务升级｜滚动发布；聊天｜周会纪要｜整理要点。",
      "- 理解用户需求后的首轮（即使只是闲聊或简单问答，也不要停留在「刚开始」）必须调用一次 set_session_title；之后仅在阶段明显变化时更新，标题仍准确时不要重复调用。",
      "- 手动改过的段与已定型中间段会被锁定；工具结果会说明保留了哪些段或是否因长度截断，按结果调整，不要反复覆盖。",
    ].join("\n"),
    whole: "当前标题是自由格式，已整体保留；要恢复自动维护，请先手动改成三段式。",
    statusInvalid:
      "状态词不合法；请使用常用状态（聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置）或 2–6 字无标点短状态（如审查中、生产发布中、生产验收中）。",
    progressEmpty: "当前进展不能为空。",
    separator: "状态、会话摘要和当前进展里不能包含分隔符（｜ 或 |）。",
    length: "标题超出长度预算；请缩短当前进展或会话摘要。",
    truncatedNote: "注意：标题因超出字节上限已被自动截断，建议适当缩短会话摘要或当前进展。",
    subagent: "子代理不维护会话标题。",
    rendered(value) {
      const title = value?.title ?? "";
      const note = value?.note ? `（${value.note}）` : "";
      if (!value?.changed) {
        return title ? `会话标题未变：${title}${note}` : `会话标题未更新。${note}`;
      }
      return `会话标题已更新：${title}${note}`;
    },
  },
  en: {
    toolDescription:
      "Maintain the session's three-part title: Status | Core change | Current progress (default limit 80 bytes). Prefer core statuses or use a concise 1–3 word status when a specific phase or environment matters (e.g. Reviewing, Prod deploy, Prod QA). The middle segment captures the core functional change and auto-locks once entering implementation/delivery or by turn 5; omit summary on routine phase updates. Do not call while accurate.",
    statusDescription:
      "Status word: core options are Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused; may also be a concise 1–3 word status without punctuation (e.g. Reviewing, Prod deploy, Prod QA, Operating, Blocked)",
    progressDescription: "Current progress, a short phrase without separators",
    summaryDescription:
      "Concise core functional change of the whole session (2–6 words, e.g. \"Add DSH title plugin\"); provide on the first call, refine only within 5 turns before it locks, and omit once finalized",
    legacyInitialDescription: "Legacy field; omit it and use summary in new calls",
    section: [
      "## Session title",
      "This session uses a three-part title: Status | Core change | Current progress (default 80-byte limit).",
      "- Prefer Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused (use Chatting for Q&A); when a specific phase or environment matters, use a concise 1–3 word status without punctuation (e.g. Investigating, Reviewing, Prod deploy, Prod QA, Operating, Blocked).",
      "- Keep the middle part to a concise 2–6 word description of the core functional change (or core topic for Q&A). Finalize it within 5 turns; it locks automatically upon entering implementation/delivery or by turn 5. Omit summary on routine progress updates.",
      "- Examples: Building | Add DSH title plugin | Implement provider; Reviewing | Fix login CSS | Check PR; Prod deploy | Order service | Rolling rollout; Chatting | Weekly notes | Summarize.",
      "- Call set_session_title on the first turn once you understand the request (even for chat-only Q&A, so it does not stay on Starting), and whenever the phase changes significantly. Do not call it while the title is still accurate.",
      "- Manually edited segments and finalized middle segments are locked; follow the tool result instead of overwriting repeatedly.",
    ].join("\n"),
    whole:
      "The current title is free-form and was preserved as a whole. Rewrite it as a three-part title to resume automatic maintenance.",
    statusInvalid:
      "Invalid status word; use Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, Paused, or a concise 1–3 word status without punctuation (e.g. Reviewing, Prod deploy, Prod QA).",
    progressEmpty: "Current progress must not be empty.",
    separator: "Status, session summary, and current progress must not contain separators (｜ or |).",
    length: "The title exceeds its byte budget; shorten the current progress or session summary.",
    truncatedNote: "Note: title was truncated to fit the byte limit; shorten summary or progress if needed.",
    subagent: "Subagent sessions do not maintain a title.",
    rendered(value) {
      const title = value?.title ?? "";
      const note = value?.note ? ` (${value.note})` : "";
      if (!value?.changed) {
        return title ? `Session title unchanged: ${title}${note}` : `Session title not updated.${note}`;
      }
      return `Session title updated: ${title}${note}`;
    },
  },
};

export function errorMessage(settings, code) {
  switch (code) {
    case "whole":
      return settings.text.whole;
    case "status":
      return settings.text.statusInvalid;
    case "progress":
      return settings.text.progressEmpty;
    case "separator":
      return settings.text.separator;
    case "length":
      return settings.text.length;
    default:
      return `agent-session-titles: ${code}`;
  }
}
