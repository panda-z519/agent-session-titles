/**
 * 终端窗口/标签页标题同步：通过 /dev/tty 写入 OSC 0 控制序列。
 * 非交互终端或测试环境静默降级，绝不影响正常流程。
 */

import fs from "node:fs";
import { normalizeText } from "./title.mjs";

export function formatOscTitleSequence(title) {
  const safe = normalizeText(title);
  if (!safe) {
    return "";
  }
  return `\u001B]0;${safe}\u0007`;
}

export function writeTerminalTitle(title, env = process.env) {
  if (env.GEMINI_TITLE_DISABLE_TTY === "1") {
    return { written: false, reason: "disabled" };
  }
  const sequence = formatOscTitleSequence(title);
  if (!sequence) {
    return { written: false, reason: "empty" };
  }
  const target = env.GEMINI_TITLE_TTY || "/dev/tty";
  try {
    const fd = fs.openSync(target, "a");
    try {
      fs.writeSync(fd, sequence, null, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    return { written: true, target };
  } catch (error) {
    return { written: false, reason: error?.code || "unavailable" };
  }
}
