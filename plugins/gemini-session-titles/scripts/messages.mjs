/**
 * 开源 Gemini CLI 扩展文案与 GEMINI.md 规则渲染（中英文）。
 */

export const MESSAGES = {
  zh: {
    toolDescription:
      "维护 Gemini CLI 会话三段式标题：状态｜核心改动｜当前进展。实时更新终端标题栏，并在会话结束时同步到会话摘要。中间段用 4–12 字概括整个会话的核心功能改动，前 5 轮内定型，进入开发中/测试/修复/已完成或满 5 轮后自动锁定不再改动；常规推进阶段不传 summary，标题仍准确时不要调用。",
    statusDescription: "状态词：聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置",
    progressDescription: "当前进展，简短词组，不能包含分隔符 ｜ 或 |",
    summaryDescription:
      "整个会话的核心功能改动描述（4–12 字）；首次调用时提供，仅前 5 轮内目标更明确时修正，定型后无需再传",
    legacyInitialDescription: "兼容旧字段，新调用请使用 summary",
    sessionIdDescription: "可选：会话 ID；省略时自动匹配当前工作目录的活跃会话",
    statusInvalid: "状态词不合法；请使用：聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置。",
    progressEmpty: "当前进展不能为空。",
    separator: "状态、会话摘要和当前进展里不能包含分隔符（｜ 或 |）。",
    length: "标题超出长度预算；请缩短当前进展或会话摘要。",
    whole: "当前会话标题处于整名保护状态（自由格式或历史会话无基线），未覆盖。",
    noSession: "未找到当前活跃的 Gemini CLI 会话 ID；请传入 session_id 或等待下一次会话事件。",
    updated(title, locked, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`保留锁定段：${locked.join("、")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("中间段已定型锁定");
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
    sessionContext(sessionId, currentTitle, locked) {
      const parts = [`当前会话 ID：${sessionId}`];
      if (currentTitle) parts.push(`当前标题：${currentTitle}`);
      if (locked.length > 0) parts.push(`已锁定段：${locked.join("、")}`);
      return `${parts.join("；")}。阶段或主题变化时调用 set_session_title 更新三段式标题。`;
    },
  },
  en: {
    toolDescription:
      "Maintain the Gemini CLI session's three-part title: Status | Core change | Current progress. Updates the live terminal title immediately and persists the summary on session end. The middle segment describes the core functional change and auto-locks once entering Building/Testing/Fixing/Completed or by turn 5; omit summary on routine phase updates.",
    statusDescription:
      "Status word: Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused",
    progressDescription: "Current progress, a short phrase without separators | or ｜",
    summaryDescription:
      "Concise core functional change of the whole session (2–8 words); provide on first call, refine only within 5 turns before it locks, and omit once finalized",
    legacyInitialDescription: "Legacy alias; use summary in new calls",
    sessionIdDescription: "Optional session ID; defaults to the active session for the current working directory",
    statusInvalid:
      "Invalid status word; use Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused.",
    progressEmpty: "Current progress must not be empty.",
    separator: "Status, session summary, and current progress must not contain separators (｜ or |).",
    length: "The title exceeds its byte budget; shorten the current progress or session summary.",
    whole: "The current session title is whole-name protected (free-form or pre-existing without baseline).",
    noSession: "No active Gemini CLI session ID found; pass session_id or wait for the next session hook.",
    updated(title, locked, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`locked: ${locked.join(", ")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("middle segment finalized");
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
    sessionContext(sessionId, currentTitle, locked) {
      const parts = [`Active session ID: ${sessionId}`];
      if (currentTitle) parts.push(`Current title: ${currentTitle}`);
      if (locked.length > 0) parts.push(`Locked segments: ${locked.join(", ")}`);
      return `${parts.join("; ")}. Call set_session_title when the phase or topic changes.`;
    },
  },
};
