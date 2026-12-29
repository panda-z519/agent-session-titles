#!/usr/bin/env node
/**
 * Antigravity 会话标题更新入口。
 * 由智能体通过 run_command 调用，使用官方 ConversationService 原子刷新侧边栏标题。
 */

import { pathToFileURL } from "node:url";
import {
  getConversation,
  isSubagentConversation,
  readRuntimeConnection,
  updateConversationTitle,
} from "./api.mjs";
import { MESSAGES } from "./messages.mjs";
import {
  createEmptyState,
  isValidConversationId,
  loadState,
  readPluginConfig,
  reconcileState,
  resolveDataDir,
  saveState,
  stateFilePath,
  withSessionLock,
} from "./state.mjs";
import { mergeTitle, shouldAutoLockSummary, shouldLockSummaryBeforeMerge } from "./title.mjs";

export function parseCliArgs(argv) {
  const result = {
    status: "",
    progress: "",
    summary: "",
    initial_request: "",
    language: null,
    conversationId: "",
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      result.help = true;
      continue;
    }
    if (token === "--json") {
      result.json = true;
      continue;
    }
    const next = argv[index + 1];
    if (typeof next !== "string") {
      throw new Error(`选项 ${token} 缺少参数值。`);
    }
    if (token === "--status") {
      result.status = next;
      index += 1;
    } else if (token === "--progress") {
      result.progress = next;
      index += 1;
    } else if (token === "--summary") {
      result.summary = next;
      index += 1;
    } else if (token === "--initial-request") {
      result.initial_request = next;
      index += 1;
    } else if (token === "--lang") {
      if (next !== "zh" && next !== "en") {
        throw new Error("--lang 仅支持 zh 或 en。");
      }
      result.language = next;
      index += 1;
    } else if (token === "--conversation-id") {
      result.conversationId = next;
      index += 1;
    } else {
      throw new Error(`不支持的参数：${token}`);
    }
  }
  return result;
}

export async function executeSetTitle({
  args,
  env = process.env,
  fetchImpl = fetch,
}) {
  const dataDir = resolveDataDir(env);
  const config = readPluginConfig(dataDir);
  const language = args.language ?? config.language;
  const text = MESSAGES[language] ?? MESSAGES.zh;

  const conn = readRuntimeConnection(env);
  if (!conn) {
    return { ok: false, code: "missing_env", message: text.missingEnv };
  }
  const conversationId = args.conversationId || conn.conversationId;
  if (!isValidConversationId(conversationId)) {
    return { ok: false, code: "invalid_conversation_id", message: `Invalid conversationId: ${conversationId}` };
  }

  const file = stateFilePath(dataDir, conversationId);
  return withSessionLock(file, async () => {
    let conversation;
    try {
      conversation = await getConversation({
        address: conn.address,
        csrfToken: conn.csrfToken,
        conversationId,
        fetchImpl,
      });
    } catch (error) {
      const message = error?.code === "SANDBOX_OR_NETWORK" ? text.sandboxHint : error.message;
      return { ok: false, code: error?.code || "api_error", message };
    }

    if (isSubagentConversation(conversation)) {
      return {
        ok: true,
        changed: false,
        skipped: "subagent",
        title: conversation?.annotations?.title ?? "",
        locked: [],
        message: text.subagent,
      };
    }

    const existing = loadState(file, conversationId, language);
    const initialState = existing ?? createEmptyState(conversationId, { startedByPlugin: false, language });
    const currentTitle = typeof conversation?.annotations?.title === "string"
      ? conversation.annotations.title.trim()
      : "";
    const hadAppliedBefore = Boolean(initialState.last_applied_title);

    const reconciled = reconcileState(initialState, currentTitle, language);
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

    const apiTurnCount =
      typeof conversation?.state?.turnCount === "number" && conversation.state.turnCount > 0
        ? conversation.state.turnCount
        : typeof conversation?.state?.userMessageCount === "number" &&
            conversation.state.userMessageCount > 0
          ? conversation.state.userMessageCount
          : null;
    const turnCount =
      apiTurnCount !== null
        ? Math.max(reconciled.observed_turn_count || 0, apiTurnCount)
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

    const fallbackMessages =
      typeof conversation?.state?.summary === "string" && conversation.state.summary.trim()
        ? [conversation.state.summary.trim()]
        : [];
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
      reconciled.summary_auto_locked = summaryAutoLockedAfter;
      reconciled.language = merged.language;
      saveState(file, reconciled);
      return {
        ok: true,
        changed: false,
        title: merged.title,
        locked: userLocked,
        summaryAutoLocked: summaryAutoLockedAfter,
        language: merged.language,
        message: responseText.unchanged(merged.title, userLocked, summaryAutoLockedAfter),
      };
    }

    try {
      await updateConversationTitle({
        address: conn.address,
        csrfToken: conn.csrfToken,
        conversationId,
        title: merged.title,
        fetchImpl,
      });
    } catch (error) {
      const message = error?.code === "SANDBOX_OR_NETWORK" ? responseText.sandboxHint : error.message;
      return { ok: false, code: error?.code || "api_error", message };
    }

    reconciled.last_applied_title = merged.title;
    reconciled.summary_auto_locked = summaryAutoLockedAfter;
    reconciled.language = merged.language;
    if (!hadAppliedBefore && reconciled.session_started_by_plugin) {
      // 仅对插件安装后新开会话的首次写入开启一次性自动起名守卫
      reconciled.auto_name_guard = true;
    }
    saveState(file, reconciled);

    return {
      ok: true,
      changed: true,
      title: merged.title,
      locked: userLocked,
      summaryAutoLocked: summaryAutoLockedAfter,
      language: merged.language,
      truncated: Boolean(merged.truncated),
      message: responseText.updated(
        merged.title,
        userLocked,
        Boolean(merged.truncated),
        summaryAutoLockedAfter,
      ),
    };
  });
}

async function main() {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }

  if (args.help) {
    console.log(
      "用法：node set-title.mjs --status <状态> --progress <当前进展> [--summary <会话摘要>] [--lang zh|en] [--json]",
    );
    return;
  }

  let outcome;
  try {
    outcome = await executeSetTitle({ args });
  } catch (error) {
    outcome = {
      ok: false,
      code: "internal_error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (args.json) {
    console.log(JSON.stringify(outcome));
  } else if (outcome.ok) {
    console.log(outcome.message);
  } else {
    console.error(outcome.message);
  }
  if (!outcome.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
