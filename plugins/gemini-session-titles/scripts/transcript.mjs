/**
 * 开源 Gemini CLI 会话记录（transcript_path）的只读提取与安全 summary 落盘。
 * 兼容单文件 JSON（session-*.json）与追加日志 JSONL（.jsonl）两种格式。
 */

import fs from "node:fs";
import path from "node:path";
import { normalizeText } from "./title.mjs";

function writeAtomically(filePath, content) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  const mode = fs.existsSync(filePath) ? fs.statSync(filePath).mode & 0o777 : 0o600;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode, flag: "wx" });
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

function extractTextFromMessage(message) {
  if (!message || typeof message !== "object") {
    return "";
  }
  const role = message.type || message.role || "";
  if (role !== "user") {
    return "";
  }
  if (typeof message.content === "string") {
    return message.content.trim();
  }
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (typeof message.text === "string") {
    return message.text.trim();
  }
  return "";
}

/** 读取会话记录中的现有 summary 与人类用户消息列表。 */
export function readTranscriptInfo(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string" || !fs.existsSync(transcriptPath)) {
    return { format: "missing", summary: "", userMessages: [] };
  }
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return { format: "error", summary: "", userMessages: [] };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { format: "empty", summary: "", userMessages: [] };
  }
  const isJsonlExt = path.extname(transcriptPath).toLowerCase() === ".jsonl";

  // 1. 非 .jsonl 文件优先尝试标准单对象 JSON（session-*.json）
  if (!isJsonlExt && trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const userMessages = Array.isArray(parsed.messages)
          ? parsed.messages.map(extractTextFromMessage).filter(Boolean)
          : [];
        const summary = typeof parsed.summary === "string" ? normalizeText(parsed.summary) : "";
        return { format: "json", summary, userMessages };
      }
    } catch {
      // 可能是多行 JSONL，继续往下解析
    }
  }

  // 2. 尝试 JSONL（每行一个 JSON 对象）
  const lines = raw.split(/\r?\n/).filter((line) => line.trim());
  const records = [];
  for (const line of lines) {
    try {
      const item = JSON.parse(line);
      if (item && typeof item === "object" && !Array.isArray(item)) {
        records.push(item);
      } else {
        return { format: "unknown", summary: "", userMessages: [] };
      }
    } catch {
      return { format: "unknown", summary: "", userMessages: [] };
    }
  }
  if (records.length === 0) {
    return { format: "empty", summary: "", userMessages: [] };
  }
  let summary = "";
  const userMessages = [];
  for (const record of records) {
    if (typeof record.summary === "string" && record.summary.trim()) {
      summary = normalizeText(record.summary);
    }
    const text = extractTextFromMessage(record);
    if (text) {
      userMessages.push(text);
    }
  }
  return { format: "jsonl", summary, userMessages };
}

/**
 * 仅在会话退出（SessionEnd）等安全时机，将最终三段式标题原子同步到会话记录的 summary 字段。
 * 绝不破坏原始消息内容，也绝不向 JSONL 追加未知事件类型。
 */
export function writeTranscriptSummary(transcriptPath, title) {
  const safeTitle = normalizeText(title);
  if (!safeTitle || !transcriptPath || !fs.existsSync(transcriptPath)) {
    return { updated: false, reason: "missing" };
  }
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return { updated: false, reason: "read_error" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { updated: false, reason: "empty" };
  }
  const isJsonlExt = path.extname(transcriptPath).toLowerCase() === ".jsonl";

  // 单文件 JSON：绝不对 .jsonl 文件执行多行格式化写回
  if (!isJsonlExt && trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        ("sessionId" in parsed || Array.isArray(parsed.messages))
      ) {
        if (parsed.summary === safeTitle) {
          return { updated: false, reason: "unchanged" };
        }
        parsed.summary = safeTitle;
        writeAtomically(transcriptPath, `${JSON.stringify(parsed, null, 2)}\n`);
        return { updated: true, format: "json" };
      }
    } catch {
      // 继续检查 JSONL
    }
  }

  // JSONL：仅当首行是包含 sessionId 或 summary 的元数据对象时，保守以单行更新首行 summary
  if (isJsonlExt || trimmed.includes("\n")) {
    const lines = raw.split(/\r?\n/);
    const firstIndex = lines.findIndex((line) => line.trim().length > 0);
    if (firstIndex === -1) {
      return { updated: false, reason: "empty" };
    }
    try {
      const header = JSON.parse(lines[firstIndex]);
      if (
        header &&
        typeof header === "object" &&
        !Array.isArray(header) &&
        ("sessionId" in header || "summary" in header)
      ) {
        if (header.summary === safeTitle) {
          return { updated: false, reason: "unchanged" };
        }
        header.summary = safeTitle;
        lines[firstIndex] = JSON.stringify(header);
        const content = `${lines.join("\n").replace(/\n*$/, "")}\n`;
        writeAtomically(transcriptPath, content);
        return { updated: true, format: "jsonl" };
      }
    } catch {
      return { updated: false, reason: "unparseable" };
    }
  }

  return { updated: false, reason: "unsupported_format" };
}
