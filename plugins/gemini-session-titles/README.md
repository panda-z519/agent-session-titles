# Gemini CLI Session Titles

为开源 **Gemini CLI**（`gemini` 命令）维护可选中文或英文的三段式会话标题：`状态｜会话摘要｜当前进展`。

## 工作方式

- 扩展安装在 `~/.gemini/extensions/gemini-session-titles/`，由 Gemini CLI 启动时自动加载。
- 通过 `gemini-extension.json` 注册零依赖本地 Stdio MCP 工具 `set_session_title`，由智能体在理解需求后和阶段变化时提交标题，不污染工作区文件。
- 标题变化时立即向 `/dev/tty` 写入 OSC 0 控制序列刷新终端窗口/标签页标题；`AfterAgent` 钩子负责首轮纯聊天兜底；`SessionEnd` 钩子在会话退出后将最终标题原子写回会话记录的 `summary` 字段（供 `--list-sessions` 与 `/resume` 展示）。
- 若 `~/.gemini/settings.json` 中 `ui.dynamicWindowTitle` 为 `true`，Gemini CLI 会持续覆写终端窗口标题；建议将其设为 `false` 以保留三段式终端标题。
