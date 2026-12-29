#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const PRODUCT_NAME = "agent-session-titles";
const CODEX_MARKETPLACE_NAME = PRODUCT_NAME;
const CODEX_PLUGIN_NAME = "codex-session-titles";
const CLAUDE_MARKETPLACE_NAME = PRODUCT_NAME;
const CLAUDE_PLUGIN_NAME = "claude-session-titles";
const DSH_PLUGIN_NAME = "dsh-session-titles";
const ANTIGRAVITY_PLUGIN_NAME = "antigravity-session-titles";
const GEMINI_EXTENSION_NAME = "gemini-session-titles";
const T3_PLUGIN_NAME = "t3-session-titles";
const T3_MCP_SERVER_NAME = "agent-session-titles";
const DSH_PATCH_START = "# >>> agent-session-titles (managed) >>>";
const DSH_PATCH_END = "# <<< agent-session-titles (managed) <<<";
// 0.6.0 之前的插件源名称与复制目录；升级时自动卸载，避免新旧钩子重复运行
const LEGACY_CODEX_MARKETPLACE = { name: "codex-session-titles-marketplace", directory: "codex-session-titles" };
const LEGACY_CLAUDE_MARKETPLACE = { name: "session-titles", directory: "session-titles" };
// 写入全局规则文件的托管块：起止标记之间的内容归安装器所有，重装时整体替换
const RULES_START = "<!-- agent-session-titles:start -->";
const RULES_END = "<!-- agent-session-titles:end -->";
const RULES_TEXT = {
  zh: [
    "<!-- 由 agent-session-titles 安装器维护；重新安装时整块替换，--remove-rules 时整块删除。 -->",
    "## 会话标题（agent-session-titles 插件）",
    "",
    "- 会话名采用「状态｜核心改动｜当前进展」；状态优先用 聊天、摸底、方案、开发中、测试、修复、待确认、已完成、搁置（闲聊或问答、不动手干活时用「聊天」），需要细分环节或环境时可直接用 2–6 字无标点短状态（如 调研、排查、审查中、测试发版中、待发布、生产发布中、生产验收中、运维中、运行中、受阻）。",
    "- 中间段概括整个会话的核心功能改动（纯问答写核心议题），在 5 轮内定型，进入实施/交付态（如开发中/审查中/测试/修复/生产发布中/已完成）或满 5 轮后自动锁定不再改动；末段随阶段或进展变化更新。",
    "- 标题文件路径和当前名称由插件钩子在会话上下文中提供。理解需求后，以及阶段或进展明显变化时，用写入文件的工具覆盖写入一行三段式标题；纯聊天会话第一轮也要写一次；标题仍准确时不要写。",
    "- 钩子没有提供标题文件路径，或提示当前名称来源未确认时，保留现有名称，不写标题文件。",
    "- 本节与钩子注入的提示不一致时，以钩子提示为准。",
  ],
  en: [
    "<!-- Maintained by the agent-session-titles installer; replaced on reinstall and removed by --remove-rules. -->",
    "## Session titles (agent-session-titles plugin)",
    "",
    "- Session names use \"Status | Core change | Current progress\". Prefer Status from Chatting, Scoping, Planning, Building, Testing, Fixing, Awaiting confirmation, Completed, or Paused (use Chatting for casual conversation or Q&A); when a specific phase or environment matters, use a concise 1–3 word status without punctuation (e.g. Investigating, Reviewing, Prod deploy, Prod QA, Operating, Blocked).",
    "- The middle part describes the core functional change of the whole session (or core topic for Q&A), finalizes within 5 turns, and auto-locks upon entering implementation/delivery or by turn 5; the final part follows the current phase or progress.",
    "- The plugin hooks provide the title file path and the current name in the session context. After understanding the request, and whenever the phase or progress changes significantly, use a file-writing tool to overwrite that file with one three-part line, including the first turn of a conversation-only session; do not rewrite an accurate title.",
    "- If the hooks provide no title file path, or say the current name's source is unconfirmed, keep the existing name and do not write the title file.",
    "- If this section disagrees with the hook-provided instructions, follow the hooks.",
  ],
};
// 托管块之外疑似手写标题规则的特征，只用于提示，不据此修改文件
const TITLE_RULE_PATTERNS = [
  /状态｜(?:初始需求|核心改动|会话摘要)｜当前进展/,
  /status\s*\|\s*(?:initial request|core change|session summary)\s*\|\s*current progress/i,
  /会话标题|会话命名|会话名/,
  /session[ -]?(?:title|naming|name)/i,
  /cc-session-titles|session-titles/,
];

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code) => (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));
const bold = paint("1");
const dim = paint("2");
const red = paint("31");
const green = paint("32");
const yellow = paint("33");
const cyan = paint("36");

// 当前步骤收集的补充说明；不在步骤内时直接输出
let pendingNotes = null;

function displayPath(value) {
  const home = os.homedir();
  return value === home || value.startsWith(`${home}${path.sep}`) ? `~${value.slice(home.length)}` : value;
}

function note(text) {
  if (pendingNotes) {
    pendingNotes.push(text);
  } else {
    console.log(`    ${dim(`· ${text}`)}`);
  }
}

function printStepLine(mark, label, hint) {
  const padded = hint ? `${label}${" ".repeat(Math.max(2, 14 - visualWidth(label)))}` : label;
  console.log(`  ${mark} ${padded}${hint ? dim(hint) : ""}`);
}

// 中文字符在终端占两列，按显示宽度对齐提示列
function visualWidth(text) {
  return [...text].reduce((width, char) => width + (char.charCodeAt(0) > 0xff ? 2 : 1), 0);
}

function step(label, action) {
  pendingNotes = [];
  let result;
  try {
    result = action() || {};
  } catch (error) {
    const notes = pendingNotes;
    pendingNotes = null;
    printStepLine(red("✗"), label);
    for (const text of notes) note(text);
    for (const line of error.output || []) console.log(`    ${dim(line)}`);
    throw error;
  }
  const notes = pendingNotes;
  pendingNotes = null;
  printStepLine(result.warning ? yellow("!") : green("✓"), label, result.hint);
  for (const text of notes) note(text);
  if (result.warning) console.log(`    ${yellow(result.warning)}`);
  return result;
}

function section(title) {
  console.log(`\n  ${bold(title)}`);
}

function printHelp() {
  console.log(`Agent Session Titles：Codex、Claude Code、DeepSeek Harness、Antigravity、Gemini CLI 与 T3 Code 会话标题插件安装器

用法：
  npx --yes github:panda-z519/agent-session-titles
  npx --yes github:panda-z519/agent-session-titles --codex
  npx --yes github:panda-z519/agent-session-titles --claude
  npx --yes github:panda-z519/agent-session-titles --both
  npx --yes github:panda-z519/agent-session-titles --dsh --lang zh
  npx --yes github:panda-z519/agent-session-titles --antigravity --lang zh
  npx --yes github:panda-z519/agent-session-titles --gemini --lang zh
  npx --yes github:panda-z519/agent-session-titles --t3 --lang zh
  npx --yes github:panda-z519/agent-session-titles --all --lang en

选项：
  --lang zh|en          标题语言；首次安装默认中文，更新时保留上次选择
  --migrate             备份配置并迁移旧版用户级标题钩子
  --rules               在全局 AGENTS.md / CLAUDE.md 末尾写入（或更新）带标记的标题规则块
  --remove-rules        只删除安装器写入的标题规则块，不安装插件
  --dsh                 安装 DeepSeek Harness 插件
  --dsh-profile <name>  指定 DSH profile，可重复；默认 desktop + web（存在时）
  --antigravity / --agy 安装 Antigravity 原生插件（覆盖桌面端 / IDE / agy CLI）
  --gemini / --gemini-cli  安装开源 Gemini CLI 扩展
  --t3 / --t3-code      安装 T3 Code 环境级 MCP 插件（覆盖所有 Provider）
  --all                 Codex + Claude Code + DeepSeek Harness（并自动安装已检测到的 Antigravity / Gemini CLI / T3 Code）
  --remove-dsh          只删除 DSH 受管块和插件副本
  --remove-antigravity  只删除 Antigravity 插件副本（别名 --remove-agy）
  --remove-gemini       只删除 Gemini CLI 扩展副本（别名 --remove-gemini-cli）
  --remove-t3           只删除 T3 Code 插件副本与受管 MCP 条目（别名 --remove-t3-code）

默认不修改全局规则文件，只提示其中可能与插件规则重复或冲突的行；
已存在的托管规则块会随重装自动更新。

环境变量：
  CODEX_HOME                  Codex 配置目录，默认使用 ~/.codex
  CLAUDE_CONFIG_DIR           Claude Code 配置目录，默认使用 ~/.claude
  DSH_HOME                    DeepSeek Harness 数据目录，默认使用 ~/.dsh
  GEMINI_CONFIG_DIR           Antigravity 全局配置目录，默认使用 ~/.gemini/config
  ANTIGRAVITY_TITLE_DATA_DIR  Antigravity 标题状态目录，默认使用 ~/.gemini/antigravity-session-titles
  GEMINI_CLI_HOME             开源 Gemini CLI 数据目录，默认使用 ~/.gemini
  GEMINI_TITLE_DATA_DIR       开源 Gemini CLI 标题状态目录，默认使用 <GEMINI_CLI_HOME>/gemini-session-titles
  T3CODE_HOME                 T3 Code 数据目录，默认使用 ~/.t3
  T3_TITLE_DATA_DIR           T3 Code 标题状态目录，默认使用 <T3CODE_HOME>/session-titles

安装器会检测本机已有的客户端；只安装显式选择或检测到的客户端。
若已配置旧版用户级标题钩子，需使用 --migrate 才会迁移到插件。`);
}

function resolveConfigDirectory(configured, fallback) {
  if (!configured) {
    return fallback;
  }
  if (configured === "~") {
    return os.homedir();
  }
  if (configured.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), configured.slice(2));
  }
  return path.resolve(configured);
}

function commandExists(command) {
  const pathValue = process.env.PATH || "";
  return pathValue.split(path.delimiter).some((directory) => {
    const candidate = path.join(directory || process.cwd(), command);
    try {
      if (!fs.statSync(candidate).isFile()) {
        return false;
      }
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function parseOptions(args) {
  let target = null;
  let language = null;
  let migrate = false;
  let rules = false;
  let removeRules = false;
  let dsh = false;
  let dshExplicit = false;
  let removeDsh = false;
  let antigravity = false;
  let antigravityExplicit = false;
  let removeAntigravity = false;
  let gemini = false;
  let geminiExplicit = false;
  let removeGemini = false;
  let t3 = false;
  let t3Explicit = false;
  let removeT3 = false;
  let all = false;
  const dshProfiles = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (["--codex", "--claude", "--both"].includes(argument)) {
      if (target !== null) {
        throw new Error("--codex、--claude 和 --both 不能重复或组合使用。");
      }
      target = argument.slice(2);
    } else if (argument === "--all") {
      if (target !== null || dshExplicit || antigravityExplicit || geminiExplicit || t3Explicit) {
        throw new Error("--all 不能与 --codex、--claude、--both、--dsh、--antigravity、--gemini 或 --t3 组合使用。");
      }
      target = "both";
      dsh = true;
      dshExplicit = true;
      antigravity = true;
      gemini = true;
      t3 = true;
      all = true;
    } else if (argument === "--dsh") {
      if (dshExplicit) {
        throw new Error("--dsh 不能重复指定。");
      }
      dsh = true;
      dshExplicit = true;
    } else if (argument === "--dsh-profile") {
      const value = args[index + 1];
      if (typeof value !== "string" || value.length === 0 || value.startsWith("-")) {
        throw new Error("--dsh-profile 需要一个 profile 名称。");
      }
      if (dshProfiles.includes(value)) {
        throw new Error(`--dsh-profile ${value} 不能重复指定。`);
      }
      dshProfiles.push(value);
      dsh = true;
      index += 1;
    } else if (argument === "--remove-dsh") {
      if (removeDsh) {
        throw new Error("--remove-dsh 不能重复指定。");
      }
      removeDsh = true;
    } else if (argument === "--antigravity" || argument === "--agy") {
      if (antigravityExplicit || all) {
        throw new Error("--antigravity / --agy 不能重复或与 --all 组合使用。");
      }
      antigravity = true;
      antigravityExplicit = true;
    } else if (argument === "--remove-antigravity" || argument === "--remove-agy") {
      if (removeAntigravity) {
        throw new Error("--remove-antigravity 不能重复指定。");
      }
      removeAntigravity = true;
    } else if (argument === "--gemini" || argument === "--gemini-cli") {
      if (geminiExplicit || all) {
        throw new Error("--gemini / --gemini-cli 不能重复或与 --all 组合使用。");
      }
      gemini = true;
      geminiExplicit = true;
    } else if (argument === "--remove-gemini" || argument === "--remove-gemini-cli") {
      if (removeGemini) {
        throw new Error("--remove-gemini 不能重复指定。");
      }
      removeGemini = true;
    } else if (argument === "--t3" || argument === "--t3-code") {
      if (t3Explicit || all) {
        throw new Error("--t3 / --t3-code 不能重复或与 --all 组合使用。");
      }
      t3 = true;
      t3Explicit = true;
    } else if (argument === "--remove-t3" || argument === "--remove-t3-code") {
      if (removeT3) {
        throw new Error("--remove-t3 不能重复指定。");
      }
      removeT3 = true;
    } else if (argument === "--lang") {
      if (language !== null || !["zh", "en"].includes(args[index + 1])) {
        throw new Error("--lang 只能指定一次，取值为 zh 或 en。");
      }
      language = args[index + 1];
      index += 1;
    } else if (argument === "--migrate") {
      if (migrate) {
        throw new Error("--migrate 不能重复指定。");
      }
      migrate = true;
    } else if (argument === "--rules" || argument === "--remove-rules") {
      if (rules || removeRules) {
        throw new Error("--rules 和 --remove-rules 只能指定其中一个，且不能重复。");
      }
      rules = argument === "--rules";
      removeRules = argument === "--remove-rules";
    } else {
      throw new Error(`不支持的参数：${argument}。使用 --help 查看用法。`);
    }
  }
  const hasExtraClientInstall = antigravity || gemini || t3;
  const hasExtraClientRemove = removeAntigravity || removeGemini || removeT3;
  if (
    removeRules &&
    (language !== null || migrate || dsh || removeDsh || dshProfiles.length > 0 || hasExtraClientInstall || hasExtraClientRemove)
  ) {
    throw new Error("--remove-rules 只删除规则块，不能与 --lang、--migrate 或其它客户端参数同时使用。");
  }
  if (
    removeDsh &&
    (language !== null || migrate || rules || removeRules || target !== null || dshExplicit || hasExtraClientInstall || hasExtraClientRemove)
  ) {
    throw new Error("--remove-dsh 只删除 DSH 受管块，不能与其它安装参数同时使用（可用 --dsh-profile 指定 profile）。");
  }
  if (
    hasExtraClientRemove &&
    (language !== null || migrate || rules || removeRules || target !== null || dsh || dshProfiles.length > 0 || hasExtraClientInstall)
  ) {
    throw new Error("--remove-antigravity / --remove-gemini / --remove-t3 只执行卸载，不能与其它安装参数同时使用。");
  }
  if (target === null) {
    target = dsh || hasExtraClientInstall ? "none" : "auto";
  }
  return {
    target,
    language,
    migrate,
    rules,
    removeRules,
    dsh,
    dshProfiles,
    removeDsh,
    antigravity,
    antigravityExplicit,
    removeAntigravity,
    gemini,
    geminiExplicit,
    removeGemini,
    t3,
    t3Explicit,
    removeT3,
    all,
  };
}

function requireSource(sourcePath, expectedType, description) {
  let stats;
  try {
    stats = fs.statSync(sourcePath);
  } catch (error) {
    throw new Error(`安装包缺少${description}：${sourcePath}（${error.message}）`);
  }
  const valid = expectedType === "file" ? stats.isFile() : stats.isDirectory();
  if (!valid) {
    throw new Error(`安装包中的${description}类型不正确：${sourcePath}`);
  }
}

function copyCodexMarketplace(sourceRoot, targetRoot) {
  const sourceManifest = path.join(sourceRoot, ".agents", "plugins", "marketplace.json");
  const sourcePlugin = path.join(sourceRoot, "plugins", CODEX_PLUGIN_NAME);
  const targetManifest = path.join(targetRoot, ".agents", "plugins", "marketplace.json");
  const targetPlugin = path.join(targetRoot, "plugins", CODEX_PLUGIN_NAME);

  requireSource(sourceManifest, "file", "marketplace 清单");
  requireSource(sourcePlugin, "directory", "插件目录");

  // 整体替换插件副本：Codex 优先读取根目录 plugin.json，旧版残留会让它继续跳过插件钩子
  fs.rmSync(targetPlugin, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(targetPlugin), { recursive: true });
  fs.cpSync(sourcePlugin, targetPlugin, {
    recursive: true,
    force: true,
    errorOnExist: false,
  });
  fs.mkdirSync(path.dirname(targetManifest), { recursive: true });
  fs.copyFileSync(sourceManifest, targetManifest);
}

function copyClaudeMarketplace(sourceRoot, targetRoot) {
  const sourceMarketplace = path.join(sourceRoot, "claude-marketplace");
  const sourceManifest = path.join(
    sourceMarketplace,
    ".claude-plugin",
    "marketplace.json",
  );
  const sourcePlugin = path.join(
    sourceMarketplace,
    "plugins",
    CLAUDE_PLUGIN_NAME,
  );

  requireSource(sourceMarketplace, "directory", "Claude marketplace 目录");
  requireSource(sourceManifest, "file", "Claude marketplace 清单");
  requireSource(sourcePlugin, "directory", "Claude 插件目录");
  fs.mkdirSync(path.dirname(targetRoot), { recursive: true });
  fs.cpSync(sourceMarketplace, targetRoot, {
    recursive: true,
    force: true,
    errorOnExist: false,
  });
}

function readClaudeSettings(settingsFile) {
  if (!fs.existsSync(settingsFile)) {
    return null;
  }
  let text;
  try {
    text = fs.readFileSync(settingsFile, "utf8");
  } catch (error) {
    throw new Error(`无法读取 Claude 配置 ${settingsFile}：${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${settingsFile} 不是合法 JSON，未安装 Claude 插件：${error.message}`);
  }
}

function readCodexHooks(hooksFile) {
  if (!fs.existsSync(hooksFile)) {
    return null;
  }
  let text;
  try {
    text = fs.readFileSync(hooksFile, "utf8");
  } catch (error) {
    throw new Error(`无法读取 Codex 钩子配置 ${hooksFile}：${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${hooksFile} 不是合法 JSON，未安装 Codex 插件：${error.message}`);
  }
}

function hasMatchingHookCommand(value, matches) {
  if (Array.isArray(value)) {
    return value.some((item) => hasMatchingHookCommand(item, matches));
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  if (typeof value.command === "string" && matches(value.command)) {
    return true;
  }
  return Object.values(value).some((item) => hasMatchingHookCommand(item, matches));
}

function referencesLegacySessionTitleHook(value, legacyScript) {
  return hasMatchingHookCommand(
    value,
    (command) => {
      const expanded = command
        .replace(/\$\{CLAUDE_CONFIG_DIR\}|\$CLAUDE_CONFIG_DIR/g, path.dirname(path.dirname(legacyScript)))
        .replace(/\$\{HOME\}|\$HOME/g, os.homedir())
        .replace(/(^|[\s"'=])~(?=\/)/g, `$1${os.homedir()}`);
      return expanded.includes(legacyScript);
    },
  );
}

function referencesCodexLegacyHook(value, legacyScript, childEnv) {
  return hasMatchingHookCommand(value, (command) => {
    const expanded = command
      .replace(/\$\{CODEX_HOME\}|\$CODEX_HOME/g, childEnv.CODEX_HOME)
      .replace(/\$\{HOME\}|\$HOME/g, os.homedir())
      .replace(/(^|[\s"'=])~(?=\/)/g, `$1${os.homedir()}`);
    return expanded.includes(legacyScript);
  });
}

function languageArgs(options) {
  return options.language === null ? [] : ["--lang", options.language];
}

function isStandaloneLegacyCommand(command, scriptPath) {
  const expanded = command
    .replace(/\$\{CODEX_HOME\}|\$CODEX_HOME/g, path.dirname(path.dirname(scriptPath)))
    .replace(/\$\{CLAUDE_CONFIG_DIR\}|\$CLAUDE_CONFIG_DIR/g, path.dirname(path.dirname(scriptPath)))
    .replace(/\$\{HOME\}|\$HOME/g, os.homedir())
    .replace(/(^|[\s"'=])~(?=\/)/g, `$1${os.homedir()}`);
  const escaped = scriptPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*(?:(?:/bin/)?(?:bash|sh)\\s+)?["']?${escaped}["']?\\s*$`).test(expanded);
}

// 旧版手工配置的桌面端即时改名钩子；插件已内置同一钩子，迁移时一并移除以免重复改名。
function isLegacyInstantTitleHook(hook) {
  return Boolean(
    hook
      && hook.type === "mcp_tool"
      && hook.server === "ccd_session_mgmt"
      && hook.tool === "set_session_title"
      && typeof hook.if === "string"
      && hook.if.includes(".cc-session-titles"),
  );
}

function migrateLegacyHooks(settingsFile, settings, detects, matches, extraLegacy = () => false) {
  const hooks = settings.hooks || settings;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
    throw new Error(`${settingsFile} 的 hooks 结构无效，未迁移。`);
  }
  let removed = 0;
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) {
      continue;
    }
    const retained = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || !Array.isArray(entry.hooks)) {
        retained.push(entry);
        continue;
      }
      const remainingCommands = entry.hooks.filter((hook) => {
        const found = hook && typeof hook.command === "string" && detects(hook.command);
        if (found && !matches(hook.command)) {
          throw new Error(`${settingsFile} 含有复合或非标准的旧标题钩子命令，未迁移。`);
        }
        const legacy = (found && matches(hook.command)) || extraLegacy(hook);
        if (legacy) removed += 1;
        return !legacy;
      });
      if (remainingCommands.length > 0) {
        retained.push({ ...entry, hooks: remainingCommands });
      }
    }
    if (retained.length > 0) {
      hooks[event] = retained;
    } else {
      delete hooks[event];
    }
  }
  if (removed === 0) {
    throw new Error(`${settingsFile} 没有找到可安全迁移的旧钩子条目，未作修改。`);
  }
  const backup = `${settingsFile}.bak.session-titles.${Date.now()}`;
  const temporary = `${settingsFile}.session-titles.${process.pid}.tmp`;
  const mode = fs.statSync(settingsFile).mode & 0o777;
  const migratedText = `${JSON.stringify(settings, null, 2)}\n`;
  try {
    fs.copyFileSync(settingsFile, backup, fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(temporary, migratedText, { mode, flag: "wx" });
    fs.renameSync(temporary, settingsFile);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* 不存在时无需清理 */ }
    throw new Error(`迁移 ${settingsFile} 失败：${error.message}`);
  }
  note(`已备份 ${displayPath(settingsFile)} 至 ${displayPath(backup)}，移除 ${removed} 条旧版标题钩子`);
  return { backup, migratedText, mode };
}

function restoreLegacyHooks(settingsFile, migration) {
  const temporary = `${settingsFile}.session-titles-restore.${process.pid}.tmp`;
  try {
    if (fs.readFileSync(settingsFile, "utf8") !== migration.migratedText) {
      throw new Error("配置已被其他进程改动，不能自动恢复");
    }
    fs.copyFileSync(migration.backup, temporary, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(temporary, migration.mode);
    fs.renameSync(temporary, settingsFile);
    note(`插件安装前置步骤失败，已从 ${displayPath(migration.backup)} 恢复旧钩子注册`);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* 不存在时无需清理 */ }
    throw new Error(`无法自动恢复 ${settingsFile}，请核对备份 ${migration.backup}：${error.message}`);
  }
}

function renderRulesBlock(language) {
  return [RULES_START, ...RULES_TEXT[language], RULES_END].join("\n");
}

// 拆出托管块；标记缺失、重复或顺序错误时拒绝处理，避免误删用户内容
function splitManagedRules(text, rulesFile) {
  const starts = text.split(RULES_START).length - 1;
  const ends = text.split(RULES_END).length - 1;
  if (starts === 0 && ends === 0) {
    return null;
  }
  const startIndex = text.indexOf(RULES_START);
  const endIndex = text.indexOf(RULES_END);
  if (starts !== 1 || ends !== 1 || endIndex < startIndex) {
    throw new Error(`${rulesFile} 中的 agent-session-titles 规则标记不完整或重复，未作修改。`);
  }
  return {
    before: text.slice(0, startIndex),
    after: text.slice(endIndex + RULES_END.length),
  };
}

function joinRuleSections(before, block, after) {
  const parts = [before.replace(/\s+$/, ""), block, after.replace(/^\s+/, "").replace(/\s+$/, "")]
    .filter(Boolean);
  return parts.length > 0 ? `${parts.join("\n\n")}\n` : "";
}

// 返回托管块之外疑似手写标题规则的行号（从 1 开始）
function findTitleRuleConflicts(text, rulesFile) {
  const managed = splitManagedRules(text, rulesFile);
  // 托管块只保留换行，行号不变且不参与匹配
  const scanned = managed
    ? managed.before
      + text.slice(managed.before.length, text.length - managed.after.length).replace(/[^\n]/g, "")
      + managed.after
    : text;
  const conflicts = [];
  scanned.split("\n").forEach((line, index) => {
    if (TITLE_RULE_PATTERNS.some((pattern) => pattern.test(line))) conflicts.push(index + 1);
  });
  return conflicts;
}

// mode：write 写入或更新；refresh 仅在已有托管块时更新；remove 删除托管块
function updateRulesFile(rulesFile, language, mode) {
  const exists = fs.existsSync(rulesFile);
  const original = exists ? fs.readFileSync(rulesFile, "utf8") : "";
  const managed = splitManagedRules(original, rulesFile);
  let updated = original;
  if (mode === "remove") {
    if (!managed) return { changed: false, managed: false };
    updated = joinRuleSections(managed.before, "", managed.after);
  } else if (managed) {
    updated = joinRuleSections(managed.before, renderRulesBlock(language), managed.after);
  } else if (mode === "write") {
    updated = joinRuleSections(original, renderRulesBlock(language), "");
  } else {
    return { changed: false, managed: false };
  }
  if (updated === original) {
    return { changed: false, managed: mode !== "remove" };
  }
  let backup = null;
  const temporary = `${rulesFile}.session-titles.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(rulesFile), { recursive: true });
    const fileMode = exists ? fs.statSync(rulesFile).mode & 0o777 : 0o644;
    if (exists) {
      // 同一毫秒内连续更新时追加序号，避免备份名冲突
      const stamp = Date.now();
      for (let index = 0; backup === null || fs.existsSync(backup); index += 1) {
        backup = `${rulesFile}.bak.session-titles.${stamp}${index ? `-${index}` : ""}`;
      }
      fs.copyFileSync(rulesFile, backup, fs.constants.COPYFILE_EXCL);
    }
    fs.writeFileSync(temporary, updated, { mode: fileMode, flag: "wx" });
    fs.renameSync(temporary, rulesFile);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* 不存在时无需清理 */ }
    throw new Error(`更新 ${rulesFile} 失败：${error.message}`);
  }
  return { changed: true, managed: mode !== "remove", backup };
}

function readSavedLanguage(configFile, fallback) {
  try {
    const language = JSON.parse(fs.readFileSync(configFile, "utf8")).language;
    if (["zh", "en"].includes(language)) return language;
  } catch { /* 读取失败时使用回退语言 */ }
  return fallback || "zh";
}

// 安装后处理全局规则文件：默认只提示疑似冲突；--rules 写入托管块；已有托管块随重装更新
function syncGlobalRules(rulesFile, languageFile, options) {
  return step("检查全局规则", () => {
    const language = readSavedLanguage(languageFile, options.language);
    let result;
    try {
      result = updateRulesFile(rulesFile, language, options.rules ? "write" : "refresh");
    } catch (error) {
      return { hint: displayPath(rulesFile), warning: error.message };
    }
    if (result.changed) {
      note(`已${options.rules ? "写入" : "更新"}标题规则块：${displayPath(rulesFile)}`);
      if (result.backup) note(`原文件已备份至 ${displayPath(result.backup)}`);
    }
    const text = fs.existsSync(rulesFile) ? fs.readFileSync(rulesFile, "utf8") : "";
    const conflicts = findTitleRuleConflicts(text, rulesFile);
    if (conflicts.length > 0) {
      return {
        hint: displayPath(rulesFile),
        warning: `第 ${conflicts.join("、")} 行疑似手写的会话标题规则，可能与插件注入的规则重复或冲突；`
          + "插件已自带规则，建议核对后删除或改写这些行。",
      };
    }
    return { hint: displayPath(rulesFile) };
  });
}

function removeGlobalRules(options) {
  const codexHome = resolveConfigDirectory(process.env.CODEX_HOME, path.join(os.homedir(), ".codex"));
  const claudeConfigDir = resolveConfigDirectory(
    process.env.CLAUDE_CONFIG_DIR,
    path.join(os.homedir(), ".claude"),
  );
  const files = [];
  if (options.target !== "claude") files.push(path.join(codexHome, "AGENTS.md"));
  if (options.target !== "codex") files.push(path.join(claudeConfigDir, "CLAUDE.md"));
  section("删除标题规则块");
  for (const rulesFile of files) {
    step(displayPath(rulesFile), () => {
      const result = updateRulesFile(rulesFile, "zh", "remove");
      if (result.backup) note(`原文件已备份至 ${displayPath(result.backup)}`);
      return { hint: result.changed ? "已删除" : "无托管规则块" };
    });
  }
  console.log("");
}

function outputLines(text) {
  return String(text || "").split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
}

// 子命令输出默认收起，只在失败时随错误展示；返回标准输出的各行
function runCommand(command, args, env, description) {
  const result = spawnSync(command, args, {
    env,
    stdio: ["inherit", "pipe", "pipe"],
    encoding: "utf8",
    shell: false,
  });
  let failure = null;
  if (result.error) {
    failure = `${description}失败：${result.error.message}`;
  } else if (result.signal) {
    failure = `${description}被信号 ${result.signal} 中止。`;
  } else if (result.status !== 0) {
    failure = `${description}失败，退出码 ${result.status}。`;
  }
  if (failure) {
    const error = new Error(failure);
    error.output = [...outputLines(result.stdout), ...outputLines(result.stderr)];
    throw error;
  }
  return outputLines(result.stdout);
}

function runSetupScript(script, options, env, description) {
  for (const line of runCommand("python3", [script, ...languageArgs(options)], env, description)) {
    const home = os.homedir();
    note(line.split(home).join("~").replace(/[。.]$/, ""));
  }
}

function tryRunCommand(command, args, env) {
  try {
    runCommand(command, args, env, command);
    return true;
  } catch {
    return false;
  }
}

function findCodexMarketplaceRoot(name, env) {
  let lines;
  try {
    lines = runCommand("codex", ["plugin", "marketplace", "list"], env, "读取 Codex 插件源列表");
  } catch {
    return null;
  }
  for (const line of lines) {
    const [listed, ...rest] = line.trim().split(/\s+/);
    if (listed === name) return rest.join(" ") || "";
  }
  return null;
}

function findClaudeMarketplace(name, env) {
  let lines;
  try {
    lines = runCommand("claude", ["plugin", "marketplace", "list", "--json"], env, "读取 Claude 插件源列表");
  } catch {
    return null;
  }
  try {
    const listed = JSON.parse(lines.join("\n"));
    return Array.isArray(listed) ? listed.find((item) => item && item.name === name) || null : null;
  } catch {
    return null;
  }
}

// 只删除安装器自己复制的旧目录，且目录内确有对应清单
function removeCopiedMarketplace(directory, manifestRelative) {
  if (!fs.existsSync(path.join(directory, manifestRelative))) return;
  fs.rmSync(directory, { recursive: true, force: true });
  note(`已删除旧插件源目录 ${displayPath(directory)}`);
}

function cleanupLegacyCodex(codexHome, env) {
  const legacy = LEGACY_CODEX_MARKETPLACE;
  const legacyRoot = path.join(codexHome, "marketplaces", legacy.directory);
  if (findCodexMarketplaceRoot(legacy.name, env) === null) {
    removeCopiedMarketplace(legacyRoot, path.join(".agents", "plugins", "marketplace.json"));
    return null;
  }
  return step("清理旧插件源", () => {
    if (tryRunCommand("codex", ["plugin", "remove", `${CODEX_PLUGIN_NAME}@${legacy.name}`], env)) {
      note(`已卸载 ${CODEX_PLUGIN_NAME}@${legacy.name}`);
    }
    if (!tryRunCommand("codex", ["plugin", "marketplace", "remove", legacy.name], env)) {
      return {
        hint: legacy.name,
        warning: `未能移除旧插件源，请手动运行：codex plugin marketplace remove ${legacy.name}`,
      };
    }
    removeCopiedMarketplace(legacyRoot, path.join(".agents", "plugins", "marketplace.json"));
    return { hint: legacy.name };
  });
}

function cleanupLegacyClaude(claudeConfigDir, env) {
  const legacy = LEGACY_CLAUDE_MARKETPLACE;
  const legacyRoot = path.join(claudeConfigDir, "marketplaces", legacy.directory);
  const manifest = path.join(".claude-plugin", "marketplace.json");
  if (!findClaudeMarketplace(legacy.name, env)) {
    removeCopiedMarketplace(legacyRoot, manifest);
    return null;
  }
  return step("清理旧插件源", () => {
    const legacyId = `${CLAUDE_PLUGIN_NAME}@${legacy.name}`;
    if (tryRunCommand("claude", ["plugin", "uninstall", legacyId, "--scope", "user"], env)) {
      note(`已卸载 ${legacyId}`);
    }
    if (!tryRunCommand("claude", ["plugin", "marketplace", "remove", legacy.name], env)) {
      return {
        hint: legacy.name,
        warning: `未能移除旧插件源，请手动运行：claude plugin marketplace remove ${legacy.name}`,
      };
    }
    removeCopiedMarketplace(legacyRoot, manifest);
    return { hint: legacy.name };
  });
}

function installCodex(sourceRoot, targetRoot, codexHome, childEnv, options) {
  const hooksFile = path.join(codexHome, "hooks.json");
  const legacyScript = path.join(codexHome, "hooks", "session-title.sh");
  const sourceSetupScript = path.join(
    sourceRoot,
    "plugins",
    CODEX_PLUGIN_NAME,
    "scripts",
    "setup.py",
  );
  const setupScript = path.join(
    targetRoot,
    "plugins",
    CODEX_PLUGIN_NAME,
    "scripts",
    "setup.py",
  );
  const pluginId = `${CODEX_PLUGIN_NAME}@${CODEX_MARKETPLACE_NAME}`;

  section("Codex");
  requireSource(sourceSetupScript, "file", "插件设置脚本");
  const hooks = readCodexHooks(hooksFile);
  let migration = null;
  if (hooks && referencesCodexLegacyHook(hooks, legacyScript, childEnv)) {
    if (!options.migrate) {
      throw new Error(`检测到 ${hooksFile} 的旧版标题钩子；请加 --migrate 备份并迁移。`);
    }
    step("迁移旧版钩子", () => {
      migration = migrateLegacyHooks(
        hooksFile, hooks,
        (command) => referencesCodexLegacyHook({ command }, legacyScript, childEnv),
        (command) => isStandaloneLegacyCommand(command, legacyScript),
      );
    });
  }

  let installAttempted = false;
  try {
    step("同步插件文件", () => {
      copyCodexMarketplace(sourceRoot, targetRoot);
      return { hint: displayPath(targetRoot) };
    });
    step("准备本地配置", () => {
      runSetupScript(setupScript, options, childEnv, "运行插件设置脚本");
    });
    step("注册插件源", () => {
      runCommand("codex", ["plugin", "marketplace", "add", targetRoot], childEnv, "添加 Codex 插件源");
      return { hint: CODEX_MARKETPLACE_NAME };
    });
    installAttempted = true;
    step("安装插件", () => {
      runCommand("codex", ["plugin", "add", pluginId], childEnv, "安装 Codex 会话标题插件");
      return { hint: pluginId };
    });
  } catch (error) {
    if (migration && !installAttempted) {
      try {
        restoreLegacyHooks(hooksFile, migration);
      } catch (restoreError) {
        throw new Error(`${error.message}；${restoreError.message}`);
      }
    } else if (migration) {
      note(`Codex 插件安装结果未确认；旧钩子配置备份：${displayPath(migration.backup)}`);
    }
    throw error;
  }

  cleanupLegacyCodex(codexHome, childEnv);
  syncGlobalRules(
    path.join(codexHome, "AGENTS.md"),
    path.join(codexHome, "session-titles", "config.json"),
    options,
  );
  return "重启 Codex 桌面端，在提示时检查并信任插件钩子";
}

// 旧版把 Claude 插件源复制在 Codex 目录下；重新注册到新位置后移除这份副本
function removeLegacyClaudeMarketplace(legacyRoot, marketplaceRoot) {
  const legacyManifest = path.join(legacyRoot, ".claude-plugin", "marketplace.json");
  if (path.resolve(legacyRoot) === path.resolve(marketplaceRoot) || !fs.existsSync(legacyManifest)) {
    return;
  }
  try {
    fs.rmSync(legacyRoot, { recursive: true, force: true });
    note(`已移除旧版 Claude 插件源副本 ${displayPath(legacyRoot)}`);
  } catch (error) {
    note(`未能移除旧版 Claude 插件源副本 ${displayPath(legacyRoot)}，可手动删除：${error.message}`);
  }
}

function installClaude(sourceRoot, claudeConfigDir, legacyMarketplaceRoot, childEnv, options) {
  const marketplaceRoot = path.join(claudeConfigDir, "marketplaces", CLAUDE_MARKETPLACE_NAME);
  const setupScript = path.join(sourceRoot, "scripts", "setup-claude.py");
  const settingsFile = path.join(claudeConfigDir, "settings.json");
  const legacyScript = path.join(claudeConfigDir, "hooks", "session-title.sh");
  const pluginId = `${CLAUDE_PLUGIN_NAME}@${CLAUDE_MARKETPLACE_NAME}`;

  section("Claude Code");
  requireSource(setupScript, "file", "Claude 设置脚本");
  const settings = readClaudeSettings(settingsFile);
  let migration = null;
  const hasLegacy = settings && referencesLegacySessionTitleHook(settings.hooks, legacyScript);
  if (hasLegacy) {
    if (!options.migrate) {
      throw new Error(`检测到 ${settingsFile} 的旧版标题钩子；请加 --migrate 备份并迁移。`);
    }
  }

  let installAttempted = false;
  try {
    step("同步插件文件", () => {
      copyClaudeMarketplace(sourceRoot, marketplaceRoot);
      return { hint: displayPath(marketplaceRoot) };
    });
    step("准备用户配置", () => {
      runSetupScript(setupScript, options, childEnv, "运行 Claude 设置脚本");
    });
    step("注册插件源", () => {
      runCommand(
        "claude",
        ["plugin", "marketplace", "add", marketplaceRoot, "--scope", "user"],
        childEnv,
        "添加 Claude 插件源",
      );
      return { hint: CLAUDE_MARKETPLACE_NAME };
    });
    if (hasLegacy) {
      step("迁移旧版钩子", () => {
        migration = migrateLegacyHooks(
          settingsFile, readClaudeSettings(settingsFile),
          (command) => referencesLegacySessionTitleHook({ command }, legacyScript),
          (command) => isStandaloneLegacyCommand(command, legacyScript),
          isLegacyInstantTitleHook,
        );
      });
    }

    installAttempted = true;
    step("安装插件", () => {
      runCommand(
        "claude",
        ["plugin", "install", pluginId, "--scope", "user"],
        childEnv,
        "安装 Claude 会话标题插件",
      );
      // 已安装时 install 不会刷新登记的版本号，升级需再执行 update
      runCommand(
        "claude",
        ["plugin", "update", pluginId, "--scope", "user"],
        childEnv,
        "更新 Claude 会话标题插件版本",
      );
      return { hint: pluginId };
    });
  } catch (error) {
    if (migration && !installAttempted) {
      try {
        restoreLegacyHooks(settingsFile, migration);
      } catch (restoreError) {
        throw new Error(`${error.message}；${restoreError.message}`);
      }
    } else if (migration) {
      note(`Claude 插件安装结果未确认；旧钩子配置备份：${displayPath(migration.backup)}`);
    }
    throw error;
  }

  cleanupLegacyClaude(claudeConfigDir, childEnv);
  removeLegacyClaudeMarketplace(legacyMarketplaceRoot, marketplaceRoot);
  const titleDir = process.env.CC_TITLE_DIR
    ? resolveConfigDirectory(process.env.CC_TITLE_DIR, "")
    : path.join(os.homedir(), ".cc-session-titles");
  syncGlobalRules(path.join(claudeConfigDir, "CLAUDE.md"), path.join(titleDir, "config.json"), options);
  return "重启 Claude Code 以加载插件";
}

function dshTimestamp() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function writeFileAtomic(file, content, mode = 0o600) {
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(temporary, content, { mode, flag: "wx" });
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // 临时文件可能尚未创建
    }
    throw error;
  }
}

function backupFile(file) {
  if (!fs.existsSync(file)) {
    return null;
  }
  const now = new Date();
  const ms = String(now.getMilliseconds()).padStart(3, "0");
  const baseStamp = `${dshTimestamp()}${ms}`;
  for (let suffix = 0; suffix < 1000; suffix += 1) {
    const candidate = `${file}.bak-${baseStamp}${suffix === 0 ? "" : `-${suffix}`}`;
    try {
      fs.copyFileSync(file, candidate, fs.constants.COPYFILE_EXCL);
      return candidate;
    } catch (error) {
      if (error && error.code === "EEXIST") {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`无法为 ${displayPath(file)} 创建唯一备份文件。`);
}

/** 生成 DSH 用户 patch 层的受管块。 */
function renderDshPatchBlock(entryRelative, language) {
  const chosen = language === "en" ? "en" : "zh";
  return [
    DSH_PATCH_START,
    "- id: session-title-llm",
    "  disabled: true",
    "",
    "- id: optional-session-title-all-prompts",
    "  disabled: true",
    "",
    "- insert:",
    "    - id: agent-session-titles",
    `      name: ${JSON.stringify(entryRelative)}`,
    "      config:",
    `        language: ${chosen}`,
    DSH_PATCH_END,
    "",
  ].join("\n");
}

/** 生成只禁用内置 provider 的受管块；插件已经作为 bundle 安装时使用。 */
function renderDshDisableBlock() {
  return [
    DSH_PATCH_START,
    "- id: session-title-llm",
    "  disabled: true",
    "",
    "- id: optional-session-title-all-prompts",
    "  disabled: true",
    DSH_PATCH_END,
    "",
  ].join("\n");
}

/** profile 是否已经把 dsh-session-titles 作为 bundle/依赖安装。 */
function dshBundleInstalled(profileDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, "package.json"), "utf8"));
    const bundles = manifest.dsh?.profile?.bundles ?? [];
    const dependencies = manifest.dependencies ?? {};
    return (
      bundles.includes(DSH_PLUGIN_NAME) ||
      Object.prototype.hasOwnProperty.call(dependencies, DSH_PLUGIN_NAME)
    );
  } catch {
    return false;
  }
}

/** 读取现有受管块里的标题语言。 */
function readDshLanguage(patchFile) {
  try {
    const text = fs.readFileSync(patchFile, "utf8");
    const start = text.indexOf(DSH_PATCH_START);
    const end = text.indexOf(DSH_PATCH_END);
    if (start === -1 || end === -1 || end < start) {
      return null;
    }
    const match = text.slice(start, end).match(/^\s*language:\s*(zh|en)\s*$/m);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** 写入或替换 profile 的 DSH 受管块。 */
function updateDshPatch(patchFile, block) {
  let original = "[]\n";
  try {
    original = fs.readFileSync(patchFile, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
  let text = original;
  const start = text.indexOf(DSH_PATCH_START);
  const end = text.indexOf(DSH_PATCH_END);
  if (start !== -1 && end !== -1 && end > start) {
    let before = text.slice(0, start);
    if (before !== "" && !before.endsWith("\n")) {
      before += "\n";
    }
    const after = text.slice(end + DSH_PATCH_END.length).replace(/^\n+/, "\n");
    text = `${before}${block}${after}`;
  } else {
    if (/\bid:\s*agent-session-titles\b/.test(text)) {
      throw new Error(
        `${patchFile} 已存在 agent-session-titles 行；请先删除手动行或改用受管块。`,
      );
    }
    const lines = text.split(/\r?\n/);
    const emptyIndex = lines.findIndex((line) => line.trim() === "[]");
    if (emptyIndex !== -1) {
      lines.splice(emptyIndex, 1, ...block.replace(/\n$/, "").split("\n"));
      text = `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
    } else {
      const meaningful = lines.filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
      if (meaningful.length > 0 && !/^\s*(?:-|\[)/.test(meaningful[0])) {
        throw new Error(`${patchFile} 不是顶层 YAML 序列；请手动添加受管块。`);
      }
      text = `${text.trimEnd()}\n\n${block}`;
      if (!text.endsWith("\n")) {
        text += "\n";
      }
    }
  }
  const backup = backupFile(patchFile);
  writeFileAtomic(patchFile, text);
  return { changed: text !== original, backup };
}

/** 删除 profile 的 DSH 受管块；文件只剩注释时恢复成空序列。 */
function removeDshPatch(patchFile) {
  let original;
  try {
    original = fs.readFileSync(patchFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return { changed: false, backup: null };
    }
    throw error;
  }
  const start = original.indexOf(DSH_PATCH_START);
  const end = original.indexOf(DSH_PATCH_END);
  if (start === -1 || end === -1 || end < start) {
    return { changed: false, backup: null };
  }
  let before = original.slice(0, start);
  if (before !== "" && !before.endsWith("\n")) {
    before += "\n";
  }
  const after = original.slice(end + DSH_PATCH_END.length).replace(/^\n+/, "\n");
  let text = `${before}${after}`;
  const meaningful = text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
  if (meaningful.length === 0) {
    const trimmed = text.trimEnd();
    text = trimmed ? `${trimmed}\n[]\n` : "[]\n";
  } else if (!text.endsWith("\n")) {
    text += "\n";
  }
  const backup = backupFile(patchFile);
  writeFileAtomic(patchFile, text);
  return { changed: true, backup };
}

/** 列出带 cordis.patch.yml 的 DSH profile。 */
function listDshProfiles(dshHome) {
  const root = path.join(dshHome, "profiles");
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          fs.existsSync(path.join(root, entry.name, "cordis.patch.yml")),
      )
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function resolveDshProfiles(dshHome, requested) {
  if (requested.length > 0) {
    for (const name of requested) {
      if (!fs.existsSync(path.join(dshHome, "profiles", name, "cordis.patch.yml"))) {
        throw new Error(`DSH profile "${name}" 不存在或缺少 cordis.patch.yml。`);
      }
    }
    return requested;
  }
  const existing = listDshProfiles(dshHome);
  const preferred = ["desktop", "web"].filter((name) => existing.includes(name));
  if (preferred.length > 0) {
    return preferred;
  }
  if (existing.length > 0) {
    return existing;
  }
  throw new Error(`未找到可用的 DSH profile（${path.join(dshHome, "profiles")}）。`);
}

function copyDshPlugin(sourceRoot, dshHome) {
  const source = path.join(sourceRoot, "plugins", DSH_PLUGIN_NAME);
  const target = path.join(dshHome, "plugins", DSH_PLUGIN_NAME);
  requireSource(source, "directory", "DSH 插件目录");
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true });
  return target;
}

function validateDshProfile(profileName, dshHome) {
  if (profileName === "desktop" || !commandExists("dsh")) {
    return { skipped: true };
  }
  const result = spawnSync("dsh", ["--profile", profileName, "--dump-config"], {
    env: { ...process.env, DSH_HOME: dshHome },
    encoding: "utf8",
    timeout: 30000,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(
      `dsh --profile ${profileName} --dump-config 失败：${output.trim().split("\n").slice(-3).join(" ")}`,
    );
  }
  if (!output.includes("agent-session-titles")) {
    throw new Error(`DSH profile ${profileName} 未包含 agent-session-titles 行。`);
  }
  const pluginRow = output.match(/- id: agent-session-titles[\s\S]{0,400}/);
  if (!pluginRow || !/(?:file:\/\/|name:\s*dsh-session-titles)/.test(pluginRow[0])) {
    throw new Error(`DSH profile ${profileName} 的 agent-session-titles 未解析为本地文件或 bundle。`);
  }
  if (/disabled:\s*true/.test(pluginRow[0])) {
    throw new Error(`DSH profile ${profileName} 的 agent-session-titles 被禁用。`);
  }
  const titleRow = output.match(/- id: session-title-llm[\s\S]{0,800}/);
  if (!titleRow || !/disabled:\s*true/.test(titleRow[0])) {
    throw new Error(`DSH profile ${profileName} 的内置 session-title-llm 未被禁用。`);
  }
  if (output.includes("- id: optional-session-title-all-prompts")) {
    const optionalRow = output.match(/- id: optional-session-title-all-prompts[\s\S]{0,800}/);
    if (!optionalRow || !/disabled:\s*true/.test(optionalRow[0])) {
      throw new Error(`DSH profile ${profileName} 的 optional-session-title-all-prompts 未被禁用。`);
    }
  }
  return { skipped: false };
}

function installDsh(sourceRoot, dshHome, options) {
  section("DeepSeek Harness");
  const profiles = resolveDshProfiles(dshHome, options.dshProfiles);
  const bundleProfiles = new Set(
    profiles.filter((profile) => dshBundleInstalled(path.join(dshHome, "profiles", profile))),
  );
  let pluginTarget;
  step("同步插件文件", () => {
    pluginTarget = copyDshPlugin(sourceRoot, dshHome);
    return { hint: displayPath(pluginTarget) };
  });
  const entry = path.join(pluginTarget, "lib", "index.js");
  step("写入用户 patch", () => {
    for (const profile of profiles) {
      const profileDir = path.join(dshHome, "profiles", profile);
      const patchFile = path.join(profileDir, "cordis.patch.yml");
      const language = options.language ?? readDshLanguage(patchFile) ?? "zh";
      const block = bundleProfiles.has(profile)
        ? renderDshDisableBlock()
        : renderDshPatchBlock(
            path.relative(profileDir, entry).split(path.sep).join("/"),
            language,
          );
      const result = updateDshPatch(patchFile, block);
      if (result.backup) {
        note(`${profile} 备份：${displayPath(result.backup)}`);
      }
    }
    return { hint: profiles.join("、") };
  });
  step("校验配置", () => {
    const skipped = [];
    for (const profile of profiles) {
      if (validateDshProfile(profile, dshHome).skipped) {
        skipped.push(profile);
      }
    }
    return skipped.length > 0
      ? { hint: `跳过：${skipped.join("、")}` }
      : { hint: profiles.join("、") };
  });
  return "重启 DeepSeek Harness；桌面端会从 profile 的用户 patch 层加载插件";
}

function removeDsh(options) {
  const dshHome = resolveConfigDirectory(
    process.env.DSH_HOME,
    path.join(os.homedir(), ".dsh"),
  );
  section("DeepSeek Harness");
  const profiles = resolveDshProfiles(dshHome, options.dshProfiles);
  const bundleProfiles = profiles.filter((profile) =>
    dshBundleInstalled(path.join(dshHome, "profiles", profile)),
  );
  const directProfiles = profiles.filter((profile) => !bundleProfiles.includes(profile));
  if (bundleProfiles.length > 0) {
    note(
      `检测到 bundle 安装：${bundleProfiles.join("、")}；请先在插件页移除 dsh-session-titles，再运行 --remove-dsh。`,
    );
  }
  step("删除用户 patch", () => {
    const removed = [];
    for (const profile of directProfiles) {
      const patchFile = path.join(dshHome, "profiles", profile, "cordis.patch.yml");
      if (removeDshPatch(patchFile).changed) {
        removed.push(profile);
      }
    }
    return {
      hint:
        removed.length > 0
          ? removed.join("、")
          : bundleProfiles.length > 0
            ? "bundle 安装，跳过"
            : "没有受管块",
    };
  });
  const pluginTarget = path.join(dshHome, "plugins", DSH_PLUGIN_NAME);
  const remaining = listDshProfiles(dshHome).filter((profile) => {
    try {
      return fs
        .readFileSync(path.join(dshHome, "profiles", profile, "cordis.patch.yml"), "utf8")
        .includes(DSH_PATCH_START);
    } catch {
      return true;
    }
  });
  if (remaining.length === 0) {
    step("删除插件副本", () => {
      if (!fs.existsSync(pluginTarget)) {
        return { hint: "不存在" };
      }
      fs.rmSync(pluginTarget, { recursive: true, force: true });
      return { hint: displayPath(pluginTarget) };
    });
  } else {
    note(`仍有 profile 使用插件：${remaining.join("、")}；保留 ${displayPath(pluginTarget)}`);
  }
  console.log(
    `\n  ${green(bold(bundleProfiles.length > 0 ? "DSH 清理完成（bundle 需在插件页移除）" : "DSH 受管块已删除"))}`,
  );
  return bundleProfiles.length > 0
    ? "请先在插件页移除 dsh-session-titles，再重启 DeepSeek Harness"
    : "重启 DeepSeek Harness 以恢复内置标题 provider";
}

function quoteCommandPath(filePath) {
  if (!/\s/.test(filePath)) {
    return filePath;
  }
  // 双引号内 shell 不会展开 ~，含空格路径必须展开为主目录绝对路径再加双引号
  const expanded = filePath.startsWith(`~${path.sep}`)
    ? path.join(os.homedir(), filePath.slice(2))
    : filePath;
  return `"${expanded}"`;
}

function renderAntigravityAgentsRule(language, scriptCommandPath) {
  const rawPath = scriptCommandPath || "~/.gemini/config/plugins/antigravity-session-titles/scripts/set-title.mjs";
  const cmdPath = quoteCommandPath(rawPath);
  if (language === "en") {
    return [
      "# Session Titles (antigravity-session-titles)",
      "",
      "Maintain a three-part title for the current root conversation: `Status | Core change | Current progress`.",
      "",
      "- Prefer `Status` from: `Chatting`, `Scoping`, `Planning`, `Building`, `Testing`, `Fixing`, `Awaiting confirmation`, `Completed`, `Paused` (use `Chatting` for casual Q&A without hands-on work); when a specific phase or environment matters, use a concise 1–3 word status without punctuation (e.g. `Investigating`, `Reviewing`, `Staging deploy`, `Prod deploy`, `Prod QA`, `Operating`, `Blocked`).",
      "- `Core change` is a 2–8 word description of the core functional change of the whole conversation (or core topic for Q&A). Finalize it within 5 turns; it auto-locks upon entering implementation/delivery or by turn 5. Omit `--summary` on routine phase updates once finalized.",
      "- `Current progress` is a short phrase describing the current step. Do not include `|` or `｜` inside any segment.",
      "- After understanding the user's request (including a chat-only first turn), and whenever the phase or a major milestone changes (typically 2–5 updates per conversation; skip minor sub-steps), run this single command with `run_command` (always single-quote each value; never chain with `&&`, `;`, or `|` or it will trigger an approval prompt):",
      "",
      "```bash",
      `node ${cmdPath} --status 'Building' --summary 'Session titles plugin' --progress 'Implement hooks'`,
      "```",
      "",
      "- Do not call this command in subagent conversations or unattended scheduled/batch jobs, and do not repeat it when the title is still accurate.",
      "- Do not mention routine title updates to the user. If the script reports locked segments or whole-title protection, respect the result and do not try to overwrite manually edited text.",
      "",
    ].join("\n");
  }
  return [
    "# 会话标题（antigravity-session-titles 插件）",
    "",
    "为当前根会话维护三段式标题：`状态｜核心改动｜当前进展`。",
    "",
    "- `状态`优先使用常用词：`聊天`、`摸底`、`方案`、`开发中`、`测试`、`修复`、`待确认`、`已完成`、`搁置`（纯聊天或问答、不动手干活时用 `聊天`）；需要细分环节或环境时，可直接使用 2–6 字无标点短状态（如 `调研`、`排查`、`审查中`、`测试发版中`、`待发布`、`生产发布中`、`生产验收中`、`运维中`、`运行中`、`受阻`）。已完成会话若开启返工，应及时切回当前执行态。",
    "- `核心改动`用 4–12 字概括整个会话的核心功能改动（纯问答写核心议题，不要照抄原句或写单步操作）；在前 5 轮内定型，进入实施/交付态（如 `开发中`/`审查中`/`测试`/`修复`/`生产发布中`/`已完成`）或满 5 轮后自动锁定不再改动，常规推进阶段不传 `--summary`。",
    "- `当前进展`用简短词组说明当前正在做的事；任何一段都不能包含分隔符 `｜` 或 `|`。",
    "- 理解需求后的首轮（含纯聊天/问答），以及**状态切换或里程碑级进展明显变化**时，尽早用 `run_command` 执行下面这条独立命令（常规会话通常 2–5 次，不要每个小步骤都重复调用；参数一律用单引号包住，**绝不要用 `&&`、`;` 或 `|` 与其他命令拼接**，否则会触发权限审批弹窗）：",
    "",
    "```bash",
    `node ${cmdPath} --status '开发中' --summary 'Antigravity 标题插件' --progress '实现核心脚本'`,
    "```",
    "",
    "- 子代理会话与无人值守的后台定时巡检/短批处理任务不要执行此命令；标题仍准确时不要重复执行。",
    "- 更新标题时不要在回复中向用户提起。如果脚本提示某段已锁定或整名保护，遵守脚本返回结果，不要反复尝试覆盖人工修改。",
    "",
  ].join("\n");
}

function renderGeminiExtensionRule(language) {
  if (language === "en") {
    return [
      "# Session Titles (gemini-session-titles)",
      "",
      "Maintain a three-part title for this Gemini CLI session: `Status | Core change | Current progress`.",
      "",
      "- Prefer `Status` from: `Chatting`, `Scoping`, `Planning`, `Building`, `Testing`, `Fixing`, `Awaiting confirmation`, `Completed`, `Paused` (use `Chatting` for Q&A without hands-on work); when a specific phase or environment matters, use a concise 1–3 word status without punctuation (e.g. `Investigating`, `Reviewing`, `Staging deploy`, `Prod deploy`, `Prod QA`, `Operating`, `Blocked`).",
      "- `Core change` is a 2–8 word description of the core functional change of the whole conversation (or core topic for Q&A). Finalize it within 5 turns; it auto-locks upon entering implementation/delivery or by turn 5. Omit `summary` on routine phase updates once finalized.",
      "- `Current progress` is a concise phrase for the current step. Never include `|` or `｜` in any segment.",
      "- Call the `set_session_title` tool as soon as you understand the request (including a chat-only first turn) and whenever the phase or topic changes significantly. Do not call it while the title is still accurate.",
      "- Do not mention routine title updates to the user. Respect any locked segments reported by the tool.",
      "",
    ].join("\n");
  }
  return [
    "# 会话标题（gemini-session-titles 扩展）",
    "",
    "为当前 Gemini CLI 会话维护三段式标题：`状态｜核心改动｜当前进展`。",
    "",
    "- `状态`优先使用常用词：`聊天`、`摸底`、`方案`、`开发中`、`测试`、`修复`、`待确认`、`已完成`、`搁置`（纯聊天或问答、不动手干活时用 `聊天`）；需要细分环节或环境时，可直接使用 2–6 字无标点短状态（如 `调研`、`排查`、`审查中`、`测试发版中`、`待发布`、`生产发布中`、`生产验收中`、`运维中`、`运行中`、`受阻`）。已完成会话若开启返工，应及时切回当前执行态。",
    "- `核心改动`用 4–12 字概括整个会话的核心功能改动（纯问答写核心议题，不要照抄原句或写单步操作）；在前 5 轮内定型，进入实施/交付态（如 `开发中`/`审查中`/`测试`/`修复`/`生产发布中`/`已完成`）或满 5 轮后自动锁定不再改动，常规推进阶段不传 `summary`。",
    "- `当前进展`用简短词组说明当前正在做的事；任何一段都不能包含分隔符 `｜` 或 `|`。",
    "- 理解需求后（含纯聊天的首轮），以及阶段或主题明显变化时，尽早调用 `set_session_title` 工具；标题仍准确时不要重复调用。",
    "- 更新标题时不要在回复中向用户提起；如果工具提示某段已锁定或整名保护，遵守返回结果，不要反复覆盖。",
    "",
  ].join("\n");
}

function writePluginLanguageConfig(configFile, requestedLanguage) {
  let existing = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed;
    }
  } catch {
    // 首次安装或配置缺失时新建
  }
  const savedLanguage = ["zh", "en"].includes(existing.language) ? existing.language : null;
  const language = requestedLanguage ?? savedLanguage ?? "zh";
  const next = { ...existing, language };
  fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
  writeFileAtomic(configFile, `${JSON.stringify(next, null, 2)}\n`);
  return language;
}

function scanRuleConflictsReadOnly(files) {
  const findings = [];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    try {
      const text = fs.readFileSync(file, "utf8");
      const lines = findTitleRuleConflicts(text, file);
      if (lines.length > 0) {
        findings.push(`${displayPath(file)} 第 ${lines.join("、")} 行`);
      }
    } catch {
      // 忽略无法读取的文件
    }
  }
  return findings;
}

function copyAntigravityPlugin(sourceRoot, geminiConfigDir) {
  const source = path.join(sourceRoot, "plugins", ANTIGRAVITY_PLUGIN_NAME);
  const target = path.join(geminiConfigDir, "plugins", ANTIGRAVITY_PLUGIN_NAME);
  requireSource(source, "directory", "Antigravity 插件目录");
  requireSource(path.join(source, "plugin.json"), "file", "Antigravity 插件清单");
  requireSource(path.join(source, "hooks.json"), "file", "Antigravity 钩子配置");
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true });
  return target;
}

function installAntigravity(sourceRoot, geminiConfigDir, dataDir, options) {
  section("Antigravity");
  let pluginTarget;
  step("同步插件文件", () => {
    pluginTarget = copyAntigravityPlugin(sourceRoot, geminiConfigDir);
    return { hint: displayPath(pluginTarget) };
  });
  let language = "zh";
  step("写入语言与规则", () => {
    const configFile = path.join(dataDir, "config.json");
    language = writePluginLanguageConfig(configFile, options.language);
    const scriptPath = path.join(pluginTarget, "scripts", "set-title.mjs");
    const renderedRule = renderAntigravityAgentsRule(language, displayPath(scriptPath));
    const ruleFile = path.join(pluginTarget, "rules", "AGENTS.md");
    fs.mkdirSync(path.dirname(ruleFile), { recursive: true });
    writeFileAtomic(ruleFile, renderedRule, 0o644);
    note(`标题语言：${language === "en" ? "English" : "中文"}，未修改 config.json`);
    return { hint: displayPath(configFile) };
  });
  step("检查全局规则", () => {
    const conflicts = scanRuleConflictsReadOnly([
      path.join(geminiConfigDir, "GEMINI.md"),
      path.join(geminiConfigDir, "AGENTS.md"),
    ]);
    if (conflicts.length > 0) {
      return {
        hint: displayPath(geminiConfigDir),
        warning: `检测到疑似手写的会话标题规则（${conflicts.join("；")}），插件已自带规则，建议核对以免冲突。`,
      };
    }
    return { hint: "无冲突" };
  });
  return "新开一个 Antigravity 会话即可生效（也可在 Customizations 页面查看或开关 antigravity-session-titles）";
}

function removeAntigravity(geminiConfigDir) {
  section("Antigravity");
  const pluginTarget = path.join(geminiConfigDir, "plugins", ANTIGRAVITY_PLUGIN_NAME);
  step("删除插件副本", () => {
    if (!fs.existsSync(pluginTarget)) {
      return { hint: "不存在" };
    }
    fs.rmSync(pluginTarget, { recursive: true, force: true });
    return { hint: displayPath(pluginTarget) };
  });
  console.log(`\n  ${green(bold("Antigravity 插件已卸载"))}`);
  return "已保留历史会话标题与状态记录；新开会话将不再使用本插件";
}

function copyGeminiExtension(sourceRoot, geminiCliHome) {
  const source = path.join(sourceRoot, "plugins", GEMINI_EXTENSION_NAME);
  const target = path.join(geminiCliHome, "extensions", GEMINI_EXTENSION_NAME);
  requireSource(source, "directory", "Gemini CLI 扩展目录");
  requireSource(path.join(source, "gemini-extension.json"), "file", "Gemini CLI 扩展清单");
  requireSource(path.join(source, "hooks", "hooks.json"), "file", "Gemini CLI 钩子配置");
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true });
  return target;
}

function inspectGeminiCliSettings(settingsFile) {
  if (!fs.existsSync(settingsFile)) {
    return { dynamicWindowTitleWarning: true, hooksDisabledWarning: false };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    const dynamicWindowTitleWarning = parsed?.ui?.dynamicWindowTitle !== false;
    const hooksDisabledWarning = parsed?.tools?.enableHooks === false;
    return { dynamicWindowTitleWarning, hooksDisabledWarning };
  } catch {
    return { dynamicWindowTitleWarning: false, hooksDisabledWarning: false, parseError: true };
  }
}

function installGeminiCli(sourceRoot, geminiCliHome, dataDir, options) {
  section("Gemini CLI");
  let extensionTarget;
  step("同步扩展文件", () => {
    extensionTarget = copyGeminiExtension(sourceRoot, geminiCliHome);
    return { hint: displayPath(extensionTarget) };
  });
  let language = "zh";
  step("写入语言与规则", () => {
    const configFile = path.join(dataDir, "config.json");
    language = writePluginLanguageConfig(configFile, options.language);
    writeFileAtomic(path.join(extensionTarget, "GEMINI.md"), renderGeminiExtensionRule(language), 0o644);
    note(`标题语言：${language === "en" ? "English" : "中文"}`);
    return { hint: displayPath(configFile) };
  });
  step("检查配置与规则", () => {
    const settingsFile = path.join(geminiCliHome, "settings.json");
    const check = inspectGeminiCliSettings(settingsFile);
    const warnings = [];
    if (check.hooksDisabledWarning) {
      warnings.push(`${displayPath(settingsFile)} 中 tools.enableHooks 为 false，请改为 true 以启用钩子`);
    }
    if (check.dynamicWindowTitleWarning) {
      warnings.push(
        `建议在 ${displayPath(settingsFile)} 中设置 "ui": { "dynamicWindowTitle": false }，避免 CLI 状态图标覆盖终端三段标题`,
      );
    }
    const conflicts = scanRuleConflictsReadOnly([path.join(geminiCliHome, "GEMINI.md")]);
    if (conflicts.length > 0) {
      warnings.push(`检测到疑似手写标题规则（${conflicts.join("；")}），建议核对以免冲突`);
    }
    if (warnings.length > 0) {
      return { hint: displayPath(geminiCliHome), warning: warnings.join("；") };
    }
    return { hint: "配置就绪" };
  });
  return "重启 gemini CLI 验证扩展与 set_session_title 工具生效";
}

function removeGeminiCli(geminiCliHome) {
  section("Gemini CLI");
  const extensionTarget = path.join(geminiCliHome, "extensions", GEMINI_EXTENSION_NAME);
  step("删除扩展副本", () => {
    if (!fs.existsSync(extensionTarget)) {
      return { hint: "不存在" };
    }
    fs.rmSync(extensionTarget, { recursive: true, force: true });
    return { hint: displayPath(extensionTarget) };
  });
  console.log(`\n  ${green(bold("Gemini CLI 扩展已卸载"))}`);
  return "已保留历史会话记录；重启 gemini CLI 后不再加载本扩展";
}

function copyT3Plugin(sourceRoot, t3Home) {
  const source = path.join(sourceRoot, "plugins", T3_PLUGIN_NAME);
  const target = path.join(t3Home, "plugins", T3_PLUGIN_NAME);
  requireSource(source, "directory", "T3 Code 插件目录");
  requireSource(path.join(source, "scripts", "mcp-server.mjs"), "file", "T3 Code MCP 入口脚本");
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true });
  return target;
}

function updateT3McpSettings(settingsFile, serverEntry) {
  let settings = {};
  if (fs.existsSync(settingsFile)) {
    let raw;
    try {
      raw = fs.readFileSync(settingsFile, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("顶层不是 JSON 对象");
      }
      settings = parsed;
    } catch (error) {
      throw new Error(
        `无法解析 ${displayPath(settingsFile)}（${error instanceof Error ? error.message : String(error)}），未作修改。`,
      );
    }
  }
  if (
    settings.mcpServers !== undefined &&
    (settings.mcpServers === null || typeof settings.mcpServers !== "object" || Array.isArray(settings.mcpServers))
  ) {
    throw new Error(`${displayPath(settingsFile)} 中的 mcpServers 不是对象，已中止以避免破坏现有配置。`);
  }
  const existingServers = settings.mcpServers ? { ...settings.mcpServers } : {};
  const previousJson = JSON.stringify(existingServers[T3_MCP_SERVER_NAME] ?? null);
  const nextJson = JSON.stringify(serverEntry ?? null);
  if (previousJson === nextJson) {
    return { changed: false, backup: null };
  }
  const backup = backupFile(settingsFile);
  if (serverEntry === null) {
    delete existingServers[T3_MCP_SERVER_NAME];
  } else {
    existingServers[T3_MCP_SERVER_NAME] = serverEntry;
  }
  const nextSettings = { ...settings, mcpServers: existingServers };
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  writeFileAtomic(settingsFile, `${JSON.stringify(nextSettings, null, 2)}\n`, 0o600);
  return { changed: true, backup };
}

function resolveStableNodeCommand({
  execPath = process.execPath,
  platform = process.platform,
  env = process.env,
  existsSyncImpl = fs.existsSync,
  realpathSyncImpl = fs.realpathSync,
} = {}) {
  const candidates = [];
  if (platform === "darwin") {
    candidates.push("/opt/homebrew/bin/node", "/usr/local/bin/node");
  }
  const envPath = typeof env?.PATH === "string" ? env.PATH : "";
  const nodeBinary = platform === "win32" ? "node.exe" : "node";
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, nodeBinary);
    if (!candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  }

  let resolvedExec = execPath;
  try {
    resolvedExec = realpathSyncImpl(execPath);
  } catch {
    // 忽略无法解析的虚拟路径
  }

  // 优先选用指向同一可执行文件、且不落入 Homebrew Cellar 具体补丁目录的稳定软链
  for (const candidate of candidates) {
    if (!existsSyncImpl(candidate) || /[/\\]Cellar[/\\]/u.test(candidate)) {
      continue;
    }
    try {
      if (realpathSyncImpl(candidate) === resolvedExec) {
        return candidate;
      }
    } catch {
      // 忽略失效软链
    }
  }

  // Homebrew keg-only 配方（如 node@24）回退到稳定 opt 软链，避免 brew upgrade 后补丁目录消失
  const cellarMatch =
    platform === "darwin"
      ? resolvedExec.match(/^(\/opt\/homebrew|\/usr\/local)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/u)
      : null;
  if (cellarMatch) {
    const [, brewPrefix, formula] = cellarMatch;
    const formulaOptBin = path.join(brewPrefix, "opt", formula, "bin", "node");
    if (existsSyncImpl(formulaOptBin)) {
      return formulaOptBin;
    }
  }

  return execPath;
}

function buildT3McpServerEntry(
  t3Home,
  pluginTarget,
  dataDir,
  nodeCommand = resolveStableNodeCommand(),
) {
  const entryScript = path.join(pluginTarget, "scripts", "mcp-server.mjs");
  const defaultT3Home = path.join(os.homedir(), ".t3");
  const defaultDataDir = path.join(t3Home, "session-titles");
  const envList = [];
  if (path.resolve(t3Home) !== path.resolve(defaultT3Home)) {
    envList.push({
      name: "T3CODE_HOME",
      value: path.resolve(t3Home),
      sensitive: false,
    });
  }
  if (path.resolve(dataDir) !== path.resolve(defaultDataDir)) {
    envList.push({
      name: "T3_TITLE_DATA_DIR",
      value: path.resolve(dataDir),
      sensitive: false,
    });
  }
  return {
    enabled: true,
    transport: {
      type: "stdio",
      command: nodeCommand,
      args: [entryScript],
      env: envList,
    },
  };
}

function installT3(sourceRoot, t3Home, dataDir, options) {
  section("T3 Code");
  let pluginTarget;
  step("同步插件文件", () => {
    pluginTarget = copyT3Plugin(sourceRoot, t3Home);
    return { hint: displayPath(pluginTarget) };
  });
  let language = "zh";
  step("写入语言配置", () => {
    const configFile = path.join(dataDir, "config.json");
    language = writePluginLanguageConfig(configFile, options.language);
    note(`标题语言：${language === "en" ? "English" : "中文"}`);
    return { hint: displayPath(configFile) };
  });
  step("注册环境级 MCP 服务", () => {
    const settingsFile = path.join(t3Home, "userdata", "settings.json");
    const entry = buildT3McpServerEntry(t3Home, pluginTarget, dataDir);
    const result = updateT3McpSettings(settingsFile, entry);
    if (result.backup) {
      note(`已备份原配置：${displayPath(result.backup)}`);
    }
    return { hint: result.changed ? `${displayPath(settingsFile)}（已写入 ${T3_MCP_SERVER_NAME}）` : "已是最新" };
  });
  return "在 T3 Code 中新开一个主线程即可生效（跨 Antigravity / Codex / Claude Code 等所有 Provider 自动可用）";
}

function removeT3(t3Home) {
  section("T3 Code");
  const settingsFile = path.join(t3Home, "userdata", "settings.json");
  step("移除受管 MCP 条目", () => {
    if (!fs.existsSync(settingsFile)) {
      return { hint: "配置文件不存在" };
    }
    const result = updateT3McpSettings(settingsFile, null);
    if (result.backup) {
      note(`已备份原配置：${displayPath(result.backup)}`);
    }
    return { hint: result.changed ? displayPath(settingsFile) : "未注册" };
  });
  const pluginTarget = path.join(t3Home, "plugins", T3_PLUGIN_NAME);
  step("删除插件副本", () => {
    if (!fs.existsSync(pluginTarget)) {
      return { hint: "不存在" };
    }
    fs.rmSync(pluginTarget, { recursive: true, force: true });
    return { hint: displayPath(pluginTarget) };
  });
  console.log(`\n  ${green(bold("T3 Code 插件已卸载"))}`);
  return "已保留已有线程标题与状态记录；新开线程将不再加载 set_session_title 工具";
}

function readVersion(sourceRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(sourceRoot, "package.json"), "utf8")).version;
  } catch {
    return null;
  }
}
function printBanner(sourceRoot, options) {
  const version = readVersion(sourceRoot);
  const language = { zh: "中文", en: "English" }[options.language];
  console.log("");
  console.log(`  ${bold(cyan("Agent Session Titles"))}${version ? dim(`  v${version}`) : ""}`);
  console.log(`  ${dim(`会话标题插件安装器${language ? ` · 标题语言：${language}` : ""}`)}`);
}

function install(options) {
  const { target } = options;
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
  if (!Number.isInteger(nodeMajor) || nodeMajor < 20) {
    throw new Error(`需要 Node.js 20 或更新版本，当前版本为 ${process.versions.node}。`);
  }

  const hasCodex = commandExists("codex");
  const hasClaude = commandExists("claude");
  const dshHome = resolveConfigDirectory(
    process.env.DSH_HOME,
    path.join(os.homedir(), ".dsh"),
  );
  const hasDsh = commandExists("dsh") || fs.existsSync(path.join(dshHome, "profiles"));
  const geminiConfigDir = resolveConfigDirectory(
    process.env.GEMINI_CONFIG_DIR,
    path.join(os.homedir(), ".gemini", "config"),
  );
  const antigravityDataDir = resolveConfigDirectory(
    process.env.ANTIGRAVITY_TITLE_DATA_DIR,
    path.join(os.homedir(), ".gemini", "antigravity-session-titles"),
  );
  const hasAntigravity =
    commandExists("agy") ||
    fs.existsSync(geminiConfigDir) ||
    fs.existsSync("/Applications/Antigravity.app");
  const geminiCliHome = resolveConfigDirectory(
    process.env.GEMINI_CLI_HOME,
    path.join(os.homedir(), ".gemini"),
  );
  const geminiTitleDataDir = resolveConfigDirectory(
    process.env.GEMINI_TITLE_DATA_DIR,
    path.join(geminiCliHome, "gemini-session-titles"),
  );
  const hasGeminiCli =
    commandExists("gemini") ||
    fs.existsSync(path.join(geminiCliHome, "settings.json")) ||
    fs.existsSync(path.join(geminiCliHome, "extensions")) ||
    Boolean(process.env.GEMINI_CLI_HOME && fs.existsSync(geminiCliHome));
  const t3Home = resolveConfigDirectory(
    process.env.T3CODE_HOME,
    path.join(os.homedir(), ".t3"),
  );
  const t3DataDir = resolveConfigDirectory(
    process.env.T3_TITLE_DATA_DIR,
    path.join(t3Home, "session-titles"),
  );
  const hasT3 =
    commandExists("t3") ||
    fs.existsSync(path.join(t3Home, "userdata", "settings.json")) ||
    fs.existsSync(path.join(t3Home, "bin", "t3")) ||
    Boolean(process.env.T3CODE_HOME && fs.existsSync(t3Home));

  const installCodexClient =
    target === "auto" ? hasCodex : target === "codex" || target === "both";
  const installClaudeClient =
    target === "auto" ? hasClaude : target === "claude" || target === "both";
  const installDshClient = Boolean(options.dsh);
  const installAntigravityClient = options.antigravityExplicit
    ? true
    : Boolean(options.antigravity && hasAntigravity);
  const installGeminiCliClient = options.geminiExplicit
    ? true
    : Boolean(options.gemini && hasGeminiCli);
  const installT3Client = options.t3Explicit
    ? true
    : Boolean(options.t3 && hasT3);

  const missingClients = [];
  if (installCodexClient && !hasCodex) {
    missingClients.push("codex");
  }
  if (installClaudeClient && !hasClaude) {
    missingClients.push("claude");
  }
  if (installDshClient && !hasDsh) {
    missingClients.push("dsh");
  }
  if (options.antigravityExplicit && !hasAntigravity) {
    missingClients.push("antigravity（未找到 ~/.gemini/config、agy 命令或 Antigravity 应用）");
  }
  if (options.geminiExplicit && !hasGeminiCli) {
    missingClients.push("gemini（未在 PATH 中找到 gemini 命令，也未找到 ~/.gemini 配置目录）");
  }
  if (options.t3Explicit && !hasT3) {
    missingClients.push("t3（未找到 ~/.t3/userdata/settings.json 或 ~/.t3/bin/t3）");
  }
  if (missingClients.length > 0) {
    throw new Error(
      `所选安装目标未就绪：${missingClients.join("、")}。未作任何修改。`,
    );
  }
  if (
    target === "auto" &&
    !hasCodex &&
    !hasClaude &&
    !installDshClient &&
    !installAntigravityClient &&
    !installGeminiCliClient &&
    !installT3Client
  ) {
    throw new Error("PATH 中未检测到 codex 或 claude；如需安装 Antigravity / Gemini CLI / DSH / T3 Code，请显式指定 --antigravity、--gemini、--dsh 或 --t3。");
  }

  const sourceRoot = path.resolve(__dirname, "..");
  const codexHome = resolveConfigDirectory(
    process.env.CODEX_HOME,
    path.join(os.homedir(), ".codex"),
  );
  const claudeConfigDir = resolveConfigDirectory(
    process.env.CLAUDE_CONFIG_DIR,
    path.join(os.homedir(), ".claude"),
  );
  const targetRoot = path.join(codexHome, "marketplaces", CODEX_MARKETPLACE_NAME);
  const childEnv = {
    ...process.env,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeConfigDir,
    DSH_HOME: dshHome,
  };
  const failures = [];
  const nextSteps = [];

  printBanner(sourceRoot, options);

  if (installCodexClient) {
    try {
      nextSteps.push(installCodex(sourceRoot, targetRoot, codexHome, childEnv, options));
    } catch (error) {
      failures.push(`Codex：${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (target === "auto") {
    section("Codex");
    printStepLine(dim("–"), dim("跳过：PATH 中未检测到 codex"));
  }

  if (installClaudeClient) {
    try {
      nextSteps.push(installClaude(
        sourceRoot,
        claudeConfigDir,
        path.join(codexHome, "marketplaces", LEGACY_CODEX_MARKETPLACE.directory, "claude-marketplace"),
        childEnv,
        options,
      ));
    } catch (error) {
      failures.push(`Claude：${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (target === "auto") {
    section("Claude Code");
    printStepLine(dim("–"), dim("跳过：PATH 中未检测到 claude"));
  }

  if (installDshClient) {
    try {
      nextSteps.push(installDsh(sourceRoot, dshHome, options));
    } catch (error) {
      failures.push(`DeepSeek Harness：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (installAntigravityClient) {
    try {
      nextSteps.push(installAntigravity(sourceRoot, geminiConfigDir, antigravityDataDir, options));
    } catch (error) {
      failures.push(`Antigravity：${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (options.all) {
    section("Antigravity");
    printStepLine(dim("–"), dim("跳过：未检测到 Antigravity 配置目录或 agy 命令"));
  }

  if (installGeminiCliClient) {
    try {
      nextSteps.push(installGeminiCli(sourceRoot, geminiCliHome, geminiTitleDataDir, options));
    } catch (error) {
      failures.push(`Gemini CLI：${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (options.all) {
    section("Gemini CLI");
    printStepLine(dim("–"), dim("跳过：未检测到 gemini 命令或 ~/.gemini 扩展配置"));
  }

  if (installT3Client) {
    try {
      nextSteps.push(installT3(sourceRoot, t3Home, t3DataDir, options));
    } catch (error) {
      failures.push(`T3 Code：${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (options.all) {
    section("T3 Code");
    printStepLine(dim("–"), dim("跳过：未检测到 T3 Code 配置目录或 t3 命令"));
  }

  if (failures.length > 0) {
    throw new Error(`安装未全部完成：\n- ${failures.join("\n- ")}`);
  }

  console.log(`\n  ${green(bold("安装完成"))}`);
  console.log(`  ${dim("下一步：")}`);
  nextSteps.forEach((text, index) => console.log(`  ${dim(`${index + 1}.`)} ${text}`));
  console.log("");
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    printHelp();
    return;
  }
  const options = parseOptions(args);
  if (options.removeRules) {
    removeGlobalRules(options);
    return;
  }
  if (options.removeDsh) {
    removeDsh(options);
    return;
  }
  if (options.removeAntigravity || options.removeGemini || options.removeT3) {
    const nextSteps = [];
    if (options.removeAntigravity) {
      const geminiConfigDir = resolveConfigDirectory(
        process.env.GEMINI_CONFIG_DIR,
        path.join(os.homedir(), ".gemini", "config"),
      );
      nextSteps.push(removeAntigravity(geminiConfigDir));
    }
    if (options.removeGemini) {
      const geminiCliHome = resolveConfigDirectory(
        process.env.GEMINI_CLI_HOME,
        path.join(os.homedir(), ".gemini"),
      );
      nextSteps.push(removeGeminiCli(geminiCliHome));
    }
    if (options.removeT3) {
      const t3Home = resolveConfigDirectory(
        process.env.T3CODE_HOME,
        path.join(os.homedir(), ".t3"),
      );
      nextSteps.push(removeT3(t3Home));
    }
    console.log(`  ${dim("下一步：")}`);
    nextSteps.forEach((text, index) => console.log(`  ${dim(`${index + 1}.`)} ${text}`));
    console.log("");
    return;
  }
  install(options);
}

// 仅在直接执行时安装，便于测试按模块引入迁移逻辑而不触发安装
if (require.main === module) {
  try {
    main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`\n  ${red(bold("错误"))} ${message.split("\n").join("\n  ")}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  copyCodexMarketplace,
  findTitleRuleConflicts,
  parseOptions,
  renderRulesBlock,
  updateRulesFile,
  renderDshPatchBlock,
  renderDshDisableBlock,
  dshBundleInstalled,
  updateDshPatch,
  removeDshPatch,
  listDshProfiles,
  resolveDshProfiles,
  isLegacyInstantTitleHook,
  removeLegacyClaudeMarketplace,
  isStandaloneLegacyCommand,
  migrateLegacyHooks,
  referencesLegacySessionTitleHook,
  copyAntigravityPlugin,
  installAntigravity,
  removeAntigravity,
  renderAntigravityAgentsRule,
  copyGeminiExtension,
  installGeminiCli,
  removeGeminiCli,
  renderGeminiExtensionRule,
  inspectGeminiCliSettings,
  copyT3Plugin,
  resolveStableNodeCommand,
  buildT3McpServerEntry,
  updateT3McpSettings,
  installT3,
  removeT3,
};
