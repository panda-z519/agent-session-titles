#!/usr/bin/env node
/**
 * 开源 Gemini CLI 生命周期钩子入口（严格遵守 stdout 仅输出 JSON 的协议约束）。
 */

import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { MESSAGES } from "./messages.mjs";
import {
  cleanupStaleStates,
  createEmptyState,
  ensureFallbackTitle,
  isValidSessionId,
  loadState,
  persistTitleOnSessionEnd,
  readPluginConfig,
  reconcileWithExternalSummary,
  recordActiveSession,
  resolveDataDir,
  saveState,
  stateFilePath,
  withSessionLock,
} from "./state.mjs";
import { writeTerminalTitle } from "./terminal.mjs";
import { readTranscriptInfo } from "./transcript.mjs";

export async function handleGeminiHook(payload, env = process.env) {
  const eventName = payload?.hook_event_name || "";
  const sessionId = payload?.session_id || "";
  const cwd = payload?.cwd || "";
  const transcriptPath = payload?.transcript_path || "";

  if (!isValidSessionId(sessionId)) {
    return {};
  }

  const dataDir = resolveDataDir(env);
  const config = readPluginConfig(dataDir);
  const text = MESSAGES[config.language] ?? MESSAGES.zh;
  const file = stateFilePath(dataDir, sessionId);

  if (eventName === "SessionStart") {
    cleanupStaleStates(dataDir, sessionId);
    await recordActiveSession(dataDir, { sessionId, cwd, transcriptPath });
    let state = await withSessionLock(file, async () => {
      let current = loadState(file, sessionId, {
        language: config.language,
        cwd,
        transcriptPath,
      }) ?? createEmptyState(sessionId, { language: config.language, cwd, transcriptPath });
      if (cwd) current.cwd = cwd;
      if (transcriptPath) current.transcript_path = transcriptPath;

      if (current.transcript_path) {
        const info = readTranscriptInfo(current.transcript_path);
        if (info.summary) {
          current = reconcileWithExternalSummary(current, info.summary);
        }
        if (info.userMessages.length > 0 && current.user_messages.length === 0) {
          current.user_messages = info.userMessages;
        }
      }
      return saveState(file, current);
    });

    if (state.last_applied_title) {
      writeTerminalTitle(state.last_applied_title, env);
    }

    const lockedDisplay = state.locked_segments.map((segment) =>
      segment === "initial_request" ? "summary" : segment,
    );
    return {
      hookSpecificOutput: {
        additionalContext: text.sessionContext(sessionId, state.last_applied_title, lockedDisplay),
      },
    };
  }

  if (eventName === "BeforeAgent") {
    await recordActiveSession(dataDir, { sessionId, cwd, transcriptPath });
    const prompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
    await withSessionLock(file, async () => {
      let current = loadState(file, sessionId, {
        language: config.language,
        cwd,
        transcriptPath,
      }) ?? createEmptyState(sessionId, { language: config.language, cwd, transcriptPath });
      if (cwd) current.cwd = cwd;
      if (transcriptPath) current.transcript_path = transcriptPath;
      current.user_turn_count = (current.user_turn_count || 0) + 1;
      if (prompt && !current.user_messages.includes(prompt)) {
        current.user_messages.push(prompt);
      }
      saveState(file, current);
    });
    return {};
  }

  if (eventName === "AfterAgent") {
    const prompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
    await ensureFallbackTitle({ sessionId, prompt, env });
    return {};
  }

  if (eventName === "SessionEnd") {
    await persistTitleOnSessionEnd({ sessionId, transcriptPath, env });
    return {};
  }

  return {};
}

async function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    process.stdout.write("{}\n");
    return;
  }
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    process.stdout.write("{}\n");
    return;
  }
  try {
    const result = await handleGeminiHook(payload);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    console.error(
      `[gemini-session-titles] hook error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.stdout.write("{}\n");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
