/**
 * 开源 Gemini CLI 会话状态、活跃会话映射、文件锁与标题合并逻辑。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MESSAGES } from "./messages.mjs";
import { writeTerminalTitle } from "./terminal.mjs";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_STATUS_MODE,
  SEGMENTS,
  STATUSES,
  diffSegments,
  fallbackTitle,
  mergeTitle,
  normalizeCustomStatuses,
  parseTitle,
  shouldAutoLockSummary,
  shouldLockSummaryBeforeMerge,
} from "./title.mjs";
import { readTranscriptInfo, writeTranscriptSummary } from "./transcript.mjs";
export { cleanupStaleStates } from "./cleanup.mjs";

export const STATE_VERSION = 1;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const LOCK_TIMEOUT_MS = 3000;
const LOCK_STALE_MS = 15000;
const LOCK_RETRY_MS = 40;
const MAX_STORED_MESSAGES = 20;

export function resolveDataDir(env = process.env) {
  const configured = env.GEMINI_TITLE_DATA_DIR;
  if (configured) {
    if (configured === "~") return os.homedir();
    if (configured.startsWith(`~${path.sep}`)) {
      return path.join(os.homedir(), configured.slice(2));
    }
    return path.resolve(configured);
  }
  const geminiHome = env.GEMINI_CLI_HOME
    ? path.resolve(env.GEMINI_CLI_HOME.replace(/^~(?=\/|$)/, os.homedir()))
    : path.join(os.homedir(), ".gemini");
  return path.join(geminiHome, "gemini-session-titles");
}

export function isValidSessionId(id) {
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
      // 忽略清理失败
    }
    throw error;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withSessionLock(lockTargetPath, work) {
  const lockDir = `${lockTargetPath}.lock`;
  fs.mkdirSync(path.dirname(lockTargetPath), { recursive: true, mode: 0o700 });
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
      // 忽略清理失败
    }
  }
}

export function stateFilePath(dataDir, sessionId) {
  if (!isValidSessionId(sessionId)) {
    throw new Error(`invalid session_id: ${sessionId}`);
  }
  return path.join(dataDir, "state", `${sessionId}.json`);
}

export function createEmptyState(sessionId, { language = "zh", cwd = "", transcriptPath = "" } = {}) {
  return {
    version: STATE_VERSION,
    session_id: sessionId,
    language,
    cwd,
    transcript_path: transcriptPath,
    last_applied_title: null,
    locked_segments: [],
    summary_auto_locked: false,
    user_turn_count: 0,
    whole_name_protected: false,
    protection_reason: null,
    user_messages: [],
    updated_at: new Date().toISOString(),
  };
}

export function loadState(filePath, sessionId, defaults = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.version === STATE_VERSION &&
      parsed.session_id === sessionId
    ) {
      return {
        ...createEmptyState(sessionId, defaults),
        ...parsed,
        summary_auto_locked: Boolean(parsed.summary_auto_locked),
        user_turn_count:
          typeof parsed.user_turn_count === "number" && parsed.user_turn_count >= 0
            ? parsed.user_turn_count
            : 0,
        locked_segments: SEGMENTS.filter(
          (segment) => Array.isArray(parsed.locked_segments) && parsed.locked_segments.includes(segment),
        ),
        user_messages: Array.isArray(parsed.user_messages) ? parsed.user_messages : [],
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
    user_turn_count:
      typeof state.user_turn_count === "number" && state.user_turn_count >= 0
        ? state.user_turn_count
        : 0,
    locked_segments: SEGMENTS.filter((segment) => state.locked_segments.includes(segment)),
    user_messages: (state.user_messages ?? []).slice(-MAX_STORED_MESSAGES),
    updated_at: new Date().toISOString(),
  };
  writeFileAtomically(filePath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

function canonicalDirPath(dirPath) {
  if (!dirPath || typeof dirPath !== "string") {
    return "";
  }
  const resolved = path.resolve(dirPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** 维护工作目录到活跃会话的映射，供 MCP 工具在未传 session_id 时自动解析。 */
export async function recordActiveSession(dataDir, { sessionId, cwd, transcriptPath }) {
  if (!isValidSessionId(sessionId)) {
    return;
  }
  const indexFile = path.join(dataDir, "active-sessions.json");
  await withSessionLock(indexFile, async () => {
    let data = { byCwd: {}, latest: null };
    try {
      const parsed = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      if (parsed && typeof parsed === "object") {
        data = {
          byCwd: parsed.byCwd && typeof parsed.byCwd === "object" ? parsed.byCwd : {},
          latest: parsed.latest ?? null,
        };
      }
    } catch {
      // 首次写入或文件损坏时重建索引
    }
    const entry = {
      session_id: sessionId,
      cwd: canonicalDirPath(cwd),
      transcript_path: transcriptPath || "",
      updated_at: new Date().toISOString(),
    };
    if (entry.cwd) {
      data.byCwd[entry.cwd] = entry;
    }
    data.latest = entry;
    writeFileAtomically(indexFile, `${JSON.stringify(data, null, 2)}\n`);
  });
}

export function resolveActiveSessionId(dataDir, cwd) {
  const indexFile = path.join(dataDir, "active-sessions.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(indexFile, "utf8"));
    const byCwd = parsed?.byCwd && typeof parsed.byCwd === "object" ? parsed.byCwd : {};
    const normalizedCwd = canonicalDirPath(cwd);
    if (normalizedCwd && byCwd[normalizedCwd]?.session_id) {
      return byCwd[normalizedCwd].session_id;
    }
    // 仅在单项目场景（或未传 cwd）下回退 latest，防止多终端并开时串会话
    const cwdKeys = Object.keys(byCwd);
    if (!normalizedCwd || cwdKeys.length <= 1) {
      return parsed?.latest?.session_id || "";
    }
    return "";
  } catch {
    return "";
  }
}

/**
 * 与会话记录中现有的外部 summary 对账，识别外部手动修改并更新段锁。
 */
export function reconcileWithExternalSummary(inputState, externalSummary) {
  const state = {
    ...inputState,
    locked_segments: [...(inputState.locked_segments ?? [])],
  };
  const current = typeof externalSummary === "string" ? externalSummary.trim() : "";
  if (!current) {
    return state;
  }

  if (state.whole_name_protected) {
    const parsed = parseTitle(current);
    if (parsed) {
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

  if (!state.last_applied_title) {
    const parsed = parseTitle(current);
    if (parsed) {
      state.last_applied_title = current;
      state.language = parsed.language;
      return state;
    }
    // 历史会话已有无插件基线的非三段 summary：保守整名保护
    state.whole_name_protected = true;
    state.protection_reason = "existing_summary_without_baseline";
    state.locked_segments = [...SEGMENTS];
    return state;
  }

  if (current === state.last_applied_title) {
    return state;
  }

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

  if (currentParsed) {
    state.last_applied_title = current;
    state.language = currentParsed.language;
    state.summary_auto_locked = true;
    const validStatuses = STATUSES[currentParsed.language] ?? STATUSES.zh;
    state.locked_segments = validStatuses.includes(currentParsed.parts[0]) ? [] : ["status"];
    return state;
  }

  state.whole_name_protected = true;
  state.protection_reason = "external_summary_unparseable";
  state.locked_segments = [...SEGMENTS];
  return state;
}

/** 由 MCP 工具调用的核心标题更新函数。 */
export async function updateSessionTitle({
  args,
  cwd = process.cwd(),
  env = process.env,
}) {
  const dataDir = resolveDataDir(env);
  const config = readPluginConfig(dataDir);
  const language = config.language;
  const text = MESSAGES[language] ?? MESSAGES.zh;

  const sessionId = (args?.session_id || "").trim() || resolveActiveSessionId(dataDir, cwd);
  if (!isValidSessionId(sessionId)) {
    return { ok: false, code: "no_session", message: text.noSession };
  }

  const file = stateFilePath(dataDir, sessionId);
  return withSessionLock(file, async () => {
    const existing = loadState(file, sessionId, { language, cwd });
    let state = existing ?? createEmptyState(sessionId, { language, cwd });
    let transcriptUserTurns = 0;
    if (state.transcript_path) {
      const info = readTranscriptInfo(state.transcript_path);
      if (info.summary) {
        state = reconcileWithExternalSummary(state, info.summary);
      }
      if (info.userMessages.length > 0) {
        transcriptUserTurns = info.userMessages.length;
        if (state.user_messages.length === 0) {
          state.user_messages = info.userMessages.slice(-MAX_STORED_MESSAGES);
        }
      }
    }

    const activeLanguage = state.language || language;
    const activeText = MESSAGES[activeLanguage] ?? text;

    if (state.whole_name_protected) {
      saveState(file, state);
      return {
        ok: true,
        changed: false,
        protected: true,
        title: state.last_applied_title ?? "",
        locked: ["status", "summary", "progress"],
        message: activeText.whole,
      };
    }

    const observedTurns = Math.max(
      state.user_turn_count || 0,
      state.user_messages.length,
      transcriptUserTurns,
    );
    const turnCount = observedTurns > 0 ? observedTurns : 1;

    const summaryAutoLockedBefore = shouldLockSummaryBeforeMerge({
      currentTitle: state.last_applied_title ?? "",
      summaryAutoLocked: state.summary_auto_locked,
      turnCount,
    });
    const effectiveLocks =
      summaryAutoLockedBefore && !state.locked_segments.includes("initial_request")
        ? [...state.locked_segments, "initial_request"]
        : state.locked_segments;

    const merged = mergeTitle({
      currentTitle: state.last_applied_title,
      locks: effectiveLocks,
      wholeProtected: false,
      args,
      language: activeLanguage,
      maxBytes: config.maxTitleBytes,
      messages: state.user_messages,
      statusMode: config.statusMode,
      customStatuses: config.customStatuses,
    });

    if (merged.error) {
      saveState(file, state);
      const errorMap = {
        status: activeText.statusInvalid,
        progress: activeText.progressEmpty,
        separator: activeText.separator,
        length: activeText.length,
        whole: activeText.whole,
      };
      return {
        ok: false,
        code: `invalid_${merged.error}`,
        message: errorMap[merged.error] ?? `Invalid title (${merged.error})`,
      };
    }

    state.user_turn_count = Math.max(state.user_turn_count || 0, observedTurns);
    if (summaryAutoLockedBefore) {
      state.summary_auto_locked = true;
    }

    const userLocked = state.locked_segments.map((segment) =>
      segment === "initial_request" ? "summary" : segment,
    );
    const summaryAutoLockedAfter =
      state.summary_auto_locked ||
      shouldAutoLockSummary({
        status: merged.parts[0],
        summary: merged.parts[1],
        turnCount,
        language: merged.language,
      });

    const responseText = MESSAGES[merged.language] ?? activeText;
    const changed = merged.title !== state.last_applied_title;
    state.last_applied_title = merged.title;
    state.summary_auto_locked = summaryAutoLockedAfter;
    state.language = merged.language;
    saveState(file, state);
    const ttyResult = writeTerminalTitle(merged.title, env);

    return {
      ok: true,
      changed,
      title: merged.title,
      locked: userLocked,
      summaryAutoLocked: summaryAutoLockedAfter,
      language: merged.language,
      terminalUpdated: ttyResult.written,
      message: changed
        ? responseText.updated(merged.title, userLocked, summaryAutoLockedAfter)
        : responseText.unchanged(merged.title, userLocked, summaryAutoLockedAfter),
    };
  });
}

/** 回合结束兜底：如果本会话尚无标题，用确定性三段式兜底补齐并刷新终端。 */
export async function ensureFallbackTitle({ sessionId, prompt, env = process.env }) {
  if (!isValidSessionId(sessionId)) {
    return null;
  }
  const dataDir = resolveDataDir(env);
  const config = readPluginConfig(dataDir);
  const file = stateFilePath(dataDir, sessionId);
  return withSessionLock(file, async () => {
    const state = loadState(file, sessionId, { language: config.language });
    if (!state || state.whole_name_protected || state.last_applied_title) {
      return state?.last_applied_title ?? null;
    }
    const messages = [...state.user_messages];
    if (typeof prompt === "string" && prompt.trim() && !messages.includes(prompt.trim())) {
      messages.push(prompt.trim());
    }
    const title = fallbackTitle(messages, config.language, config.maxTitleBytes);
    if (!title) {
      return null;
    }
    state.user_messages = messages;
    state.last_applied_title = title;
    state.language = config.language;
    saveState(file, state);
    writeTerminalTitle(title, env);
    return title;
  });
}

/** 会话结束落盘：把最终三段标题原子写回 transcript_path 的 summary 字段。 */
export async function persistTitleOnSessionEnd({ sessionId, transcriptPath, env = process.env }) {
  if (!isValidSessionId(sessionId)) {
    return { updated: false, reason: "invalid_session" };
  }
  const dataDir = resolveDataDir(env);
  const config = readPluginConfig(dataDir);
  const file = stateFilePath(dataDir, sessionId);
  return withSessionLock(file, async () => {
    const state = loadState(file, sessionId, { language: config.language });
    if (!state || state.whole_name_protected || !state.last_applied_title) {
      return { updated: false, reason: "no_managed_title" };
    }
    const targetTranscript = transcriptPath || state.transcript_path;
    if (!targetTranscript) {
      return { updated: false, reason: "no_transcript" };
    }
    return writeTranscriptSummary(targetTranscript, state.last_applied_title);
  });
}
