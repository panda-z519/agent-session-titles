# 交给 Agent 安装 / Install with an Agent

将下面对应的文字发给有本机终端权限的 Agent。Agent 可以替你运行命令；Codex 首次加载插件钩子时，应用仍可能要求你亲自检查并信任。[官方钩子说明](https://learn.chatgpt.com/docs/hooks)

## 中文指令

> 请安装 https://github.com/panda-z519/agent-session-titles 的会话标题插件。目标客户端是 **Codex 和 Claude Code**，标题语言是 **中文**。先检查 `codex`、`claude`、Node.js 20+ 和 Python 3.11+ 是否可用，再运行 `npx --yes github:panda-z519/agent-session-titles --both --lang zh --migrate`。如果只需 Codex，把 `--both` 改成 `--codex`；只需 Claude Code，改成 `--claude`。`--migrate` 会备份配置并只移除旧标题钩子的注册条目。插件钩子会自动注入标题规则，不要另外往全局 `AGENTS.md`、`CLAUDE.md` 手写规则；安装器输出中若提示这两个文件有疑似冲突的标题规则行，把行号和内容报告给我，由我决定是否删除，不要自行修改。安装后检查输出、语言配置与旧钩子迁移结果；失败时给出具体原因和已完成的步骤。提醒我重启客户端，并在 Codex 要求时让我亲自检查并信任新钩子。不要把隔离环境通过当成真实桌面端生效的证据。

## DeepSeek Harness 指令

> 请安装 https://github.com/panda-z519/agent-session-titles 的 DeepSeek Harness 会话标题插件，标题语言是 **中文**。先检查 `dsh` 命令和 `~/.dsh/profiles` 是否存在，再运行 `npx --yes github:panda-z519/agent-session-titles --dsh --lang zh`。安装器会把 `dsh-session-titles` 复制到 `~/.dsh/plugins/`，并在目标 profile 的 `cordis.patch.yml` 用户层写入受管块：禁用内置 `session-title-llm` 和 `optional-session-title-all-prompts`，用相对路径插入插件。不要同时用 bundle 安装同一个插件；如果我要求插件出现在 DSH 插件页，就改用组合包方式：删掉受管块、运行 `dsh plugin --profile <profile> add "link:$HOME/.dsh/plugins/dsh-session-titles"`、把 `dsh-session-titles` 放在 `dsh.profile.bundles` 末尾，再重启。安装后检查受管块、备份文件和 `dsh --profile web --dump-config` 输出；桌面端 `--dump-config` 会被拒绝（`dsh plugin` 可用），报告跳过校验即可。提醒我重启 DeepSeek Harness，并新建本地会话说一条具体需求，确认侧边栏出现三段式标题、Agent 进入下一阶段后标题会更新；组合包方式下还要确认插件页「已安装插件」出现「会话标题」卡片。卸载用 `--remove-dsh`（组合包方式改为 `dsh plugin … remove` 并从 bundles 移除），不要只关闭插件行。

## Antigravity 与开源 Gemini CLI 指令

> 请安装 https://github.com/panda-z519/agent-session-titles 的 **Antigravity**（和/或开源 **Gemini CLI**）会话标题插件，标题语言是 **中文**。先检查 Node.js 20+ 是否可用，再按需要运行 `npx --yes github:panda-z519/agent-session-titles --antigravity --lang zh`（只装 Antigravity）或 `npx --yes github:panda-z519/agent-session-titles --gemini --lang zh`（只装开源 Gemini CLI），也可以同时传入 `--agy --gemini`。不要修改 `~/.gemini/config/config.json` 或擅自改写 `~/.gemini/settings.json`；若安装器提示全局规则文件有疑似冲突的标题规则行，或提示在 `~/.gemini/settings.json` 中关闭 `ui.dynamicWindowTitle`，把详情报告给我由我决定。完成后提醒我：Antigravity 新开一个会话即可生效（可在 Customizations 页面查看），开源 Gemini CLI 需重启 `gemini` 后验证。卸载分别使用 `--remove-antigravity` 和 `--remove-gemini`。

## T3 Code 指令

> 请安装 https://github.com/panda-z519/agent-session-titles 的 **T3 Code** 会话标题插件，标题语言是 **中文**。先检查 Node.js 20+ 和 `~/.t3` 目录是否存在，再运行 `npx --yes github:panda-z519/agent-session-titles --t3 --lang zh`（如果你在 T3 Code 会话内且拥有 `t3_mcp_server_update` 工具，也可以先复制插件文件并由该官方工具注册 `agent-session-titles` Stdio MCP 服务）。完成后提醒我在 T3 Code 中新开一个主线程验证 `set_session_title` 工具，跨 Antigravity / Codex / Claude Code 等 Provider 均自动生效。卸载使用 `--remove-t3`。

## English instructions

> Install the session title plugin from https://github.com/panda-z519/agent-session-titles for **Codex and Claude Code**, with **English** titles. Check that `codex`, `claude`, Node.js 20+, and Python 3.11+ are available. Run `npx --yes github:panda-z519/agent-session-titles --both --lang en --migrate`. For Codex only, replace `--both` with `--codex`; for Claude Code only, use `--claude`. The `--migrate` option backs up settings and removes only legacy session title hook registrations. The plugin hooks inject the title rules automatically, so do not add handwritten rules to global `AGENTS.md` or `CLAUDE.md`. If the installer reports possibly conflicting title-rule lines in those files, report the line numbers and content to me and let me decide whether to remove them; do not edit them yourself. Check the command output, saved language selection, and migration result. If installation fails, report the exact reason and what completed. Tell me to restart the clients and let me review and trust Codex hooks if the app asks. Do not claim that an isolated test proves the desktop title has changed.

## DeepSeek Harness instructions

> Install the DeepSeek Harness session title plugin from https://github.com/panda-z519/agent-session-titles with **English** titles. Check that the `dsh` command and `~/.dsh/profiles` exist, then run `npx --yes github:panda-z519/agent-session-titles --dsh --lang en`. The installer copies `dsh-session-titles` to `~/.dsh/plugins/` and writes a managed block into each target profile's `cordis.patch.yml` user layer: disable the built-in `session-title-llm` and `optional-session-title-all-prompts`, and insert the plugin by relative path. Do not also install the same plugin as a bundle; if I want it listed in the DSH plugin page, use the bundle path instead: delete the managed block, run `dsh plugin --profile <profile> add "link:$HOME/.dsh/plugins/dsh-session-titles"`, keep `dsh-session-titles` last in `dsh.profile.bundles`, then restart. After installation, check the managed block, backups, and the `dsh --profile web --dump-config` output; `--dump-config` is refused for the desktop profile (`dsh plugin` still works), so report it as skipped. Tell me to restart DeepSeek Harness and open a new local session with a concrete request; confirm the sidebar shows a three-part title and that it updates when the agent moves to the next phase, and with the bundle path that the plugin page lists a "Session titles" card under Installed plugins. Uninstall with `--remove-dsh` (for the bundle path, `dsh plugin … remove` plus removing it from `bundles`), not by disabling only the plugin row.

## Antigravity & Gemini CLI instructions

> Install the **Antigravity** and/or open-source **Gemini CLI** session title plugin from https://github.com/panda-z519/agent-session-titles with **English** titles. Check that Node.js 20+ is available, then run `npx --yes github:panda-z519/agent-session-titles --antigravity --lang en` (Antigravity only), `npx --yes github:panda-z519/agent-session-titles --gemini --lang en` (Gemini CLI only), or both with `--agy --gemini`. Do not edit `~/.gemini/config/config.json` or `~/.gemini/settings.json`; if the installer reports possibly conflicting global rule lines or recommends setting `ui.dynamicWindowTitle` to `false`, report those findings to me. Tell me that Antigravity picks up the plugin in a new conversation right away (visible on the Customizations page) and Gemini CLI needs a restart. Uninstall with `--remove-antigravity` or `--remove-gemini`.

## T3 Code instructions

> Install the **T3 Code** session title plugin from https://github.com/panda-z519/agent-session-titles with **English** titles. Check that Node.js 20+ and `~/.t3` exist, then run `npx --yes github:panda-z519/agent-session-titles --t3 --lang en` (or register the copied `mcp-server.mjs` via `t3_mcp_server_update` when running inside a T3 Code thread). Tell me to open a new root thread in T3 Code to verify `set_session_title` across all providers. Uninstall with `--remove-t3`.

## 语言与目标 / Language and target

| 参数 | 作用 |
| --- | --- |
| `--codex` | 仅安装 Codex / Codex only |
| `--claude` | 仅安装 Claude Code / Claude Code only |
| `--both` | 同时安装两个客户端 / both clients |
| `--dsh` | 安装 DeepSeek Harness / install DeepSeek Harness |
| `--dsh-profile <name>` | 指定 DSH profile，可重复 / target a DSH profile (repeatable) |
| `--antigravity` / `--agy` | 安装 Antigravity 原生插件 / install Antigravity native plugin |
| `--gemini` / `--gemini-cli` | 安装开源 Gemini CLI 扩展 / install Gemini CLI extension |
| `--t3` / `--t3-code` | 安装 T3 Code 环境级 MCP 插件 / install T3 Code environment MCP plugin |
| `--all` | 多端一起安装（自动纳入已检测到的 Antigravity / Gemini CLI / T3 Code） / install all clients |
| `--remove-dsh` | 只删除 DSH 受管块和插件副本 / remove only the DSH managed block and plugin copy |
| `--remove-antigravity` | 只删除 Antigravity 插件副本 / remove Antigravity plugin copy |
| `--remove-gemini` | 只删除 Gemini CLI 扩展副本 / remove Gemini CLI extension copy |
| `--remove-t3` | 只删除 T3 Code 插件副本与受管 MCP 条目 / remove T3 Code plugin copy and managed MCP entry |
| `--lang zh` | 中文标题 / Chinese titles |
| `--lang en` | 英文标题 / English titles |
| `--migrate` | 备份并迁移旧标题钩子 / back up and migrate legacy title hooks |
| `--rules` | 在全局规则文件写入托管标题规则块 / write a managed title-rules block to global rules files |
| `--remove-rules` | 只删除托管标题规则块 / remove only the managed title-rules block |

首次安装不指定 `--lang` 时使用中文；再次运行不指定时保留已选语言。安装器只适用于运行在用户本机、具有终端和文件访问能力的 Agent。远端或纯聊天 Agent 无法替用户安装本地插件。
