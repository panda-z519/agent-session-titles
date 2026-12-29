#!/usr/bin/env node
/**
 * 开源 Gemini CLI 极简零依赖 Stdio MCP 服务器，暴露 set_session_title 工具。
 */

import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { MESSAGES } from "./messages.mjs";
import { readPluginConfig, resolveDataDir, updateSessionTitle } from "./state.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "gemini-session-titles", version: "0.10.0" };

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
        session_id: { type: "string", description: text.sessionIdDescription },
      },
    },
  };
}

export async function handleJsonRpcRequest(message, { env = process.env, cwd = process.cwd() } = {}) {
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
    const outcome = await updateSessionTitle({
      args: params?.arguments ?? {},
      cwd,
      env,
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

function startStdioServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();

  rl.on("line", (line) => {
    queue = queue.then(async () => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          })}\n`,
        );
        return;
      }
      try {
        const response = await handleJsonRpcRequest(message);
        if (response !== null) {
          process.stdout.write(`${JSON.stringify(response)}\n`);
        }
      } catch (error) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: message?.id ?? null,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          })}\n`,
        );
      }
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioServer();
}
