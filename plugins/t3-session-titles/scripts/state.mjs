/**
 * T3 Code 会话标题状态管理：文件锁、配置读取、titleRenamed 接管、pending_title 防漏调对账与段锁。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupStaleStates } from "./cleanup.mjs";
import { MESSAGES } from "./messages.mjs";
import { createDefaultBridge, isValidThreadId, resolveT3Home } from "./t3-bridge.mjs";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_STATUS_MODE,
  SEGMENTS,
  STATUSES,
  diffSegments,
  mergeTitle,
  normalizeCustomStatuses,
  parseTitle,
  shouldAutoLockSummary,
  shouldLockSummaryBeforeMerge,
} from "./title.mjs";

export const STATE_VERSION = 1;
const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const LOCK_TIMEOUT_MS = 3000;
const LOCK_STALE_MS = 30000;
const LOCK_RETRY_MS = 40;

export function resolveDataDir(env = process.env) {
  const configured = env.T3_TITLE_DATA_DIR;
  if (configured) {
    if (configured === "~") return os.homedir();
    if (configured.startsWith(`~${path.sep}`)) {
      return path.join(os.homedir(), configured.slice(2));
    }
    return path.resolve(configured);
  }
  return path.join(resolveT3Home(env), "session-titles");
}

export function readPluginConfig(dataDir) {
  const configFile = path.join(dataDir, "config.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
    const language = parsed?.language === "en" ? "en" : "zh";
    const requestedBytes = Number(parsed?.maxTitleBytes);
    const maxTitleBytes =
      Number.isInteger(requestedBytes) && requestedBytes >= 24 ? requestedBytes : DEFAULT_MAX_BYTES;
    const statusMode = parsed?.statusMode === "strict" ? "strict" : DEFAULT_STATUS_MODE;
    const customStatuses = normalizeCustomStatuses(parsed?.customStatuses);
    return { language, maxTitleBytes, statusMode, customStatuses };
  } catch {
    return {
      language: "zh",
      maxTitleBytes: DEFAULT_MAX_BYTES,
      statusMode: DEFAULT_STATUS_MODE,
      customStatuses: [],
    };
  }
}

export function writeFileAtomically(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // 临时文件可能未创建成功
    }
    throw error;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withSessionLock(stateFile, work) {
  const lockDir = `${stateFile}.lock`;
  const ownerFile = path.join(lockDir, "owner");
  const ownerToken = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      try {
        fs.writeFileSync(ownerFile, ownerToken, { encoding: "utf8", mode: 0o600 });
      } catch {
        // 目录已归属当前进程，写入 owner 失败不影响基本锁语义
      }
      acquired = true;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      try {
        const stats = fs.statSync(lockDir);
        if (Date.now() - stats.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("session_lock_timeout");
      }
      await sleep(LOCK_RETRY_MS);
    }
  }

  try {
    return await work();
  } finally {
    try {
      const currentOwner = fs.existsSync(ownerFile) ? fs.readFileSync(ownerFile, "utf8") : ownerToken;
      if (currentOwner === ownerToken) {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {
      // 忽略清理错误
    }
  }
}

export function stateFileBase(threadId) {
  if (!isValidThreadId(threadId)) {
    throw new Error(`invalid threadId: ${threadId}`);
  }
  if (SAFE_FILENAME_PATTERN.test(threadId)) {
    return threadId;
  }
  const digest = crypto.createHash("sha256").update(threadId).digest("hex").slice(0, 32);
  return `thread-${digest}`;
}

export function stateFilePath(dataDir, threadId) {
  return path.join(dataDir, "state", `${stateFileBase(threadId)}.json`);
}

export function createEmptyState(threadId, { language = "zh" } = {}) {
  return {
    version: STATE_VERSION,
    thread_id: threadId,
    language,
    last_applied_title: null,
    pending_title: null,
    locked_segments: [],
    summary_auto_locked: false,
    pending_summary_auto_lock: false,
    observed_turn_count: 0,
    whole_name_protected: false,
    protection_reason: null,
    updated_at: new Date().toISOString(),
  };
}

export function loadState(filePath, threadId, language = "zh") {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.version === STATE_VERSION &&
      parsed.thread_id === threadId
    ) {
      return {
        ...createEmptyState(threadId, { language }),
        ...parsed,
        pending_title: typeof parsed.pending_title === "string" ? parsed.pending_title : null,
        summary_auto_locked: Boolean(parsed.summary_auto_locked),
        pending_summary_auto_lock: Boolean(parsed.pending_summary_auto_lock),
        observed_turn_count:
          typeof parsed.observed_turn_count === "number" && parsed.observed_turn_count >= 0
            ? parsed.observed_turn_count
            : 0,
        locked_segments: SEGMENTS.filter(
          (segment) => Array.isArray(parsed.locked_segments) && parsed.locked_segments.includes(segment),
        ),
      };
    }
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return null;
    }
  }
  return null;
}

export function saveState(filePath, state) {
  const next = {
    ...state,
    pending_title: typeof state.pending_title === "string" ? state.pending_title : null,
    summary_auto_locked: Boolean(state.summary_auto_locked),
    pending_summary_auto_lock: Boolean(state.pending_summary_auto_lock),
    observed_turn_count:
      typeof state.observed_turn_count === "number" && state.observed_turn_count >= 0
        ? state.observed_turn_count
        : 0,
    locked_segments: SEGMENTS.filter((segment) => state.locked_segments.includes(segment)),
    updated_at: new Date().toISOString(),
  };
  writeFileAtomically(filePath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/**
 * 将 T3 Code 实时可见标题（含 titleRenamed / runCount）与本地状态对账，返回更新后的新状态对象。
 *
 * 重点处理双步桥接下的 pending_title：
 * - current === pending_title：上次第二步成功落盘，转正为 last_applied_title。
 * - current === last_applied_title（或尚未写入且 titleRenamed === false）：上次第二步漏调，清空 pending_title 且不锁任何段。
 * - 其他偏差：清空 pending_title，按 last_applied_title 执行段锁或自由格式整名保护。
 */
export function reconcileState(
  inputState,
  { currentTitle = "", titleRenamed = null, runCount = null } = {},
  defaultLanguage = "zh",
) {
  const state = {
    ...inputState,
    locked_segments: [...(inputState.locked_segments ?? [])],
  };
  const current = typeof currentTitle === "string" ? currentTitle.trim() : "";

  // 第 0 步：先收敛上次双步桥接产生的 pending_title
  const pendingTitle = state.pending_title;
  const pendingAutoLock = Boolean(state.pending_summary_auto_lock);
  if (pendingTitle) {
    state.pending_title = null;
    state.pending_summary_auto_lock = false;
    if (current && current === pendingTitle) {
      state.last_applied_title = pendingTitle;
      if (pendingAutoLock) {
        state.summary_auto_locked = true;
      }
      const parsed = parseTitle(current);
      if (parsed) {
        state.language = parsed.language;
      }
      return state;
    }
    // current 与 pending_title 不一致，且与旧基线也不同：
    // 判断用户是在“第二步落盘后基于 pending_title 手改”还是“第二步漏调后基于 last_applied_title 手改”
    const currentParsed = parseTitle(current);
    const pendingParsed = parseTitle(pendingTitle);
    const lastParsed = state.last_applied_title ? parseTitle(state.last_applied_title) : null;

    if (current !== state.last_applied_title && currentParsed && pendingParsed) {
      const sameLangPending = currentParsed.language === pendingParsed.language;
      const sameLangLast = Boolean(lastParsed && currentParsed.language === lastParsed.language);

      if (!lastParsed) {
        // 首轮双步后用户手改了其中某段：以 pending_title 为基线精准锁段
        if (sameLangPending) {
          for (const segment of diffSegments(pendingParsed, currentParsed)) {
            if (!state.locked_segments.includes(segment)) {
              state.locked_segments.push(segment);
            }
          }
          if (pendingAutoLock) {
            state.summary_auto_locked = true;
          }
          state.last_applied_title = current;
          state.language = currentParsed.language;
          return state;
        }
        // 首轮跨语言手改三段式：保留用户手写中间段
        state.last_applied_title = current;
        state.language = currentParsed.language;
        state.summary_auto_locked = true;
        const validStatuses = STATUSES[currentParsed.language] ?? STATUSES.zh;
        state.locked_segments = validStatuses.includes(currentParsed.parts[0]) ? [] : ["status"];
        return state;
      }

      if (sameLangPending && sameLangLast) {
        const diffPending = diffSegments(pendingParsed, currentParsed);
        const diffLast = diffSegments(lastParsed, currentParsed);
        // 距离 pending_title 更近（或等距）时，说明第二步已落盘、用户基于新标题微调
        const chosePending = diffPending.length <= diffLast.length;
        const chosenDiff = chosePending ? diffPending : diffLast;
        for (const segment of chosenDiff) {
          if (!state.locked_segments.includes(segment)) {
            state.locked_segments.push(segment);
          }
        }
        if (chosePending && pendingAutoLock) {
          state.summary_auto_locked = true;
        }
        state.last_applied_title = current;
        return state;
      }

      if (sameLangPending) {
        for (const segment of diffSegments(pendingParsed, currentParsed)) {
          if (!state.locked_segments.includes(segment)) {
            state.locked_segments.push(segment);
          }
        }
        if (pendingAutoLock) {
          state.summary_auto_locked = true;
        }
        state.last_applied_title = current;
        state.language = currentParsed.language;
        return state;
      }
    }
    // 其余情况（例如 current === last_applied_title 表示上次漏调，或改成了自由格式）继续走下方标准对账
  }

  // 第 1 步：已处于整名保护时，仅在用户改回合法三段式后恢复管理
  if (state.whole_name_protected) {
    const parsed = parseTitle(current);
    if (
      parsed &&
      (state.protection_reason === "current_title_unparseable" ||
        state.protection_reason === "existing_title_without_baseline")
    ) {
      state.whole_name_protected = false;
      state.protection_reason = null;
      state.last_applied_title = current;
      state.language = parsed.language;
      state.summary_auto_locked = true;
      const validStatuses = STATUSES[parsed.language] ?? STATUSES.zh;
      state.locked_segments = validStatuses.includes(parsed.parts[0]) ? [] : ["status"];
    }
    return state;
  }

  // 场景 A：本插件从未成功写入过标题
  if (!state.last_applied_title) {
    if (!current) {
      return state;
    }
    const parsed = parseTitle(current);
    if (parsed) {
      state.last_applied_title = current;
      state.language = parsed.language;
      return state;
    }
    // T3 原生信号：titleRenamed === false 说明当前仍是系统自动起名，可安全首次接管
    if (titleRenamed === false) {
      return state;
    }
    // 降级读取（无法读 SQLite 拿 titleRenamed）时，仅首轮会话视为自动标题允许接管
    if (titleRenamed === null && typeof runCount === "number" && runCount <= 1) {
      return state;
    }
    // 已有用户手动改过的旧非三段标题：保守整名保护
    state.whole_name_protected = true;
    state.protection_reason = "existing_title_without_baseline";
    state.locked_segments = [...SEGMENTS];
    return state;
  }

  // 场景 B：当前标题与上次写入完全一致
  if (current === state.last_applied_title) {
    return state;
  }

  // 场景 C：当前标题被外部修改
  const currentParsed = parseTitle(current);
  const expectedParsed = parseTitle(state.last_applied_title);

  if (currentParsed && expectedParsed && currentParsed.language === expectedParsed.language) {
    for (const segment of diffSegments(expectedParsed, currentParsed)) {
      if (!state.locked_segments.includes(segment)) {
        state.locked_segments.push(segment);
      }
    }
    state.last_applied_title = current;
    return state;
  }

  if (currentParsed && (!expectedParsed || currentParsed.language !== expectedParsed.language)) {
    state.last_applied_title = current;
    state.language = currentParsed.language;
    state.summary_auto_locked = true;
    const validStatuses = STATUSES[currentParsed.language] ?? STATUSES.zh;
    state.locked_segments = validStatuses.includes(currentParsed.parts[0]) ? [] : ["status"];
    return state;
  }

  // 用户手动改成了自由格式：整名保护
  state.whole_name_protected = true;
  state.protection_reason = "current_title_unparseable";
  state.locked_segments = [...SEGMENTS];
  state.language = state.language || defaultLanguage;
  return state;
}

/**
 * 统一入口：由 MCP set_session_title 调用，完成读快照、对账、合并、单步直写或双步桥接。
 */
export async function updateThreadTitle({
  args = {},
  env = process.env,
  bridge = createDefaultBridge(),
}) {
  const dataDir = resolveDataDir(env);
  const config = readPluginConfig(dataDir);
  const language = config.language;
  const text = MESSAGES[language] ?? MESSAGES.zh;

  const rawThreadId =
    (typeof args?.thread_id === "string" && args.thread_id.trim()) ||
    (typeof env?.T3CODE_THREAD_ID === "string" && env.T3CODE_THREAD_ID.trim()) ||
    "";
  if (!rawThreadId) {
    return { ok: false, code: "missing_thread_id", message: text.missingThreadId };
  }
  if (!isValidThreadId(rawThreadId)) {
    return { ok: false, code: "invalid_thread_id", message: text.invalidThreadId };
  }

  const file = stateFilePath(dataDir, rawThreadId);
  const activeBase = stateFileBase(rawThreadId);

  return withSessionLock(file, async () => {
    const snapshot = bridge.readThreadSnapshot({ threadId: rawThreadId, env });
    if (!snapshot) {
      return {
        ok: false,
        code: "snapshot_unavailable",
        message: text.snapshotUnavailable,
      };
    }
    if (snapshot.isSubagent) {
      return {
        ok: true,
        changed: false,
        skipped: "subagent",
        title: snapshot.title ?? "",
        locked: [],
        message: text.subagent,
      };
    }

    const existing = loadState(file, rawThreadId, language);
    const initialState = existing ?? createEmptyState(rawThreadId, { language });
    const currentTitle = typeof snapshot?.title === "string" ? snapshot.title.trim() : "";

    const reconciled = reconcileState(
      initialState,
      {
        currentTitle,
        titleRenamed: snapshot ? snapshot.titleRenamed : null,
        runCount: snapshot ? snapshot.runCount : null,
      },
      language,
    );
    const activeLanguage = reconciled.language || language;
    const activeText = MESSAGES[activeLanguage] ?? text;

    if (reconciled.whole_name_protected) {
      saveState(file, reconciled);
      const message =
        reconciled.protection_reason === "existing_title_without_baseline"
          ? activeText.wholeBaseline
          : activeText.wholeFreeform;
      return {
        ok: true,
        changed: false,
        protected: true,
        reason: reconciled.protection_reason,
        title: currentTitle,
        locked: ["status", "summary", "progress"],
        message,
      };
    }

    const turnCount =
      typeof snapshot.runCount === "number" && snapshot.runCount > 0
        ? Math.max(reconciled.observed_turn_count || 0, snapshot.runCount)
        : (reconciled.observed_turn_count || 0) + 1;

    const effectiveCurrentTitle = reconciled.last_applied_title ?? currentTitle;
    const summaryAutoLockedBefore = shouldLockSummaryBeforeMerge({
      currentTitle: effectiveCurrentTitle,
      summaryAutoLocked: reconciled.summary_auto_locked,
      turnCount,
    });
    const effectiveLocks =
      summaryAutoLockedBefore && !reconciled.locked_segments.includes("initial_request")
        ? [...reconciled.locked_segments, "initial_request"]
        : reconciled.locked_segments;

    const fallbackMessages = currentTitle ? [currentTitle] : [];
    const merged = mergeTitle({
      currentTitle: effectiveCurrentTitle,
      locks: effectiveLocks,
      wholeProtected: false,
      args,
      language: activeLanguage,
      maxBytes: config.maxTitleBytes,
      messages: fallbackMessages,
      statusMode: config.statusMode,
      customStatuses: config.customStatuses,
    });

    if (merged.error) {
      saveState(file, reconciled);
      const errorMap = {
        status: activeText.statusInvalid,
        progress: activeText.progressEmpty,
        separator: activeText.separator,
        length: activeText.length,
        whole: activeText.wholeFreeform,
      };
      return {
        ok: false,
        code: `invalid_${merged.error}`,
        message: errorMap[merged.error] ?? `Invalid title (${merged.error})`,
      };
    }

    reconciled.observed_turn_count = turnCount;
    if (summaryAutoLockedBefore) {
      reconciled.summary_auto_locked = true;
    }

    const userLocked = reconciled.locked_segments.map((segment) =>
      segment === "initial_request" ? "summary" : segment,
    );
    const summaryAutoLockedAfter =
      reconciled.summary_auto_locked ||
      shouldAutoLockSummary({
        status: merged.parts[0],
        summary: merged.parts[1],
        turnCount,
        language: merged.language,
      });

    const responseText = MESSAGES[merged.language] ?? activeText;
    if (merged.title === currentTitle) {
      reconciled.last_applied_title = merged.title;
      reconciled.pending_title = null;
      reconciled.pending_summary_auto_lock = false;
      reconciled.summary_auto_locked = summaryAutoLockedAfter;
      reconciled.language = merged.language;
      saveState(file, reconciled);
      cleanupStaleStates(dataDir, activeBase);
      return {
        ok: true,
        changed: false,
        applied: "none",
        title: merged.title,
        locked: userLocked,
        summaryAutoLocked: summaryAutoLockedAfter,
        language: merged.language,
        message: responseText.unchanged(merged.title, userLocked, summaryAutoLockedAfter),
      };
    }

    // 优先尝试官方单步直写（Antigravity 等 ACP 驱动）
    if (bridge.canDirectWrite(env)) {
      const direct = bridge.renameThreadDirect({
        threadId: rawThreadId,
        title: merged.title,
        env,
      });
      if (direct?.ok) {
        const appliedTitle = direct.title || merged.title;
        reconciled.last_applied_title = appliedTitle;
        reconciled.pending_title = null;
        reconciled.pending_summary_auto_lock = false;
        reconciled.summary_auto_locked = summaryAutoLockedAfter;
        reconciled.language = merged.language;
        saveState(file, reconciled);
        cleanupStaleStates(dataDir, activeBase);
        return {
          ok: true,
          changed: true,
          applied: "direct",
          title: appliedTitle,
          locked: userLocked,
          summaryAutoLocked: summaryAutoLockedAfter,
          language: merged.language,
          truncated: Boolean(merged.truncated),
          message: responseText.updatedDirect(
            appliedTitle,
            userLocked,
            Boolean(merged.truncated),
            summaryAutoLockedAfter,
          ),
        };
      }
    }

    // 保底：双步官方桥接（记录 pending_title 与 pending_summary_auto_lock 而不覆盖基线，彻底防止漏调误锁）
    reconciled.pending_title = merged.title;
    reconciled.pending_summary_auto_lock = summaryAutoLockedAfter;
    reconciled.language = merged.language;
    saveState(file, reconciled);
    cleanupStaleStates(dataDir, activeBase);
    return {
      ok: true,
      changed: true,
      applied: "pending_agent_call",
      nextAction: {
        tool: "t3_thread_update",
        arguments: { action: "rename", title: merged.title },
      },
      title: merged.title,
      locked: userLocked,
      summaryAutoLocked: summaryAutoLockedAfter,
      language: merged.language,
      truncated: Boolean(merged.truncated),
      message: responseText.pendingApply(
        merged.title,
        userLocked,
        Boolean(merged.truncated),
        summaryAutoLockedAfter,
      ),
    };
  });
}
