/** 插件文案：系统提示段、工具描述和工具结果。 */

export const MESSAGES = {
  zh: {
    toolDescription:
      "维护会话三段式标题：状态｜会话摘要｜当前进展。整条标题默认上限 80 字节（中文共约 24 字：摘要 4–8 字、进展 6–12 字）；理解需求后（含纯聊天）尽早调用一次以替换「刚开始」，主题或阶段明显变化时更新。标题仍准确时不要调用。",
    statusDescription: "状态词：聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置",
    progressDescription: "当前进展，简短词组（建议 6–12 字，不要包含分隔符）",
    summaryDescription:
      "整个会话的简短总结（建议 4–8 字，如「DSH 标题插件」）；首次调用时提供，主题明显变化时更新",
    legacyInitialDescription: "旧字段，可省略；新调用请使用 summary",
    section: [
      "## 会话标题",
      "本会话标题采用「状态｜会话摘要｜当前进展」三段式（默认上限 80 字节，中文整条不超过约 24 字）。",
      "- 状态从 聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置 中选择；闲聊/问答用「聊天」。",
      "- 中间段用 4–8 字总结整个会话在做什么；进展用 6–12 字概括当前阶段；不要照抄用户原句，不要写成完整句子，不要以「的/了/吗」结尾。",
      "- 示例：开发中｜DSH 标题插件｜实现 provider；测试｜登录页样式修复｜跑回归；聊天｜周会纪要｜整理要点。",
      "- 理解用户需求后的首轮（即使只是闲聊或简单问答，也不要停留在「刚开始」）必须调用一次 set_session_title；之后仅在会话主题或阶段明显变化时更新，标题仍准确时不要重复调用。",
      "- 手动改过的段会被锁定；工具结果会说明保留了哪些段或是否因长度截断，按结果调整，不要反复覆盖。",
    ].join("\n"),
    whole: "当前标题是自由格式，已整体保留；要恢复自动维护，请先手动改成三段式。",
    statusInvalid: "状态词不合法；请使用：聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置。",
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
      "Maintain the session's three-part title: Status | Session summary | Current progress (default limit 80 bytes). Call once as soon as you understand the request (including chat-only turns) to replace Starting, and update when the topic or phase changes significantly. Do not call while accurate.",
    statusDescription:
      "Status word: Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused",
    progressDescription: "Current progress, a short phrase without separators",
    summaryDescription:
      "A short summary of the whole session (2–6 words, e.g. \"DSH session titles\"); provide it on the first call and update it when the topic changes",
    legacyInitialDescription: "Legacy field; omit it and use summary in new calls",
    section: [
      "## Session title",
      "This session uses a three-part title: Status | Session summary | Current progress (default 80-byte limit).",
      "- Choose Status from Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused; use Chatting for casual conversation or Q&A.",
      "- Keep the middle part to a concise 2–6 word summary of what the whole session is doing; do not copy the user's sentence or write a full sentence.",
      "- Examples: Building | DSH session titles | Implement provider; Testing | Login page fix | Run regression; Chatting | Weekly notes | Summarize.",
      "- Call set_session_title on the first turn once you understand the request (even for chat-only Q&A, so it does not stay on Starting), and whenever the topic or phase changes significantly. Do not call it while the title is still accurate.",
      "- Segments you edit manually are locked; the tool result names preserved segments or truncation notes. Follow it instead of overwriting repeatedly.",
    ].join("\n"),
    whole:
      "The current title is free-form and was preserved as a whole. Rewrite it as a three-part title to resume automatic maintenance.",
    statusInvalid:
      "Invalid status word; use Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused.",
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
