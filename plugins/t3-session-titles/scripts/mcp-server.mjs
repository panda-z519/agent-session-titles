#!/usr/bin/env node
/**
 * T3 Code 极简零依赖 Stdio MCP 服务器，暴露 set_session_title 工具。
 * 由 T3 Code 环境级 mcpServers 统一分发至所有 Provider（Antigravity / Codex / Claude Code 等）。
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { MESSAGES } from "./messages.mjs";
import { readPluginConfig, resolveDataDir, updateThreadTitle } from "./state.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "t3-session-titles", version: "0.10.0" };

export function buildToolDefinition(language) {
  const text = MESSAGES[language] ?? MESSAGES.zh;
  return {
    name: "set_session_title",
    description: text.toolDescription,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["status", "progress"],
      properties: {
        status: { type: "string", description: text.statusDescription },
        progress: { type: "string", description: text.progressDescription },
        summary: { type: "string", description: text.summaryDescription },
        initial_request: { type: "string", description: text.legacyInitialDescription },
        thread_id: { type: "string", description: text.threadIdDescription },
      },
    },
  };
}

export async function handleJsonRpcRequest(message, { env = process.env, bridge } = {}) {
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: message?.id ?? null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  // 通知消息不需要响应
  if (message.id === undefined) {
    return null;
  }

  const { id, method, params } = message;
  if (typeof method !== "string" || method.length === 0) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    const config = readPluginConfig(resolveDataDir(env));
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: [buildToolDefinition(config.language)],
      },
    };
  }

  if (method === "tools/call") {
    if (params?.name !== "set_session_title") {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown tool: ${params?.name}` },
      };
    }
    const outcome = await updateThreadTitle({
      args: params?.arguments ?? {},
      env,
      ...(bridge ? { bridge } : {}),
    });
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: !outcome.ok,
        content: [{ type: "text", text: outcome.message }],
      },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function safeWriteStdout(payload) {
  if (process.stdout.destroyed || !process.stdout.writable) {
    return;
  }
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // 对端关闭管道时忽略写入错误
  }
}

function startStdioServer() {
  process.stdout.on("error", (error) => {
    if (error?.code === "EPIPE") {
      process.exit(0);
    }
  });

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();

  rl.on("line", (line) => {
    queue = queue
      .then(async () => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }
        let message;
        try {
          message = JSON.parse(trimmed);
        } catch {
          safeWriteStdout({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          });
          return;
        }
        try {
          const response = await handleJsonRpcRequest(message);
          if (response !== null) {
            safeWriteStdout(response);
          }
        } catch (error) {
          safeWriteStdout({
            jsonrpc: "2.0",
            id: message?.id ?? null,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })
      .catch(() => {
        // 隔离异常，避免 Promise 链永久 rejected 导致后续请求中断
      });
  });
}

function isExecutedDirectly() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  startStdioServer();
}
