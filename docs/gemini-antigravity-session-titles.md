# Antigravity 与开源 Gemini CLI 会话标题适配方案

> 结论先行：Google 体系下存在两款不同架构的产品——**Antigravity**（桌面端 / IDE / `agy` CLI）与开源 **Gemini CLI**（`gemini` 命令）。两者都采用纯 Node.js 20+（零第三方依赖）与「状态｜会话摘要｜当前进展」三段式模型，但各自贴合宿主原生扩展机制：
>
> - **Antigravity**：安装原生插件至 `~/.gemini/config/plugins/antigravity-session-titles/`（`plugin.json` + 根目录 `hooks.json` + `rules/AGENTS.md`）。经本机 `hub-2.35.2` 探针与真机实测：钩子子进程不含 `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`，而智能体的 `run_command` 完整具备上述环境变量；且 `PreToolUse` 对无关命令输出 `{}` 会被宿主判定为拒绝，而**空输出（0 字节，退出码 0）**则透传宿主默认策略。因此采用 **常驻规则 + `set-title.mjs`（调用官方 `ConversationService`）+ `PreToolUse` 白名单免弹窗（无关命令空输出透传）+ `SessionStart` 新会话标记**。
> - **开源 Gemini CLI**：安装原生扩展至 `~/.gemini/extensions/gemini-session-titles/`（`gemini-extension.json` + `hooks/hooks.json` + `GEMINI.md`）。通过扩展内嵌的零依赖 Stdio MCP 工具 `set_session_title` 提交标题，实时刷新终端窗口标题（`/dev/tty` OSC 0），`AfterAgent` 兜底首轮纯聊天，`SessionEnd` 将最终三段标题原子写回会话记录的 `summary` 字段。

---

## 1. 本机实测证据（Antigravity `hub-2.35.2`）

在落地前对当前 Antigravity 运行环境执行了只读接口与钩子探针验证：

1. **`ConversationService` 官方接口在 `run_command` 中可用**：
   - `GetConversation` 返回 `id`、`metadata.parentConversationId`、`metadata.rootConversationId`、`metadata.projectId`、`annotations.title`、`state.summary`。
   - 新会话启动几十秒内，Antigravity 会后台异步写入一个非三段式的自动标题到 `annotations.title`，且没有 `source: user | auto` 来源标记。
   - 子代理会话的 `metadata.parentConversationId` 非空且 `metadata.rootConversationId !== id`，据此可精准跳过。
   - 无项目会话的 `metadata.projectId` 为 `"outside-of-project"`，标题本身不带工作树或目录前缀。
2. **生命周期钩子环境变量实测结果**：
   - 在临时探针插件中观测 `SessionStart`、`PreInvocation`、`PostToolUse`：
   - 钩子子进程仅收到 `ANTIGRAVITY_CONVERSATION_ID`、`PLUGIN_DATA`、`PLUGIN_ROOT`，**不包含** `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`。
   - `PostToolUse` 中的 `toolCall.name` 为原生工具名（如 `read_file`、`run_command`）。
   - 子代理会话同样会触发全局插件的生命周期钩子。
   - **真机重要发现**：执行 `~/.gemini/config/...` 下的脚本会触发 `Allow run session helper script?` 审批弹窗，且弹窗按完整命令行记忆（参数变化会再次弹窗）。在 `PreToolUse` 钩子中，对无关命令输出 `{}` 会被宿主当作拒绝（`tool call denied by pre-tool hook`），而**保持空输出（0 字节，退出码 0）**则透传宿主默认权限策略；因此仅对纯净的 `set-title.mjs` 返回 `{"decision":"allow"}` 即可同时实现“零弹窗 + 不拦截普通命令”。
3. **官方插件约束**：
   - 原生插件的 `hooks.json` 必须位于插件根目录（不是 `hooks/hooks.json`）。
   - 严禁手改 `~/.gemini/config/config.json`（该文件存储权限授权与用户设置，手改会丢失状态且不热加载）；放入 `~/.gemini/config/plugins/<dir>/` 即可自动发现并默认启用。

---

## 2. Antigravity 插件设计（`plugins/antigravity-session-titles/`）

| 组件 | 职责 |
| --- | --- |
| `plugin.json` | 原生插件清单，声明名称与元信息，自动出现在 Customizations 页面。 |
| `hooks.json` | 注册 `SessionStart`（标记新会话）与 `PreToolUse`（仅对本插件纯净的 `set-title.mjs` 返回 `allow`，其他命令空输出透传）。 |
| `rules/AGENTS.md` | 随插件启停的常驻规则，不修改用户全局 `GEMINI.md` / `AGENTS.md`，也不往对话轨迹反复注入 `systemMessage`。 |
| `scripts/title.mjs` | 三段式纯函数（与 DSH / T3 一致的「会话摘要」模型、推荐状态词典 + 受控自由短语护栏、可选 `strict` 模式与 `customStatuses`、UTF-8 安全截断）。 |
| `scripts/state.mjs` | 会话状态持久化（`~/.gemini/antigravity-session-titles/state/<id>.json`）、原子锁目录、段锁对账与首轮自动起名守卫。 |
| `scripts/api.mjs` | 基于 Node.js 原生 `fetch` 的 `ConversationService` 客户端，严禁在日志或报错中输出 CSRF 令牌。 |
| `scripts/set-title.mjs` | 命令行改名入口：锁内拉取当前标题与跳过子代理 → 读状态对账 → 合并段锁与字节预算 → 调用 `UpdateConversation` 即时刷新侧边栏。 |
| `scripts/hook.mjs` | `SessionStart` 写入 `session_started_by_plugin: true`；`PreToolUse` 严格词法校验并只放行纯净 `set-title.mjs`，无关命令或异常时保持空输出（0 字节）不阻断。 |

### 关键保护机制

- **区分新会话自动起名 vs 历史旧会话**：只有经过 `SessionStart` 登记的新会话才允许首轮覆盖非三段标题；安装前已存在的历史会话默认保守整名保护（手动改成三段式后恢复）。
- **首轮自动起名守卫（`auto_name_guard`）**：首次成功写入三段标题后开启一次性守卫；若短时间内被 Antigravity 后台异步起名覆盖成非三段标题，下一次调用自动恢复一次并关闭守卫；此后出现的非三段修改一律视为用户手动改为自由格式并整名保护。
- **沙箱降级提示**：若终端沙箱拦截对 `localhost:$PORT` 的 HTTP 请求（403 / `not allowed for HTTP`），给出明确提示且不泄露任何令牌。

---

## 3. 开源 Gemini CLI 扩展设计（`plugins/gemini-session-titles/`）

| 组件 | 职责 |
| --- | --- |
| `gemini-extension.json` | 标准扩展清单（`name` 与目录名一致），绑定 `GEMINI.md` 与本地 Stdio MCP 服务。 |
| `GEMINI.md` | 常驻提示规则，引导智能体在理解需求后和阶段变化时调用 `set_session_title`。 |
| `hooks/hooks.json` | 注册 `SessionStart`、`BeforeAgent`、`AfterAgent`、`SessionEnd` 四个钩子。 |
| `scripts/mcp-server.mjs` | 零依赖 Stdio JSON-RPC 2.0 MCP 服务，暴露 `set_session_title` 工具（避免写入工作区外文件被权限拦截或污染项目 `git status`）。 |
| `scripts/terminal.mjs` | 向 `/dev/tty` 写入 OSC 0 控制序列即时刷新终端窗口标题，剥离所有控制字符防注入；非交互终端静默跳过。 |
| `scripts/transcript.mjs` | 只读提取与安全写回会话记录 `summary`（兼容单文件 `session-*.json` 与新版 `.jsonl` 首行元数据）。 |
| `scripts/hook.mjs` | 严格只向 stdout 输出 JSON：`SessionStart` 登记活跃会话映射并注入上下文；`AfterAgent` 在首轮纯聊天未调工具时自动兜底；`SessionEnd` 在会话退出后原子落盘 `summary`。 |

---

## 4. 安装、卸载与环境变量

```bash
# 仅安装 Antigravity 插件
npx --yes github:panda-z519/agent-session-titles --antigravity --lang zh

# 仅安装开源 Gemini CLI 扩展
npx --yes github:panda-z519/agent-session-titles --gemini --lang zh

# 同时安装双端（支持简写 --agy / --gemini-cli）
npx --yes github:panda-z519/agent-session-titles --agy --gemini --lang zh

# 卸载
npx --yes github:panda-z519/agent-session-titles --remove-antigravity
npx --yes github:panda-z519/agent-session-titles --remove-gemini
```

环境变量覆盖（也用于隔离测试）：
- `GEMINI_CONFIG_DIR`：Antigravity 全局配置目录（默认 `~/.gemini/config`）
- `ANTIGRAVITY_TITLE_DATA_DIR`：Antigravity 状态目录（默认 `~/.gemini/antigravity-session-titles`）
- `GEMINI_CLI_HOME`：开源 Gemini CLI 目录（默认 `~/.gemini`）
- `GEMINI_TITLE_DATA_DIR`：开源 Gemini CLI 状态目录（默认 `<GEMINI_CLI_HOME>/gemini-session-titles`）

---

## 5. 验证清单与已知限制

### 自动化验证（已接入 `npm test`）
- `tests/antigravity-plugin.test.cjs`：覆盖 `title.mjs` 一致性、模拟 `ConversationService` 全流程（自动起名接管、一次性恢复、并发调用、段锁、自由格式保护与恢复、历史会话保护、子代理跳过、403 沙箱不泄露令牌）以及 `PreToolUse` 白名单防注入与无关命令空输出透传测试。
- `tests/gemini-plugin.test.cjs`：覆盖 `SessionStart`/`BeforeAgent`/`AfterAgent`/`SessionEnd`、Stdio MCP 协议、模拟 TTY OSC 写入与控制字符过滤、JSON 与 JSONL `summary` 落盘和外部段锁。
- `tests/installer-gemini-antigravity.test.cjs`：覆盖参数解析、双端隔离安装/切换语言/保留 `config.json` 与 `settings.json`/卸载。

### 已知限制与真机核对项
- **Antigravity**：在严格终端沙箱禁止回环端口（`localhost`）访问的模式下，`run_command` 内的 `set-title.mjs` 无法连接 `ConversationService`，需要在沙箱外执行或放行本地接口。
- **开源 Gemini CLI**：
  1. 默认 `ui.dynamicWindowTitle: true` 会不断覆写终端标题，建议在 `~/.gemini/settings.json` 中将其设为 `false`（安装器只读提醒，不擅自改写用户配置）。
  2. 老版本如关闭了 `tools.enableHooks`，需手动设为 `true`。
  3. 持久化 `summary` 在 `SessionEnd` 写回，避免运行中与 `ChatRecordingService` 争用同一份文件；本机暂未安装 `gemini` 可执行文件，装机后需按 `gemini --list-sessions` 与 `/resume` 做一次真机交互复测。
