/**
 * Antigravity 插件文案与规则渲染（中英文）。
 */

export const MESSAGES = {
  zh: {
    statusInvalid:
      "状态词不合法；请使用常用状态（聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置）或 2–6 字无标点短状态（如审查中、生产发布中、生产验收中）。",
    progressEmpty: "当前进展不能为空。",
    separator: "状态、会话摘要和当前进展里不能包含分隔符（｜ 或 |）。",
    length: "标题超出长度预算；请缩短当前进展或会话摘要。",
    wholeFreeform: "当前标题是自由格式，已整体保留；要恢复自动维护，请先手动改成三段式。",
    wholeBaseline: "当前会话已有无插件基线的历史标题，保守保留原名；要恢复自动维护，请先手动改成三段式。",
    subagent: "子代理会话不维护标题。",
    missingEnv:
      "缺少 Antigravity 会话接口环境变量（ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN / ANTIGRAVITY_CONVERSATION_ID），本次未更新标题。",
    sandboxHint:
      "无法访问本机 Antigravity ConversationService（可能受终端沙箱限制）；请在沙箱外或检查网络策略后重试。",
    updated(title, locked, truncated = false, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`保留锁定段：${locked.join("、")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("中间段已定型锁定");
      if (truncated) notes.push("已按长度上限截断，可适当缩短进展或核心改动描述");
      const suffix = notes.length > 0 ? `（${notes.join("；")}）` : "";
      return `会话标题已更新：${title}${suffix}`;
    },
    unchanged(title, locked, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`锁定段：${locked.join("、")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("中间段已定型锁定");
      const suffix = notes.length > 0 ? `（${notes.join("；")}）` : "";
      return `会话标题未变：${title}${suffix}`;
    },
  },
  en: {
    statusInvalid:
      "Invalid status word; use Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, Paused, or a concise 1–3 word status without punctuation (e.g. Reviewing, Prod deploy, Prod QA).",
    progressEmpty: "Current progress must not be empty.",
    separator: "Status, session summary, and current progress must not contain separators (｜ or |).",
    length: "The title exceeds its byte budget; shorten the current progress or session summary.",
    wholeFreeform:
      "The current title is free-form and preserved as a whole. Rename it to a three-part title to resume automatic updates.",
    wholeBaseline:
      "This existing session already has a title without a plugin baseline and is preserved. Rename it to a three-part title to resume automatic updates.",
    subagent: "Subagent sessions do not maintain a title.",
    missingEnv:
      "Missing Antigravity conversation environment variables (ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN / ANTIGRAVITY_CONVERSATION_ID); title was not updated.",
    sandboxHint:
      "Unable to reach local Antigravity ConversationService (possibly blocked by terminal sandbox); retry outside sandbox or check local permissions.",
    updated(title, locked, truncated = false, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`locked: ${locked.join(", ")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("middle segment finalized");
      if (truncated) notes.push("truncated to fit byte limit");
      const suffix = notes.length > 0 ? ` (${notes.join("; ")})` : "";
      return `Session title updated: ${title}${suffix}`;
    },
    unchanged(title, locked, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`locked: ${locked.join(", ")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("middle segment finalized");
      const suffix = notes.length > 0 ? ` (${notes.join("; ")})` : "";
      return `Session title unchanged: ${title}${suffix}`;
    },
  },
};
