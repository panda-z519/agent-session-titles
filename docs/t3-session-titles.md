# T3 Code 会话标题适配方案

> 结论先行：**不要按 Codex / Claude / Antigravity 逐个底层 Provider 打补丁**。T3 Code 是多 Provider 统一编排宿主，侧边栏标题完全由 T3 宿主维护，与底层各 CLI/IDE 的标题彼此隔离。正确做法是在 T3 Code 宿主层注册一个**环境级零依赖本地 Stdio MCP 插件（`plugins/t3-session-titles/`）**，由 T3 统一分发给所有 Provider，复用本项目的确定性三段式状态机，写入侧采用**「单步直写优先（ACP 驱动）+ 双步官方桥接保底（Codex / Claude 等所有驱动）」**的自适应设计。

本文基于本机实测的 **T3 Code `v0.1.19-nightly.20261227.6872`**（覆盖 Antigravity、Codex、Claude Code 三类驱动）编写。

---

## 1. 本机实测证据

### 1.1 标题存储与底层 Provider 完全解耦

- T3 Code 侧边栏线程标题的唯一事实来源是 T3 服务端投影表 `~/.t3/userdata/statev2.sqlite` 中的 `orchestration_v2_projection_threads`（包含 `title`、`payload_json.titleRenamed`、`payload_json.titleRegeneration`、`payload_json.lineage`），变更通过 WebSocket 实时推送到桌面端 / Web / 移动端。
- 底层 Codex 写 `state_5.sqlite`、Antigravity 调 `ConversationService`、Claude 走 `sessionTitle` 钩子，**均不会刷新 T3 Code 侧边栏**。
- T3 Code 为 Antigravity 维护独立配置目录，并通过 `config/plugins.json` 的 `include_only` 白名单隔离 `~/.gemini/config/plugins/`，原本安装的 `antigravity-session-titles` 不会被加载。
- 调用官方 `t3_thread_update({ action: "rename", title })` 后，实测侧边栏标题即时更新，且数据库 `payload_json.titleRenamed` 立即翻转为 `true`（`1`），T3 自动标题生成不再覆写该线程。

### 1.2 三大驱动的环境级 MCP 实测矩阵

注册临时只读探针 Stdio MCP（探针测试时启用 `eager: true` 观测启动变量）至 T3 `mcpServers` 后，分别在 Antigravity、Codex、Claude Code 三个驱动下实测子进程环境：

| 驱动 | MCP 子进程收到 `T3CODE_THREAD_ID` | MCP 子进程收到 `T3CODE_CLI_PATH` | MCP 子进程收到 `T3_ACP_MCP_*` | Agent 可用内置 `t3_thread_update` |
| --- | :---: | :---: | :---: | :---: |
| Antigravity (`antigravity-client`) | 是 | 是 | 是（4 个变量齐全） | 是 |
| Claude Code (`claude-code`) | 是 | 是 | 否 | 是 |
| Codex (`codex-mcp-client`) | 是 | 否（可回退 `~/.t3/bin/t3`） | 否 | 是 |

关键推论：
1. **三大驱动均按线程拉起环境级 MCP 并注入 `T3CODE_THREAD_ID`**，无需靠 `cwd` 猜测线程，也不存在同目录多开线程串号问题。
2. **Antigravity 等 ACP 驱动**在 MCP 子进程内直接具备 `T3_ACP_MCP_NODE`、`T3_ACP_MCP_ENTRYPOINT`、`T3_ACP_MCP_ENDPOINT`、`T3_ACP_MCP_AUTHORIZATION`，可直接经官方 `acp-mcp-call` 桥接器**单步直写** `t3_thread_update`。
3. **Codex / Claude Code 等非 ACP 驱动**出于安全隔离不向第三方 MCP 暴露内置鉴权，但 Agent 本身均具备内置 `t3_thread_update` 工具，因此 MCP 计算并校验完最终标题后返回结构化指令，由 Agent 调用内置 `t3_thread_update` 完成**双步官方落盘**。

---

## 2. 架构与核心设计（`plugins/t3-session-titles/`）

| 文件 | 职责 |
| --- | --- |
| `scripts/title.mjs` | 三段式标题纯函数（与 DSH / Antigravity / Gemini CLI 一致的推荐状态词典 + 受控自由短语护栏、可选 `strict` 模式与 `customStatuses`、零歧义变体归一化、会话摘要、UTF-8 96 字节预算与按段裁剪）。 |
| `scripts/t3-bridge.mjs` | 只读查询与官方写入桥接：优先只读查询 `statev2.sqlite`（`?mode=ro`，用十六进制字面量绑定 `thread_id` 杜绝 SQL 注入）合并 `t3 thread show --messages 0 --json`，获取 `title`、`titleRenamed`、`lineage`、`runCount`；写入仅走官方 `acp-mcp-call t3_thread_update`，绝不直写 SQLite。 |
| `scripts/state.mjs` | 文件锁、本地状态持久化（`~/.t3/session-titles/state/<id>.json`）、`titleRenamed` 接管判定、`pending_title` 防漏调误锁对账、段锁与自由格式整名保护。 |
| `scripts/mcp-server.mjs` | 零依赖 Stdio JSON-RPC 2.0 MCP 服务，暴露 `set_session_title` 工具，工具描述自带跨 Provider 规则提示。 |
| `scripts/cleanup.mjs` | 24 小时节流的状态目录惰性清理（7 天空状态 / 30 天陈旧状态自动回收）。 |
| `scripts/messages.mjs` | 中英文文案与工具描述模板。 |

### 2.1 `titleRenamed` 精准接管与旧会话保护

- 当本地尚无 `last_applied_title` 基线时：
  - `titleRenamed === false`：可确定当前标题是 T3 自动生成的，即便不是三段式也允许首次安全接管，无需依赖 `SessionStart` 钩子。
  - 当前标题本身已是合法三段式：直接纳入初始基线继续维护。
  - `titleRenamed === true` 且非三段式：说明用户曾经手动重命名过该旧会话，保守整名保护（手动改回三段式后自动恢复）。
  - 无法读取 `titleRenamed`（降级模式）时：仅当 `runCount <= 1` 视为新会话自动标题，否则保守整名保护。

### 2.2 双步桥接的 `pending_title` 防漏调误锁机制

在 Codex / Claude Code 等双步桥接模式下，如果 `set_session_title` 算完新标题后直接覆盖 `last_applied_title`，一旦模型偶发漏调第二步 `t3_thread_update`，下次调用会误以为“用户手动把标题改回去了”从而误锁段。

本方案通过 `pending_title` 彻底消除该竞态：
1. 双步返回时只写入 `pending_title = merged.title`，**不修改 `last_applied_title`**。
2. 下次调用先拿 T3 实时 `currentTitle` 对账：
   - `currentTitle === pending_title` → 第二步已成功落盘，转正 `last_applied_title = pending_title` 并清空 `pending_title`。
   - `currentTitle === last_applied_title`（或无基线且 `titleRenamed === false`）→ 上次第二步漏调，直接清空 `pending_title`，**不锁任何段**。
   - 其他情况 → 用户确实手动修改了标题，清空 `pending_title`，按 `last_applied_title` 执行标准段锁 diff 或自由格式整名保护。

### 2.3 中间段 5 轮定型与实施阶段提前锁定

中间段固定用于概括整个会话的**核心功能改动**（纯问答写核心议题），遵循两级自动锁定规则：
1. **实施阶段提前定型**：一旦状态进入 `开发中`/`测试`/`修复`/`已完成`（英文 `Building`/`Testing`/`Fixing`/`Completed`）且中间段为具体改动描述（非泛泛占位词或脏句），落盘后立即将 `summary_auto_locked` 置为 `true`（双步模式通过 `pending_summary_auto_lock` 在确认落盘后转正）。
2. **满 5 轮硬上限兜底**：从 `orchestration_v2_projection_runs`（或 `t3 thread show`）读取真实对话轮次 `runCount`；达到第 5 轮即定型锁定，第 6 轮起无论模型是否传入新 `summary` 均忽略并保留已定型中间段，仅更新状态与当前进展。用户随时可通过手动改名覆写并进入人工段锁。

### 2.4 子代理与非主线程跳过

依据 `lineage` 中的 `parentThreadId`、`relationshipToParent === "subagent"`、`sideChat`、`workflowStep`、`delegatedFrom`，自动识别子代理和派生非主线程并直接返回 no-op，不污染其标题。

---

## 3. 安装、卸载与环境变量

### CLI 安装（推荐）

```bash
# 安装 T3 Code 插件（默认中文）
npx --yes github:panda-z519/agent-session-titles --t3 --lang zh

# 切换英文
npx --yes github:panda-z519/agent-session-titles --t3 --lang en

# 卸载（保留已有线程标题与状态记录）
npx --yes github:panda-z519/agent-session-titles --remove-t3
```

### 在 T3 Code 内直接交给 Agent 注册 MCP

CLI 安装器会备份 `~/.t3/userdata/settings.json` 并仅增改 `mcpServers["agent-session-titles"]`（记录当前 Node.js 20+ 绝对路径，避免桌面端 GUI PATH 找不到 `node`；按需启动，无需常驻 `eager`）。若希望通过 T3 Code 官方工具注册，可在复制插件后让 Agent 调用 `t3_mcp_server_update` 注册同名 Stdio 服务指向 `~/.t3/plugins/t3-session-titles/scripts/mcp-server.mjs`。

### 环境变量

- `T3CODE_HOME`：T3 Code 数据目录（默认 `~/.t3`）
- `T3_TITLE_DATA_DIR`：本插件配置与状态目录（默认 `<T3CODE_HOME>/session-titles`）

---

## 4. 已知限制

1. **非 ACP 驱动需要双步落盘**：在 Codex / Claude Code 下，环境级 MCP 无法获取内置 `T3_ACP_MCP_*` 鉴权，需由 Agent 紧接调用内置 `t3_thread_update`；当 T3 Code 未来官方提供 `t3 thread rename` CLI 子命令时，插件可直接切换为全驱动单步直写，无需改动安装配置。
2. **首次修改 `settings.json` 需新开会话生效**：新注册的环境级 MCP 会在新建线程或重启 T3 Code 后自动加载。
3. **严禁直写 `statev2.sqlite`**：本插件仅以只读方式（`?mode=ro`）辅助查询 `titleRenamed` 与 `lineage`，所有写入均经官方 `t3_thread_update` 接口完成。
