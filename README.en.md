# Agent Session Titles

[简体中文](README.md) | **English**

[![LINUX DO](https://img.shields.io/badge/LINUX_DO-community-1a1a1a)](https://linux.do)

Automatically maintain three-part titles for local **Codex**, **Claude Code**, **DeepSeek Harness**, **Antigravity**, **Gemini CLI**, and **T3 Code** sessions:

```text
Status | Core change | Current progress
Building | Session titles | Add bilingual support
```

![Session title updating as the conversation progresses in Codex CLI](docs/images/codex-cli-demo.gif)

Codex CLI shown above (Chinese titles): after each turn, the session title in the window title and the bottom status line refreshes immediately.

The middle part describes the **core functional change** of the whole session (or core topic for Q&A). It may be refined within the first **5 turns** and auto-locks once entering implementation/delivery phases (any non-exploratory status such as `Building`, `Reviewing`, `Testing`, `Prod deploy`, `Completed`) with a concrete description or by turn 5—after that, only status and progress update unless you rename it manually. The first status segment uses a **recommended vocabulary + guarded flexible phrase** model: core options are `Chatting`, `Scoping`, `Planning`, `Building`, `Testing`, `Fixing`, `Awaiting confirmation`, `Completed`, and `Paused`, while concise 1–3 word statuses without punctuation (e.g., `Investigating`, `Reviewing`, `Prod deploy`, `Prod QA`, `Operating`, `Blocked`, or 2–6 CJK characters in Chinese) are accepted by default. To enforce a strict allowlist instead, set `"statusMode": "strict"` (and optionally `"customStatuses": [...]`) in the client's `config.json` (or DSH plugin config). If you manually edit one segment, the plugin preserves that segment while continuing to update the others. Manually chosen status words do not have to match the automatic status list. Titles contain only these three parts: worktree and project-less sessions get no extra prefix or directory name. A title whose source or three-part structure cannot be confirmed is preserved as a whole; a name the Claude Code desktop app generates before the first plugin title is confirmed is not treated as a manual edit.

## Install with an Agent

Send the [English Agent installation instructions](AGENT_INSTALL.md#english-instructions) to a Codex or Claude Code Agent with local terminal access. The Agent can check prerequisites, run the installer, inspect any legacy-hook migration, and report the result. You do not need to run terminal commands yourself. Codex may still ask you to review and trust the new hooks in the app.

## Install from your terminal

Requires macOS or Linux, Node.js 20+ (plus Python 3.11+ for Codex and Claude Code), and the client you want to use (`codex`, `claude`, `dsh`, Antigravity, or `gemini`). Choose a target:

```bash
# Auto-detect installed clients; install both when both are available.
npx --yes github:panda-z519/agent-session-titles

# Codex only.
npx --yes github:panda-z519/agent-session-titles --codex

# Claude Code only.
npx --yes github:panda-z519/agent-session-titles --claude

# Require both clients.
npx --yes github:panda-z519/agent-session-titles --both

# DeepSeek Harness only.
npx --yes github:panda-z519/agent-session-titles --dsh --lang en

# Antigravity only (alias --agy).
npx --yes github:panda-z519/agent-session-titles --antigravity --lang en

# Open-source Gemini CLI only (alias --gemini-cli).
npx --yes github:panda-z519/agent-session-titles --gemini --lang en

# T3 Code only (alias --t3-code; covers all providers inside T3 Code).
npx --yes github:panda-z519/agent-session-titles --t3 --lang en
```

New installations default to Chinese. Select English with `--lang en`, or switch back with `--lang zh`. Rerunning the installer without `--lang` keeps the saved choice:

```bash
npx --yes github:panda-z519/agent-session-titles --codex --lang en
npx --yes github:panda-z519/agent-session-titles --claude --lang en
```

If an older standalone `session-title.sh` hook is registered, add `--migrate`. The installer backs up the relevant configuration and removes only matching legacy title-hook registrations; it keeps the old script, unrelated hooks, and session data. Without `--migrate`, installation stops with an explanation. Personal title rules in global `AGENTS.md` or `CLAUDE.md` may also need updating if they require another language or only allow end-of-turn updates. The Agent installation instructions include that check.

### Global rules files

The plugin hooks inject the title rules into every session, so you do **not** need to write them in global `AGENTS.md` (Codex) or `CLAUDE.md` (Claude Code). By default the installer leaves these files unchanged. It scans them for lines that look like handwritten session-title rules and reports their line numbers, so you can review possible duplicates or conflicts.

To also keep the rules in your global rules files, add `--rules`. The installer appends a managed block wrapped in `<!-- agent-session-titles:start -->` and `<!-- agent-session-titles:end -->`, generated in the selected title language, after backing up the file. Later reinstalls refresh an existing block even without `--rules`. To remove the managed block without installing anything:

```bash
npx --yes github:panda-z519/agent-session-titles --remove-rules
```

`--remove-rules` also accepts `--codex` or `--claude`. It removes only the content between the markers and keeps the rest of the file.

The installer copies plugin files to a stable directory under the user's Codex configuration directory and invokes each client's plugin commands. It has no npm `postinstall` script. Restart the affected client after installation. Codex will ask you to [review and trust non-managed hooks](https://learn.chatgpt.com/docs/hooks), including new hook definitions after an update.

### DeepSeek Harness

Requires Node.js 20+ and either the `dsh` command or an existing `~/.dsh`. Install only the DSH plugin:

```bash
npx --yes github:panda-z519/agent-session-titles --dsh --lang en
```

The installer copies `dsh-session-titles` to `~/.dsh/plugins/`, then writes a managed block into each
target profile's `cordis.patch.yml` user layer: it disables the built-in `session-title-llm` and
`optional-session-title-all-prompts` providers and inserts the plugin by relative path. This path does
not use `dsh plugin` and does not edit the profile's `package.json`. The desktop `desktop` profile is
owned by the Electron app and the CLI refuses `--dump-config` for it; `dsh plugin`'s pnpm passthrough
still works, as described below. Restart DeepSeek Harness afterwards.

If the plugin is already installed as a bundle from the plugin page, the installer detects it and writes
only the disable rows; remove the bundle in the plugin page before running `--remove-dsh`.

#### Install it as a bundle (so it shows up in the plugin page)

The same plugin ships a `dsh.bundle.patch`, so it can also be installed as a profile bundle. It then
appears under **Plugins → Installed plugins**, where you can toggle its row, edit `language` /
`maxTitleBytes`, and uninstall it from the page. The managed-block path never shows up there, because it
is not part of the profile's dependency record. Use **one path or the other**, never both:

1. Delete the managed block the installer wrote (the `session-title-llm`,
   `optional-session-title-all-prompts`, and `insert: agent-session-titles` entries in
   `cordis.patch.yml`), otherwise the `agent-session-titles` row is inserted twice;
2. In the plugin page use **Add plugin → Install third-party plugin** with the local directory
   `~/.dsh/plugins/dsh-session-titles`; the equivalent command is
   `dsh plugin --profile <profile> add "link:$HOME/.dsh/plugins/dsh-session-titles"`;
3. Make sure `dsh-session-titles` is at the **end** of `dsh.profile.bundles` in the profile's
   `package.json` — its patch must apply last so it can override the provider that the experimental
   session-titles bundle re-inserts. The plugin page writes this for you; add it manually when you
   install through pnpm only;
4. Restart DeepSeek Harness.

Verified on DSH `0.2.1-rc.5` with the `desktop` and `web` profiles: the composed config disables both
`session-title-llm` and `optional-session-title-all-prompts` (`disabled: true`) and contains exactly one
`agent-session-titles` row. The `web` profile has no experimental session-titles bundle, so the loader
prints an `entry "optional-session-title-all-prompts" not found` note at boot; it is harmless.

- Target a profile with `--dsh-profile web` (repeatable); install all three clients with `--all`.
- Uninstall with `--remove-dsh`; it removes the managed block and plugin copy but keeps existing titles.
- DSH stores titles in the host's `sessionTitle` service as `session/title` events. The plugin adds a
  `set_session_title` tool; the Agent updates it after understanding the request and at phase changes.
- The middle part is a 2–8 word summary of the whole session, not just the first request; the Agent may
  correct it until the user edits that segment manually. Truncated or path-like middles left by older
  versions are corrected on the next message.
- A manual rename locks the edited segments; the next user message or tool call restores the others.
- Status and progress still depend on the Agent calling `set_session_title`; without it the title stays at
  `Chatting | … | Starting`.
- The default title limit is 80 bytes; long titles trim current progress first, then the session summary.

See the [DSH design document](docs/dsh-session-titles.md) for the mechanism, boundaries, and verification.

### Antigravity & Gemini CLI

Requires Node.js 20+ only (no Python required). Install either or both:

```bash
# Antigravity native plugin (Desktop / IDE / agy CLI; alias --agy)
npx --yes github:panda-z519/agent-session-titles --antigravity --lang en

# Open-source Gemini CLI extension (alias --gemini-cli)
npx --yes github:panda-z519/agent-session-titles --gemini --lang en
```

- **Antigravity**: Copied to `~/.gemini/config/plugins/antigravity-session-titles/` and auto-discovered without editing `~/.gemini/config/config.json`. Uses plugin `rules/AGENTS.md`, `SessionStart` baseline marking, strict `PreToolUse` allowlisting for `set-title.mjs` (empty-stdout passthrough for all other commands), and `scripts/set-title.mjs` calling the official local `ConversationService`.
- **Gemini CLI**: Copied to `~/.gemini/extensions/gemini-session-titles/`. Bundles a zero-dependency Stdio MCP tool (`set_session_title`), live `/dev/tty` OSC 0 terminal title updates, `AfterAgent` first-turn fallback, and `SessionEnd` atomic `summary` persistence. Set `"ui": { "dynamicWindowTitle": false }` in `~/.gemini/settings.json` so CLI status icons do not overwrite your terminal title.
- Uninstall with `--remove-antigravity` or `--remove-gemini`. See [Antigravity & Gemini CLI design doc](docs/gemini-antigravity-session-titles.md).

### T3 Code

Requires Node.js 20+ only (zero dependencies). A single install works across **all providers** inside T3 Code (Antigravity, Codex, Claude Code, OpenCode, etc.):

```bash
# Install the T3 Code environment-level MCP plugin (alias --t3-code)
npx --yes github:panda-z519/agent-session-titles --t3 --lang en

# Uninstall (alias --remove-t3-code)
npx --yes github:panda-z519/agent-session-titles --remove-t3
```

- Copies `t3-session-titles` to `~/.t3/plugins/t3-session-titles/`, saves language in `~/.t3/session-titles/config.json`, backs up `~/.t3/userdata/settings.json`, and registers the `agent-session-titles` Stdio MCP server (`set_session_title`).
- **Adaptive write path**: ACP providers (such as Antigravity) apply renames in one step via official `acp-mcp-call` -> `t3_thread_update`; non-ACP providers (such as Codex and Claude Code) use a safe two-step bridge with `pending_title` reconciliation so skipped follow-up calls never lock segments by mistake.
- Uses T3's native `titleRenamed` flag to take over auto-generated titles while protecting manually renamed threads, skips subagents via `lineage`, and never writes directly to `statev2.sqlite`. See [T3 Code design doc](docs/t3-session-titles.md).

## What the installer changes

| Client | Configuration |
| --- | --- |
| Codex | Registers `codex-session-titles`, grants narrowly scoped write access to `~/.codex/session-titles/`, checks the local SQLite state schema, and makes a consistent database backup before configuration changes. |
| Claude Code | Registers `claude-session-titles` and adds `Edit(~/.cc-session-titles/**)` to `~/.claude/settings.json`, backing up existing settings before editing them. |
| DeepSeek Harness | Copies `dsh-session-titles` to `~/.dsh/plugins/`, writes a managed block into each target profile's `cordis.patch.yml` user layer that disables the built-in title providers and inserts the plugin by relative path (or only disables them when the plugin is already a bundle), and backs up the file first. To make the plugin visible in the plugin page, install it as a bundle instead (`dsh plugin … add link:…` plus `dsh.profile.bundles`), which requires deleting the managed block first. |
| Antigravity | Copies `antigravity-session-titles` to `~/.gemini/config/plugins/`, saves language in `~/.gemini/antigravity-session-titles/config.json`, and renders `rules/AGENTS.md` inside the plugin. Never modifies `~/.gemini/config/config.json`; only scans global rule files read-only for conflicts. |
| Gemini CLI | Copies `gemini-session-titles` to `~/.gemini/extensions/`, saves language in `~/.gemini/gemini-session-titles/config.json`, and renders `GEMINI.md` inside the extension. Only inspects `~/.gemini/settings.json` read-only for `ui.dynamicWindowTitle` and `tools.enableHooks`. |
| T3 Code | Copies `t3-session-titles` to `~/.t3/plugins/`, saves language in `~/.t3/session-titles/config.json`, backs up `~/.t3/userdata/settings.json`, and registers the `agent-session-titles` entry under `mcpServers` without altering unrelated settings. |

`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `DSH_HOME`, `GEMINI_CONFIG_DIR`, `GEMINI_CLI_HOME`, and `T3CODE_HOME` select non-default configuration directories.

## Verify the behavior

1. Restart the client and start a **new local session** with a specific request. The Agent should form a three-part title after understanding the request, then update status or progress as the work changes.
2. Edit one title segment manually and move the work to another phase. Your edited segment should remain intact while unlocked segments continue to update. An unparseable custom title should remain untouched; renaming it back to a valid three-part title resumes automatic updates with the initial request locked.
3. In Codex, the plugin tries to apply a title after the tool call that writes its title file, even before Codex has named the session; if the name Codex generates after the first turn overwrites the plugin title, it is restored once on the next prompt. `Stop` and the next prompt provide fallback opportunities. Inspect `~/.codex/session-titles/<session-id>.state.json` for `phase`, `last_result`, and segment locks. When the Codex CLI uses the background app-server daemon, the plugin calls `thread/name/set` through its control socket, so an open CLI window refreshes its status-line title immediately. If the daemon is unavailable (for example with `--no-daemon`), the plugin falls back to writing SQLite directly, and an open window shows the new title only after it is reopened or after `/rename`. A database update alone does not prove the desktop sidebar refreshed immediately.
4. In Claude Code, the first `UserPromptSubmit` can provide a provisional initial title. In the **desktop app**, a `PostToolUse` hook renames the session **immediately** after the Agent writes the title file. In the **CLI**, where that desktop tool does not exist, progress applies on a subsequent `UserPromptSubmit` (the `PostToolUse` hook reports a non-blocking error), subject to [Claude's supported hook output](https://code.claude.com/docs/en/hooks). Inspect `~/.cc-session-titles/<session-id>.txt` and the session state file when troubleshooting.
5. In DeepSeek Harness, restart the app and start a new local session. The sidebar should show a three-part title, and it should update when the Agent moves to the next phase. Inspect the session log for `session/title` events; `source.provider` should be `agent-session-titles`. After a manual rename, the next message should keep the edited segment and restore the others. A free-form title is preserved as a whole; rewriting it as three parts resumes updates. With the bundle install, **Plugins → Installed plugins** should also list a “Session titles” card where you toggle the row, edit `language` / `maxTitleBytes`, and uninstall.
6. In Antigravity, start a new conversation right away (no restart required); `antigravity-session-titles` also appears in the Customizations page. The Agent invokes `set-title.mjs` to update the sidebar title through `ConversationService`. Inspect `~/.gemini/antigravity-session-titles/state/<conversation-id>.json` for segment locks and protection state; subagent conversations are skipped automatically.
7. In Gemini CLI, restart `gemini` and start a session. Calling the `set_session_title` MCP tool refreshes the live terminal window title via OSC 0; if the Agent skips calling it on the first turn, `AfterAgent` writes a deterministic three-part fallback; `SessionEnd` persists the final title into the transcript's `summary` field for `--list-sessions` and `/resume`.
8. In T3 Code, open a new root thread (across Antigravity, Codex, Claude Code, etc.). Calling `set_session_title` maintains the sidebar title with segment locks and free-form protection; inspect `~/.t3/session-titles/state/<thread-id>.json`. Subagents are skipped automatically.

Historical Codex sessions re-enter title handling after a new user message. Sessions without a reliable plugin baseline may remain protected. The [Chinese usage guide](使用说明.md) has additional manual installation and troubleshooting details.

## Update and uninstall

Rerun the appropriate `npx` command to update, then restart the client. Plugin names stay `codex-session-titles` and `claude-session-titles`; both plugin sources are now named `agent-session-titles`. When upgrading from the old source names, the installer uninstalls the old plugins, removes the old source registrations, and deletes the old copied directories after the new plugins are installed, so hooks do not run twice and no manual cleanup is needed. To uninstall either client:

```bash
codex plugin remove codex-session-titles@agent-session-titles
claude plugin uninstall claude-session-titles@agent-session-titles
npx --yes github:panda-z519/agent-session-titles --remove-dsh
npx --yes github:panda-z519/agent-session-titles --remove-antigravity
npx --yes github:panda-z519/agent-session-titles --remove-gemini
npx --yes github:panda-z519/agent-session-titles --remove-t3
```

Run only the command for the client you installed. You can remove the write-access configuration separately. Existing session data and backups are kept. `--remove-dsh` removes the managed block and the plugin copy but keeps existing session titles; do not merely disable the plugin row, because the built-in title provider remains disabled by the user patch.

## Limits

- Codex renames go through the local background app-server's `thread/name/set` first and fall back to writing the local `state_5.sqlite` database. A future Codex schema change may require an update; the setup script checks required columns and does not create a fake database. Sidebar refresh timing depends on the desktop client.
- In the Claude Code CLI, an Agent-written progress change waits for the next `UserPromptSubmit`. Immediate renaming relies on the desktop app's built-in `ccd_session_mgmt` tool.
- Immediate renaming applies the title file as written; a locked part that gets overwritten is restored on the next prompt. It does not work with a custom `CC_TITLE_DIR`, because the hook condition matches `~/.cc-session-titles/`.
- A difference from the last title applied by the plugin proves an **external edit**, not who made it. Before a baseline exists, the plugin cannot guarantee that it can identify prior manual edits.
- DeepSeek Harness allows only one session-title provider. The installer disables the built-in providers in the profile's user patch; if another third-party title plugin registers first, this plugin degrades to inactive and logs a warning.
- DSH titles default to an 80-byte limit. Long titles trim current progress first, then the session summary; raise both the `session-title` service limit and the plugin config if you need longer titles.
- The DSH desktop `desktop` profile is owned by the Electron app; only `--dump-config` is refused for it, while `dsh plugin` still forwards pnpm. The installer writes only the user patch layer and skips desktop validation; restart the app to load the plugin. To inspect the composed desktop tree, copy the profile into a temporary `DSH_HOME` under another name and run `--dump-config` there.
- In Antigravity, `set-title.mjs` talks to the local `ConversationService` from `run_command`. Under a strict terminal sandbox that blocks loopback (`localhost`) HTTP traffic, run outside the sandbox or allow loopback access.
- In Gemini CLI, `ui.dynamicWindowTitle` defaults to `true` and overwrites the terminal title with status icons; set `"ui": { "dynamicWindowTitle": false }` in `~/.gemini/settings.json` to keep three-part terminal titles. Transcript `summary` updates run on `SessionEnd` to avoid racing with in-memory session flushes.
- Lifecycle-hook plugins are intended for local desktop installation and [cannot be submitted with hooks to OpenAI's public plugin directory](https://developers.openai.com/plugins/build/plugins).

## Community

Thanks to the [LINUX DO](https://linux.do) community, where this project is shared, discussed, and improved with user feedback.

Released under the [MIT License](LICENSE).
