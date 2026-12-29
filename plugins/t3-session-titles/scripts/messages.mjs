/**
 * T3 Code 插件中英文文案与 MCP 工具说明。
 */

export const MESSAGES = {
  zh: {
    toolDescription:
      "维护 T3 Code 主线程的三段式侧边栏标题「状态｜核心改动｜当前进展」。仅用于主线程（子代理会自动跳过）。状态优先用常用词，也可按环节/环境使用 2–6 字清晰短状态（如审查中、测试发版中、生产发布中、生产验收中、运维中、待发布、受阻）；已完成会话若返工须及时切回当前状态。中间段写整个会话的核心功能改动描述（4–12 字，纯问答写核心议题），在前 5 轮内定型，进入实施/交付态或满 5 轮后自动锁定不再改动；常规推进阶段只传 status 和 progress（不传 summary）。标题仍准确时不要调用；若返回要求调用 t3_thread_update，请立即按返回标题执行一次 rename。",
    statusDescription:
      "状态词：常用词为聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置（闲聊/纯问答用「聊天」）；需要细分环节或环境时可直接用 2–6 字无标点短状态（如调研、排查、审查中、待发布、测试发版中、生产发布中、生产验收中、运维中、运行中、受阻）。",
    progressDescription: "当前进展，简短明确，反映此刻正在做的小步操作，不包含分隔符（｜ 或 |）。",
    summaryDescription:
      "整个会话的核心功能改动描述（4–12 字，如「接入 T3 标题插件」）；首次调用时提供，仅在前 5 轮内且核心改动目标更明确时修正，定型锁定后无需再传，不要写单步操作、长句或路径。",
    legacyInitialDescription: "旧字段别名（同 summary），新调用请使用 summary。",
    threadIdDescription: "可选线程 ID；默认自动从 T3CODE_THREAD_ID 读取，一般无需填写。",
    statusInvalid:
      "状态词不合法；请使用常用状态（聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置）或 2–6 字无标点短状态（如审查中、生产发布中、生产验收中）。",
    progressEmpty: "当前进展不能为空。",
    separator: "状态、会话摘要和当前进展里不能包含分隔符（｜ 或 |）。",
    length: "标题超出长度预算；请缩短当前进展或会话摘要。",
    wholeFreeform: "当前标题是自由格式，已整体保留；要恢复自动维护，请先手动改成三段式。",
    wholeBaseline: "当前线程已有用户重命名的历史标题，保守保留原名；要恢复自动维护，请先手动改成三段式。",
    subagent: "子代理或非主线程不维护标题。",
    missingThreadId: "缺少 T3CODE_THREAD_ID 且未传入 thread_id，无法定位当前线程。",
    invalidThreadId: "无效的线程 ID。",
    snapshotUnavailable: "暂时无法读取 T3 线程当前标题与元数据，为保护既有标题与段锁本次未作修改；请稍后重试。",
    updatedDirect(title, locked, truncated = false, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`保留锁定段：${locked.join("、")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("中间段已定型锁定");
      if (truncated) notes.push("已按长度上限截断，可适当缩短进展或核心改动描述");
      const suffix = notes.length > 0 ? `（${notes.join("；")}）` : "";
      return `T3 线程标题已即时更新：${title}${suffix}`;
    },
    pendingApply(title, locked, truncated = false, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`保留锁定段：${locked.join("、")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("中间段已定型锁定");
      if (truncated) notes.push("已按长度上限截断");
      const suffix = notes.length > 0 ? `（${notes.join("；")}）` : "";
      return `已生成校验后的三段式标题：${title}${suffix}。请立即调用 t3_thread_update 工具执行 {"action":"rename","title":${JSON.stringify(title)}} 以刷新侧边栏。`;
    },
    unchanged(title, locked, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`锁定段：${locked.join("、")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("中间段已定型锁定");
      const suffix = notes.length > 0 ? `（${notes.join("；")}）` : "";
      return `T3 线程标题未变：${title}${suffix}`;
    },
  },
  en: {
    toolDescription:
      'Maintain the T3 Code root thread three-part title "Status | Core change | Current progress". Root threads only (subagents are skipped automatically). Prefer standard statuses, or use a concise 1–3 word status when a specific phase or environment matters (e.g. Reviewing, Prod deploy, Prod QA, Operating, Blocked); switch away from Completed if rework starts. The middle segment describes the core functional change of the whole session and locks automatically once entering implementation/delivery or by turn 5; omit summary during routine phase updates. If the result asks you to call t3_thread_update, immediately run it once with the exact returned title.',
    statusDescription:
      "Status word: core options are Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused (use Chatting for Q&A); may also be a concise 1–3 word phase without punctuation (e.g. Investigating, Reviewing, Prod deploy, Prod QA, Operating, Blocked).",
    progressDescription: "Short current step progress without separators (｜ or |).",
    summaryDescription:
      "Concise core functional change of the whole session; provide on first call, refine only within the first 5 turns before it locks, and omit once finalized.",
    legacyInitialDescription: "Legacy alias for summary; prefer summary.",
    threadIdDescription: "Optional thread ID; automatically read from T3CODE_THREAD_ID.",
    statusInvalid:
      "Invalid status word; use Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, Paused, or a concise 1–3 word status without punctuation (e.g. Reviewing, Prod deploy, Prod QA).",
    progressEmpty: "Current progress must not be empty.",
    separator: "Status, session summary, and current progress must not contain separators (｜ or |).",
    length: "The title exceeds its byte budget; shorten the current progress or session summary.",
    wholeFreeform:
      "The current title is free-form and preserved as a whole. Rename it to a three-part title to resume automatic updates.",
    wholeBaseline:
      "This existing thread already has a manually renamed title without a plugin baseline and is preserved. Rename it to a three-part title to resume automatic updates.",
    subagent: "Subagent and non-root threads do not maintain a title.",
    missingThreadId: "Missing T3CODE_THREAD_ID and no thread_id argument provided.",
    invalidThreadId: "Invalid thread ID.",
    snapshotUnavailable:
      "Unable to read current T3 thread metadata; skipped updating to protect existing titles and segment locks.",
    updatedDirect(title, locked, truncated = false, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`locked: ${locked.join(", ")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("middle segment finalized");
      if (truncated) notes.push("truncated to fit byte limit");
      const suffix = notes.length > 0 ? ` (${notes.join("; ")})` : "";
      return `T3 thread title updated: ${title}${suffix}`;
    },
    pendingApply(title, locked, truncated = false, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`locked: ${locked.join(", ")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("middle segment finalized");
      if (truncated) notes.push("truncated to fit byte limit");
      const suffix = notes.length > 0 ? ` (${notes.join("; ")})` : "";
      return `Validated three-part title ready: ${title}${suffix}. Immediately call t3_thread_update with {"action":"rename","title":${JSON.stringify(title)}} to update the sidebar.`;
    },
    unchanged(title, locked, summaryAutoLocked = false) {
      const notes = [];
      if (locked.length > 0) notes.push(`locked: ${locked.join(", ")}`);
      if (summaryAutoLocked && !locked.includes("summary")) notes.push("middle segment finalized");
      const suffix = notes.length > 0 ? ` (${notes.join("; ")})` : "";
      return `T3 thread title unchanged: ${title}${suffix}`;
    },
  },
};
