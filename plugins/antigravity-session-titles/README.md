# Antigravity Session Titles

为 Google Antigravity（Antigravity 2.0 桌面端、Antigravity IDE、Antigravity CLI `agy`）维护可选中文或英文的三段式会话标题：`状态｜会话摘要｜当前进展`。

## 工作方式

- 插件安装在 `~/.gemini/config/plugins/antigravity-session-titles/`，由 Antigravity 自动发现并启用，不修改 `~/.gemini/config/config.json`。
- `SessionStart` 钩子记录新会话基线标记，用于区分 Antigravity 首轮自动起名与历史旧会话标题。
- `rules/AGENTS.md` 随插件自动生效，引导智能体在理解需求后与阶段变化时调用 `scripts/set-title.mjs`。
- `PreToolUse` 钩子对 `run_command` 做严格白名单校验：仅对纯净的本插件 `set-title.mjs` 返回 `decision: "allow"` 免除审批弹窗；对所有其他命令保持空输出（0 字节）以透传宿主默认权限策略。
- `scripts/set-title.mjs` 通过官方 `ConversationService/GetConversation` 与 `UpdateConversation` 完成子代理跳过、段锁对账、首轮自动起名守卫与侧边栏标题即时刷新。
