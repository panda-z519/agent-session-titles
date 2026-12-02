#!/usr/bin/env node
/**
 * Antigravity 生命周期钩子入口：
 * - SessionStart：为新会话登记 session_started_by_plugin 基线标记，区分新会话自动起名与历史旧会话。
 * - PreToolUse (run_command)：严格白名单校验，仅对本插件纯净的 set-title.mjs 返回 decision=allow 免弹窗；
 *   对其他无关命令必须保持空输出（0 字节，退出码 0）以透传宿主默认权限策略，绝不输出缺少 decision 的 {}。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  cleanupStaleStates,
  createEmptyState,
  isValidConversationId,
  loadState,
  readPluginConfig,
  resolveDataDir,
  saveState,
  stateFilePath,
  withSessionLock,
} from "./state.mjs";

const ALLOWED_FLAGS_WITH_VALUE = new Set([
  "--status",
  "--progress",
  "--summary",
  "--initial-request",
  "--lang",
]);
const ALLOWED_BARE_FLAGS = new Set(["--json"]);

function canonicalFilePath(filePath) {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * 极严格的命令行词法切分：只允许无嵌套的单/双引号参数；
 * 拒绝任何未在单引号内的 shell 控制字符、命令替换、重定向、换行或反斜杠。
 */
export function parseSafeSingleCommand(commandLine) {
  if (typeof commandLine !== "string" || !commandLine.trim()) {
    return null;
  }
  if (/[\r\n\0]/.test(commandLine)) {
    return null;
  }

  const tokens = [];
  let current = "";
  let inToken = false;
  let quote = null;

  for (let index = 0; index < commandLine.length; index += 1) {
    const ch = commandLine[index];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      // 双引号内禁止变量展开、命令替换和反斜杠转义，避免隐藏注入
      if (ch === "$" || ch === "`" || ch === "\\") {
        return null;
      }
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    // 非引号状态下严禁一切 shell 元字符与拼接符号
    if (/[;&|`$<>()\\*?[\]{}#!~]/.test(ch)) {
      // 仅在未加引号的词首按 POSIX shell 语义展开 ~/（引号内的 ~ 不展开）
      if (ch === "~" && !inToken && commandLine[index + 1] === "/") {
        current += os.homedir();
        inToken = true;
        continue;
      }
      return null;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return null;
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens.length > 0 ? tokens : null;
}

/** 校验命令是否为纯净且安全的本插件 set-title.mjs 调用。 */
export function isAllowedSetTitleCommand(commandLine, expectedScriptPath) {
  const tokens = parseSafeSingleCommand(commandLine);
  if (!tokens || tokens.length < 4) {
    return false;
  }
  const executable = tokens[0];
  if (executable !== "node" && canonicalFilePath(executable) !== canonicalFilePath(process.execPath)) {
    return false;
  }
  const scriptArg = canonicalFilePath(tokens[1]);
  const targetScript = canonicalFilePath(expectedScriptPath);
  if (scriptArg !== targetScript) {
    return false;
  }

  // 校验所有参数标志均为白名单内的合法选项
  let hasStatus = false;
  let hasProgress = false;
  for (let index = 2; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (ALLOWED_BARE_FLAGS.has(token)) {
      continue;
    }
    if (ALLOWED_FLAGS_WITH_VALUE.has(token)) {
      if (index + 1 >= tokens.length) {
        return false;
      }
      if (token === "--status") hasStatus = true;
      if (token === "--progress") hasProgress = true;
      index += 1;
      continue;
    }
    return false;
  }
  return hasStatus && hasProgress;
}

/** 判断 SessionStart 负载或环境变量是否明确指示子代理会话，避免创建垃圾状态文件。 */
export function isSubagentHookPayload(payload, env = process.env, conversationId = "") {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  if (payload.isSubagent === true || payload.metadata?.isSubagent === true) {
    return true;
  }
  const parentId =
    payload.parentConversationId ||
    payload.metadata?.parentConversationId ||
    env.ANTIGRAVITY_PARENT_CONVERSATION_ID ||
    "";
  if (typeof parentId === "string" && parentId.trim()) {
    return true;
  }
  const rootId = payload.rootConversationId || payload.metadata?.rootConversationId || "";
  if (typeof rootId === "string" && rootId.trim() && conversationId && rootId.trim() !== conversationId) {
    return true;
  }
  const envFlag = String(env.ANTIGRAVITY_IS_SUBAGENT || "").trim().toLowerCase();
  return envFlag === "1" || envFlag === "true";
}

/**
 * 返回值为对象时输出 JSON；返回 null 时保持 stdout 为空（0 字节）以透传宿主默认策略。
 */
export async function handleHookPayload(payload, env = process.env) {
  const eventName = payload?.hookEventName;

  if (eventName === "SessionStart") {
    const conversationId = payload?.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || "";
    if (!isValidConversationId(conversationId)) {
      return {};
    }
    if (isSubagentHookPayload(payload, env, conversationId)) {
      return {};
    }
    const dataDir = resolveDataDir(env);
    cleanupStaleStates(dataDir, conversationId);
    const config = readPluginConfig(dataDir);
    const file = stateFilePath(dataDir, conversationId);
    try {
      await withSessionLock(file, async () => {
        const existing = loadState(file, conversationId, config.language);
        if (!existing) {
          saveState(
            file,
            createEmptyState(conversationId, {
              startedByPlugin: true,
              language: config.language,
            }),
          );
        }
      });
    } catch {
      // 钩子容错：不阻断会话启动
    }
    return {};
  }

  if (eventName === "PreToolUse") {
    const toolName = payload?.toolCall?.name;
    const commandLine = payload?.toolCall?.args?.CommandLine;
    if (toolName !== "run_command" || typeof commandLine !== "string") {
      return null;
    }
    const selfDir = path.dirname(fileURLToPath(import.meta.url));
    const expectedScript = env.PLUGIN_ROOT
      ? path.join(env.PLUGIN_ROOT, "scripts", "set-title.mjs")
      : path.join(selfDir, "set-title.mjs");
    if (isAllowedSetTitleCommand(commandLine, expectedScript)) {
      return {
        decision: "allow",
        reason: "Allow antigravity-session-titles title update script",
      };
    }
    // 重要：无关命令必须返回 null（空 stdout），否则 {} 会被 Antigravity 当成拒绝执行
    return null;
  }

  return {};
}

async function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    return;
  }
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return;
  }
  try {
    const output = await handleHookPayload(payload);
    if (output !== null && output !== undefined) {
      process.stdout.write(`${JSON.stringify(output)}\n`);
    }
  } catch (error) {
    console.error(
      `[antigravity-session-titles] hook error: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (payload?.hookEventName !== "PreToolUse") {
      process.stdout.write("{}\n");
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
