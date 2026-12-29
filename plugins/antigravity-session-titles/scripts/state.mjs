/**
 * Antigravity 会话标题状态管理：文件锁、配置读取、段锁对账与首轮自动起名守卫。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_STATUS_MODE,
  SEGMENTS,
  STATUSES,
  diffSegments,
  normalizeCustomStatuses,
  parseTitle,
} from "./title.mjs";
export { cleanupStaleStates } from "./cleanup.mjs";

export const STATE_VERSION = 1;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const LOCK_TIMEOUT_MS = 3000;
const LOCK_STALE_MS = 15000;
const LOCK_RETRY_MS = 40;

export function resolveDataDir(env = process.env) {
  const configured = env.ANTIGRAVITY_TITLE_DATA_DIR;
  if (configured) {
    if (configured === "~") return os.homedir();
    if (configured.startsWith(`~${path.sep}`)) {
      return path.join(os.homedir(), configured.slice(2));
    }
    return path.resolve(configured);
  }
  return path.join(os.homedir(), ".gemini", "antigravity-session-titles");
}

export function isValidConversationId(id) {
  return typeof id === "string" && SESSION_ID_PATTERN.test(id);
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

/** 使用原子锁目录串行化同一会话的状态读写，避免并发踩踏。 */
export async function withSessionLock(stateFile, work) {
  const lockDir = `${stateFile}.lock`;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;

  while (!acquired) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      acquired = true;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      // 回收意外崩溃残留的陈旧锁目录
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
      fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // 忽略释放锁时的清理错误
    }
  }
}

export function stateFilePath(dataDir, conversationId) {
  if (!isValidConversationId(conversationId)) {
    throw new Error(`invalid conversationId: ${conversationId}`);
  }
  return path.join(dataDir, "state", `${conversationId}.json`);
}

export function createEmptyState(conversationId, { startedByPlugin = false, language = "zh" } = {}) {
  return {
    version: STATE_VERSION,
    conversation_id: conversationId,
    language,
    session_started_by_plugin: Boolean(startedByPlugin),
    last_applied_title: null,
    locked_segments: [],
    summary_auto_locked: false,
    observed_turn_count: 0,
    whole_name_protected: false,
    protection_reason: null,
    auto_name_guard: false,
    updated_at: new Date().toISOString(),
  };
}

export function loadState(filePath, conversationId, language = "zh") {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.version === STATE_VERSION &&
      parsed.conversation_id === conversationId
    ) {
      return {
        ...createEmptyState(conversationId, { language }),
        ...parsed,
        summary_auto_locked: Boolean(parsed.summary_auto_locked),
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
    summary_auto_locked: Boolean(state.summary_auto_locked),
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
 * 将当前 Antigravity 可见标题（annotations.title）与本地基线对账，更新段锁和保护状态。
 * 纯函数：返回更新后的新状态对象。
 */
export function reconcileState(inputState, currentTitle, defaultLanguage) {
  const state = {
    ...inputState,
    locked_segments: [...(inputState.locked_segments ?? [])],
  };
  const current = typeof currentTitle === "string" ? currentTitle.trim() : "";

  // 已处于整名保护：只有因自由格式触发保护，且用户改回合法三段式时才恢复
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
      // 恢复时，若用户写了白名单之外的状态词则视为手动锁定状态段
      const validStatuses = STATUSES[parsed.language] ?? STATUSES.zh;
      state.locked_segments = validStatuses.includes(parsed.parts[0]) ? [] : ["status"];
      state.auto_name_guard = false;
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
      // 已经是合法三段式，当作初始基线纳入管理
      state.last_applied_title = current;
      state.language = parsed.language;
      return state;
    }
    if (state.session_started_by_plugin) {
      // 插件安装后新开的会话：Antigravity 后台异步自动起名，允许首次接管覆盖
      return state;
    }
    // 历史旧会话且已有非三段名称：没有安全基线，保守整名保护
    state.whole_name_protected = true;
    state.protection_reason = "existing_title_without_baseline";
    state.locked_segments = [...SEGMENTS];
    return state;
  }

  // 场景 B：插件曾成功写入过标题，且当前标题未变
  if (current === state.last_applied_title) {
    // 确认标题稳定保留，解除一次性自动起名守卫
    state.auto_name_guard = false;
    return state;
  }

  // 场景 C：当前标题与上次写入不一致（被外部改动或被后台自动起名覆盖）
  const currentParsed = parseTitle(current);
  const expectedParsed = parseTitle(state.last_applied_title);

  if (currentParsed && expectedParsed && currentParsed.language === expectedParsed.language) {
    for (const segment of diffSegments(expectedParsed, currentParsed)) {
      if (!state.locked_segments.includes(segment)) {
        state.locked_segments.push(segment);
      }
    }
    state.last_applied_title = current;
    state.auto_name_guard = false;
    return state;
  }

  if (currentParsed && (!expectedParsed || currentParsed.language !== expectedParsed.language)) {
    // 用户主动切换语言重命名成新的三段式：以新标题为基线继续管理，并保护用户手写中间段与自定义状态词
    state.last_applied_title = current;
    state.language = currentParsed.language;
    state.summary_auto_locked = true;
    const validStatuses = STATUSES[currentParsed.language] ?? STATUSES.zh;
    state.locked_segments = validStatuses.includes(currentParsed.parts[0]) ? [] : ["status"];
    state.auto_name_guard = false;
    return state;
  }

  // 非三段式覆盖：如果仍在首轮自动起名守卫窗口内，允许自动恢复一次
  if (state.auto_name_guard) {
    state.auto_name_guard = false;
    return state;
  }

  // 用户手动改成了自由格式：整名保护
  state.whole_name_protected = true;
  state.protection_reason = "current_title_unparseable";
  state.locked_segments = [...SEGMENTS];
  state.language = state.language || defaultLanguage;
  return state;
}
