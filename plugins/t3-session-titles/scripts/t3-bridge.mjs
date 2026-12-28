/**
 * T3 Code 只读线程查询与官方写入桥接层。
 *
 * 原则：
 * 1. 严禁直接写入 statev2.sqlite；仅以只读 URI（?mode=ro）辅助读取 titleRenamed 与 lineage。
 * 2. 写入只走 T3 Code 官方 acp-mcp-call -> t3_thread_update 接口；不具备 ACP 环境变量时返回降级，由上层走双步官方桥接。
 * 3. 严禁在日志或报错中输出 T3_ACP_MCP_AUTHORIZATION。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_%.-]{0,255}$/;
const SQLITE_TIMEOUT_MS = 3000;
const CLI_TIMEOUT_MS = 6000;
const DIRECT_WRITE_TIMEOUT_MS = 10000;

export function isValidThreadId(id) {
  return typeof id === "string" && THREAD_ID_PATTERN.test(id) && !id.includes("..");
}

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith(`~${path.sep}`)) return path.join(os.homedir(), value.slice(2));
  return path.resolve(value);
}

export function resolveT3Home(env = process.env) {
  if (env.T3CODE_HOME) {
    return expandHome(env.T3CODE_HOME);
  }
  return path.join(os.homedir(), ".t3");
}

export function resolveT3CliPath(env = process.env) {
  if (env.T3CODE_CLI_PATH && fs.existsSync(env.T3CODE_CLI_PATH)) {
    return env.T3CODE_CLI_PATH;
  }
  const fallback = path.join(resolveT3Home(env), "bin", "t3");
  if (fs.existsSync(fallback)) {
    return fallback;
  }
  return null;
}

export function resolveStateDbPath(env = process.env) {
  return path.join(resolveT3Home(env), "userdata", "statev2.sqlite");
}

export function isSubagentPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  const lineage = payload.lineage && typeof payload.lineage === "object" ? payload.lineage : null;
  if (
    lineage?.parentThreadId ||
    lineage?.relationshipToParent === "subagent" ||
    lineage?.sideChat === true ||
    lineage?.workflowStep === true
  ) {
    return true;
  }
  if (payload.parentThreadId || payload.relationshipToParent === "subagent") {
    return true;
  }
  if (payload.delegatedFrom && typeof payload.delegatedFrom === "object") {
    return true;
  }
  return false;
}

function toReadOnlySqliteUri(dbPath) {
  const normalized = path.resolve(dbPath).replaceAll("\\", "/");
  const encoded = normalized.replaceAll("%", "%25").replaceAll("?", "%3F").replaceAll("#", "%23");
  return `file:${encoded}?mode=ro`;
}

/**
 * 以只读模式查询 statev2.sqlite 中指定线程的投影 JSON。
 * 使用十六进制字面量匹配 thread_id，彻底避免 SQL 字符串拼接注入。
 */
export function readThreadFromSqlite({ threadId, env = process.env, execFileSyncImpl = execFileSync }) {
  if (!isValidThreadId(threadId)) {
    return null;
  }
  const dbPath = resolveStateDbPath(env);
  if (!fs.existsSync(dbPath)) {
    return null;
  }
  const hexId = Buffer.from(threadId, "utf8").toString("hex").toUpperCase();
  const uri = toReadOnlySqliteUri(dbPath);
  const queryWithRuns = `SELECT json_object('payload', t.payload_json, 'runCount', (SELECT count(*) FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id)) FROM orchestration_v2_projection_threads t WHERE hex(t.thread_id) = '${hexId}' LIMIT 1;`;
  const queryPayloadOnly = `SELECT payload_json FROM orchestration_v2_projection_threads WHERE hex(thread_id) = '${hexId}' LIMIT 1;`;
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  const sqliteArgs = (sql) => [
    "-init",
    nullDevice,
    "-cmd",
    ".timeout 2000",
    "-batch",
    "-noheader",
    uri,
    sql,
  ];
  const execOpts = {
    encoding: "utf8",
    timeout: SQLITE_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  };

  let raw = "";
  let runCount = null;
  let hasCombined = false;
  try {
    raw = String(execFileSyncImpl("sqlite3", sqliteArgs(queryWithRuns), execOpts) ?? "").trim();
    hasCombined = true;
  } catch {
    // 最小测试库或旧结构可能不含 orchestration_v2_projection_runs，优雅回退单表查询
    try {
      raw = String(execFileSyncImpl("sqlite3", sqliteArgs(queryPayloadOnly), execOpts) ?? "").trim();
    } catch {
      return null;
    }
  }
  if (!raw) {
    return null;
  }
  try {
    let payload;
    if (hasCombined) {
      const wrapper = JSON.parse(raw);
      if (typeof wrapper?.runCount === "number" && Number.isFinite(wrapper.runCount)) {
        runCount = wrapper.runCount;
      }
      payload = typeof wrapper?.payload === "string" ? JSON.parse(wrapper.payload) : wrapper?.payload;
    } else {
      payload = JSON.parse(raw);
    }
    if (!payload || typeof payload !== "object") {
      return null;
    }
    return {
      threadId,
      title: typeof payload.title === "string" ? payload.title.trim() : "",
      titleRenamed: typeof payload.titleRenamed === "boolean" ? payload.titleRenamed : null,
      isSubagent: isSubagentPayload(payload),
      parentThreadId: payload?.lineage?.parentThreadId ?? null,
      relationshipToParent: payload?.lineage?.relationshipToParent ?? null,
      runCount,
      source: "sqlite",
    };
  } catch {
    return null;
  }
}

/** 通过官方 `t3 thread show --messages 0 --json <threadId>` 读取线程快照。 */
export function readThreadFromCli({ threadId, env = process.env, execFileSyncImpl = execFileSync }) {
  if (!isValidThreadId(threadId)) {
    return null;
  }
  const cliPath = resolveT3CliPath(env);
  if (!cliPath) {
    return null;
  }
  try {
    const stdout = execFileSyncImpl(cliPath, ["thread", "show", "--messages", "0", "--json", "--", threadId], {
      encoding: "utf8",
      timeout: CLI_TIMEOUT_MS,
      env: { ...env, T3CODE_HOME: resolveT3Home(env) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(typeof stdout === "string" ? stdout.trim() : "");
    const thread = parsed?.thread;
    if (!thread || typeof thread !== "object") {
      return null;
    }
    return {
      threadId,
      title: typeof thread.title === "string" ? thread.title.trim() : "",
      titleRenamed: typeof thread.titleRenamed === "boolean" ? thread.titleRenamed : null,
      isSubagent: isSubagentPayload(thread),
      parentThreadId: thread.parentThreadId ?? null,
      relationshipToParent: thread.relationshipToParent ?? null,
      runCount: typeof thread.runCount === "number" ? thread.runCount : null,
      source: "cli",
    };
  } catch {
    return null;
  }
}

/** 读取线程快照：优先快速只读 SQLite（带精确 titleRenamed），信息不完整或缺失时合并/回退官方 CLI。 */
export function readThreadSnapshot({ threadId, env = process.env, execFileSyncImpl = execFileSync }) {
  const fromSqlite = readThreadFromSqlite({ threadId, env, execFileSyncImpl });
  if (fromSqlite) {
    if (fromSqlite.titleRenamed !== null && fromSqlite.title) {
      return fromSqlite;
    }
    const fromCli = readThreadFromCli({ threadId, env, execFileSyncImpl });
    if (!fromCli) {
      return fromSqlite;
    }
    return {
      ...fromSqlite,
      title: fromSqlite.title || fromCli.title,
      titleRenamed: fromSqlite.titleRenamed ?? fromCli.titleRenamed,
      isSubagent: fromSqlite.isSubagent || fromCli.isSubagent,
      parentThreadId: fromSqlite.parentThreadId ?? fromCli.parentThreadId,
      relationshipToParent: fromSqlite.relationshipToParent ?? fromCli.relationshipToParent,
      runCount: fromCli.runCount ?? fromSqlite.runCount,
      source: "sqlite+cli",
    };
  }
  return readThreadFromCli({ threadId, env, execFileSyncImpl });
}

export function canDirectWrite(env = process.env) {
  return Boolean(
    env &&
      typeof env.T3_ACP_MCP_NODE === "string" &&
      env.T3_ACP_MCP_NODE.trim() &&
      typeof env.T3_ACP_MCP_ENDPOINT === "string" &&
      env.T3_ACP_MCP_ENDPOINT.trim() &&
      typeof env.T3_ACP_MCP_AUTHORIZATION === "string" &&
      env.T3_ACP_MCP_AUTHORIZATION.trim(),
  );
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function redactSecret(text, secret) {
  if (typeof text !== "string") return "";
  if (typeof secret !== "string") return text;
  const trimmed = secret.trim();
  if (!trimmed) return text;
  const candidates = new Set([trimmed]);
  const bearerMatch = trimmed.match(/^bearer\s+(.+)$/iu);
  if (bearerMatch && bearerMatch[1].trim()) {
    candidates.add(bearerMatch[1].trim());
  }
  let output = text;
  // 按长度降序替换，先遮蔽完整的 "Bearer <token>" 再遮蔽裸 "<token>"
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  for (const item of sorted) {
    output = output.replace(new RegExp(escapeRegExp(item), "giu"), "[REDACTED]");
  }
  return output;
}

/**
 * 通过 T3 Code 官方 ACP 桥接器单步调用 t3_thread_update(action:'rename')。
 * 成功返回 { ok: true, title }；失败返回脱敏后的 { ok: false, error }。
 */
export function renameThreadDirect({
  threadId,
  title,
  env = process.env,
  execFileSyncImpl = execFileSync,
}) {
  if (!canDirectWrite(env)) {
    return { ok: false, code: "direct_write_unavailable", error: "ACP direct write env unavailable" };
  }
  const args = [];
  if (env.T3_ACP_MCP_ENTRYPOINT && env.T3_ACP_MCP_ENTRYPOINT.trim()) {
    args.push(env.T3_ACP_MCP_ENTRYPOINT);
  }
  const payload = { action: "rename", title };
  if (threadId && isValidThreadId(threadId)) {
    payload.threadId = threadId;
  }
  args.push("acp-mcp-call", "t3_thread_update", JSON.stringify(payload));

  try {
    const stdout = execFileSyncImpl(env.T3_ACP_MCP_NODE, args, {
      encoding: "utf8",
      timeout: DIRECT_WRITE_TIMEOUT_MS,
      env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const raw = typeof stdout === "string" ? stdout.trim() : "";
    if (!raw) {
      return { ok: false, code: "empty_response", error: "Empty response from acp-mcp-call" };
    }
    const parsed = JSON.parse(raw);
    if (parsed?.isError) {
      const msg = parsed?.content?.[0]?.text || "t3_thread_update returned error";
      return {
        ok: false,
        code: "mcp_error",
        error: redactSecret(String(msg), env.T3_ACP_MCP_AUTHORIZATION),
      };
    }
    const appliedTitle =
      typeof parsed?.structuredContent?.title === "string"
        ? parsed.structuredContent.title
        : title;
    return { ok: true, title: appliedTitle };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: "direct_write_failed",
      error: redactSecret(rawMessage, env.T3_ACP_MCP_AUTHORIZATION),
    };
  }
}

export function createDefaultBridge() {
  return {
    readThreadSnapshot,
    canDirectWrite,
    renameThreadDirect,
  };
}
