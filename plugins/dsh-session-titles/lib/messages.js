/** 插件文案：系统提示段、工具描述和工具结果。 */

export const MESSAGES = {
  zh: {
    toolDescription:
      "维护会话三段式标题：状态｜会话摘要｜当前进展。中间段用 4–12 字概括整个会话的主题/目标，不是只写首条需求；会话主题明显变化时更新。标题仍准确时不要调用。",
    statusDescription: "状态词：聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置",
    progressDescription: "当前进展，短句，不要包含分隔符",
    summaryDescription:
      "整个会话的简短总结（4–12 字，如「DSH 会话标题总结」）；首次调用时提供，主题明显变化时更新",
    legacyInitialDescription: "旧字段，可省略；新调用请使用 summary",
    section: [
      "## 会话标题",
      "本会话标题采用「状态｜会话摘要｜当前进展」三段式。",
      "- 状态从 聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置 中选择；闲聊/问答用「聊天」。",
      "- 中间段用 4–12 字总结整个会话在做什么；不要只写第一句需求，不要照抄用户原句，不要写成一句话，不要以「的/了/吗」结尾。",
      "- 示例：开发中｜DSH 会话标题总结｜实现 provider；测试｜登录页样式修复｜跑回归；聊天｜周会纪要｜整理要点。",
      "- 理解需求后调用 set_session_title；会话主题或阶段明显变化时更新摘要和进展。标题仍准确时不要调用。",
      "- 手动改过的段会被锁定；工具结果会说明保留了哪些段，按结果调整，不要反复覆盖。",
    ].join("\n"),
    whole: "当前标题是自由格式，已整体保留；要恢复自动维护，请先手动改成三段式。",
    statusInvalid: "状态词不合法；请使用：聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置。",
    progressEmpty: "当前进展不能为空。",
    separator: "状态、会话摘要和当前进展里不能包含分隔符（｜ 或 |）。",
    length: "标题超出长度预算；请缩短当前进展或会话摘要。",
    subagent: "子代理不维护会话标题。",
    rendered(value) {
      const title = value?.title ?? "";
      if (!value?.changed) {
        return title ? `会话标题未变：${title}` : "会话标题未更新。";
      }
      return `会话标题已更新：${title}`;
    },
  },
  en: {
    toolDescription:
      "Maintain the session's three-part title: Status | Session summary | Current progress. Use a 2–8 word summary of the whole session for the middle part, not just the first request; update it when the main topic changes. Do not call it while the title is still accurate.",
    statusDescription:
      "Status word: Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused",
    progressDescription: "Current progress, a short phrase without separators",
    summaryDescription:
      "A short summary of the whole session (2–8 words, e.g. \"DSH session titles\"); provide it on the first call and update it when the topic changes",
    legacyInitialDescription: "Legacy field; omit it and use summary in new calls",
    section: [
      "## Session title",
      "This session uses a three-part title: Status | Session summary | Current progress.",
      "- Choose Status from Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused; use Chatting for casual conversation or Q&A.",
      "- The middle part is a 2–8 word summary of what the whole session is doing; do not just repeat the first request, do not copy the user's sentence, and do not write a full sentence.",
      "- Examples: Building | DSH session titles | Implement provider; Testing | Login page fix | Run regression; Chatting | Weekly notes | Summarize.",
      "- Call set_session_title after understanding the request and whenever the session topic or phase changes significantly. Do not call it while the title is still accurate.",
      "- Segments you edit manually are locked; the tool result names the preserved segments. Follow it instead of overwriting repeatedly.",
    ].join("\n"),
    whole:
      "The current title is free-form and was preserved as a whole. Rewrite it as a three-part title to resume automatic maintenance.",
    statusInvalid:
      "Invalid status word; use Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused.",
    progressEmpty: "Current progress must not be empty.",
    separator: "Status, session summary, and current progress must not contain separators (｜ or |).",
    length: "The title exceeds its byte budget; shorten the current progress or session summary.",
    subagent: "Subagent sessions do not maintain a title.",
    rendered(value) {
      const title = value?.title ?? "";
      if (!value?.changed) {
        return title ? `Session title unchanged: ${title}` : "Session title not updated.";
      }
      return `Session title updated: ${title}`;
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
