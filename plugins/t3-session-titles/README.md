# T3 Code Session Titles

为 **T3 Code** 的所有 Provider（Antigravity、Codex、Claude Code、OpenCode 等）统一提供零依赖本地 Stdio MCP 工具 `set_session_title`，维护三段式线程标题：

```text
状态｜会话摘要｜当前进展
Building | Session summary | Current progress
```

## 特性

- **一次安装、全 Provider 生效**：通过 T3 Code 环境级 `mcpServers` 统一注入，切换模型或驱动不失效。
- **自适应写入**：Antigravity 等 ACP 驱动自动走官方 `acp-mcp-call` 单步直写；Codex / Claude Code 等非 ACP 驱动通过 `pending_title` 防漏调状态机配合内置 `t3_thread_update` 双步安全落盘。
- **完整状态机**：支持「推荐词典 + 受控自由短语（2–6 字中文 / 1–3 词英文，如 `审查中`、`生产发布中`、`生产验收中`）」（并支持 `config.json` 配置 `statusMode: "strict"` 与 `customStatuses`）、UTF-8 96 字节按段裁剪、基于 `titleRenamed` 的自动标题接管与旧会话保护、用户手改分段锁定、自由格式整名保护与子代理自动跳过。
- **零侵入安全**：严禁直写 `statev2.sqlite`；只读查询严格隔离，绝不记录或泄露任何令牌。

## 安装与卸载

```bash
npx --yes github:panda-z519/agent-session-titles --t3 --lang zh
npx --yes github:panda-z519/agent-session-titles --remove-t3
```

详细原理、实测证据与验证步骤见 [../../docs/t3-session-titles.md](../../docs/t3-session-titles.md)。
