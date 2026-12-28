/**
 * 状态目录惰性清理工具：
 * - 按 24 小时节流；
 * - 超过 7 天仍从未写入过标题的空状态直接删除；
 * - 超过 30 天未更新的历史状态自动清理，避免目录无限膨胀。
 */

import fs from "node:fs";
import path from "node:path";

const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const STALE_STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMPTY_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function cleanupStaleStates(
  dataDir,
  activeFileBase = "",
  { nowMs = Date.now(), force = false } = {},
) {
  const stateDir = path.join(dataDir, "state");
  if (!fs.existsSync(stateDir)) {
    return 0;
  }
  const markerFile = path.join(dataDir, ".last-cleanup");
  if (!force) {
    try {
      const markerStat = fs.statSync(markerFile);
      if (nowMs - markerStat.mtimeMs < CLEANUP_INTERVAL_MS) {
        return 0;
      }
    } catch {
      // 首次清理
    }
  }
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(markerFile, `${Math.floor(nowMs)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    return 0;
  }

  let removed = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(stateDir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!name.endsWith(".json")) {
      continue;
    }
    if (activeFileBase && name === `${activeFileBase}.json`) {
      continue;
    }
    const fullPath = path.join(stateDir, name);
    try {
      const stat = fs.statSync(fullPath);
      const ageMs = nowMs - stat.mtimeMs;
      if (ageMs >= STALE_STATE_TTL_MS) {
        fs.unlinkSync(fullPath);
        removed += 1;
        continue;
      }
      if (ageMs >= EMPTY_STATE_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
        if (
          parsed &&
          typeof parsed === "object" &&
          !parsed.last_applied_title &&
          !parsed.pending_title
        ) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      }
    } catch {
      // 忽略并发清理或权限异常
    }
  }
  return removed;
}
