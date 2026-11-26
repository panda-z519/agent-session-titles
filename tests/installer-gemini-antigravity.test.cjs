const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const INSTALLER_PATH = path.join(REPO_ROOT, "bin", "agent-session-titles.cjs");
const {
  parseOptions,
  inspectGeminiCliSettings,
  renderAntigravityAgentsRule,
} = require("../bin/agent-session-titles.cjs");

function makeTempDir(prefix = "session-titles-inst-ag-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runInstaller(args, env) {
  return spawnSync(process.execPath, [INSTALLER_PATH, ...args], {
    env: { ...process.env, NO_COLOR: "1", ...env },
    encoding: "utf8",
  });
}

test("parseOptions 支持 Antigravity 与 Gemini CLI 参数、别名与互斥校验", () => {
  const agy = parseOptions(["--antigravity"]);
  assert.equal(agy.target, "none");
  assert.equal(agy.antigravity, true);
  assert.equal(agy.antigravityExplicit, true);
  assert.equal(agy.gemini, false);

  const agyAlias = parseOptions(["--agy", "--lang", "en"]);
  assert.equal(agyAlias.antigravity, true);
  assert.equal(agyAlias.language, "en");

  const gem = parseOptions(["--gemini-cli"]);
  assert.equal(gem.target, "none");
  assert.equal(gem.gemini, true);
  assert.equal(gem.geminiExplicit, true);

  const bothNew = parseOptions(["--antigravity", "--gemini"]);
  assert.equal(bothNew.target, "none");
  assert.equal(bothNew.antigravity, true);
  assert.equal(bothNew.gemini, true);

  const all = parseOptions(["--all"]);
  assert.equal(all.target, "both");
  assert.equal(all.dsh, true);
  assert.equal(all.antigravity, true);
  assert.equal(all.gemini, true);
  assert.equal(all.all, true);

  const removeBoth = parseOptions(["--remove-agy", "--remove-gemini-cli"]);
  assert.equal(removeBoth.removeAntigravity, true);
  assert.equal(removeBoth.removeGemini, true);

  assert.throws(() => parseOptions(["--antigravity", "--all"]), /不能/);
  assert.throws(() => parseOptions(["--gemini", "--all"]), /不能/);
  assert.throws(() => parseOptions(["--remove-antigravity", "--lang", "zh"]), /不能与其它安装参数/);
  assert.throws(() => parseOptions(["--remove-gemini", "--gemini"]), /不能与其它安装参数/);
});

test("安装器端到端安装、语言切换、保留 config.json 与卸载 Antigravity 插件", () => {
  const root = makeTempDir();
  const geminiConfigDir = path.join(root, "gemini-config");
  const dataDir = path.join(root, "agy-data");
  fs.mkdirSync(geminiConfigDir, { recursive: true });
  const originalConfigJson = JSON.stringify({ userSettings: { theme: "dark" } }, null, 2) + "\n";
  fs.writeFileSync(path.join(geminiConfigDir, "config.json"), originalConfigJson, { mode: 0o600 });
  fs.writeFileSync(path.join(geminiConfigDir, "GEMINI.md"), "# 我的规则\n会话标题必须自定义\n");

  const env = {
    GEMINI_CONFIG_DIR: geminiConfigDir,
    ANTIGRAVITY_TITLE_DATA_DIR: dataDir,
  };

  try {
    // 1. 首次安装（默认中文）
    const first = runInstaller(["--antigravity"], env);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.match(first.stdout, /疑似手写的会话标题规则/);

    const pluginDir = path.join(geminiConfigDir, "plugins", "antigravity-session-titles");
    assert.equal(fs.existsSync(path.join(pluginDir, "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(pluginDir, "hooks.json")), true);
    assert.match(fs.readFileSync(path.join(pluginDir, "rules", "AGENTS.md"), "utf8"), /状态｜会话摘要｜当前进展/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")).language, "zh");
    // 绝对不能修改 Antigravity 的 config.json
    assert.equal(fs.readFileSync(path.join(geminiConfigDir, "config.json"), "utf8"), originalConfigJson);

    // 2. 切换英文，并验证不传 --lang 重装时保留英文
    const enInstall = runInstaller(["--agy", "--lang", "en"], env);
    assert.equal(enInstall.status, 0, enInstall.stderr || enInstall.stdout);
    assert.match(fs.readFileSync(path.join(pluginDir, "rules", "AGENTS.md"), "utf8"), /Status \| Session summary \| Current progress/);

    const keepEn = runInstaller(["--antigravity"], env);
    assert.equal(keepEn.status, 0, keepEn.stderr || keepEn.stdout);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")).language, "en");

    // 3. 卸载
    const removed = runInstaller(["--remove-antigravity"], env);
    assert.equal(removed.status, 0, removed.stderr || removed.stdout);
    assert.equal(fs.existsSync(pluginDir), false);
    assert.equal(fs.existsSync(path.join(dataDir, "config.json")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("安装器端到端安装、配置只读诊断与卸载 Gemini CLI 扩展", () => {
  const root = makeTempDir();
  const geminiCliHome = path.join(root, "gemini-cli-home");
  const dataDir = path.join(root, "gemini-data");
  fs.mkdirSync(geminiCliHome, { recursive: true });
  const settingsFile = path.join(geminiCliHome, "settings.json");
  const originalSettings = JSON.stringify({
    tools: { enableHooks: false },
    ui: { dynamicWindowTitle: true },
  });
  fs.writeFileSync(settingsFile, originalSettings);

  const check = inspectGeminiCliSettings(settingsFile);
  assert.equal(check.dynamicWindowTitleWarning, true);
  assert.equal(check.hooksDisabledWarning, true);

  const env = {
    GEMINI_CLI_HOME: geminiCliHome,
    GEMINI_TITLE_DATA_DIR: dataDir,
  };

  try {
    const res = runInstaller(["--gemini", "--lang", "zh"], env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /dynamicWindowTitle/);
    assert.match(res.stdout, /enableHooks/);
    // 绝不擅自修改用户的 settings.json
    assert.equal(fs.readFileSync(settingsFile, "utf8"), originalSettings);

    const extDir = path.join(geminiCliHome, "extensions", "gemini-session-titles");
    assert.equal(fs.existsSync(path.join(extDir, "gemini-extension.json")), true);
    assert.equal(fs.existsSync(path.join(extDir, "hooks", "hooks.json")), true);
    assert.match(fs.readFileSync(path.join(extDir, "GEMINI.md"), "utf8"), /set_session_title/);

    // 切英文重装
    const enRes = runInstaller(["--gemini-cli", "--lang", "en"], env);
    assert.equal(enRes.status, 0, enRes.stderr || enRes.stdout);
    assert.match(fs.readFileSync(path.join(extDir, "GEMINI.md"), "utf8"), /Status \| Session summary \| Current progress/);

    // 卸载
    const rmRes = runInstaller(["--remove-gemini"], env);
    assert.equal(rmRes.status, 0, rmRes.stderr || rmRes.stdout);
    assert.equal(fs.existsSync(extDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("含空格的 GEMINI_CONFIG_DIR 生成的规则命令自动加双引号", () => {
  const root = makeTempDir();
  const spacedConfigDir = path.join(root, "dir with spaces", "config");
  const dataDir = path.join(root, "agy-data");
  fs.mkdirSync(spacedConfigDir, { recursive: true });

  try {
    const res = runInstaller(["--antigravity", "--lang", "zh"], {
      GEMINI_CONFIG_DIR: spacedConfigDir,
      ANTIGRAVITY_TITLE_DATA_DIR: dataDir,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const ruleText = fs.readFileSync(
      path.join(spacedConfigDir, "plugins", "antigravity-session-titles", "rules", "AGENTS.md"),
      "utf8",
    );
    const expectedQuoted = `"${path.join(spacedConfigDir, "plugins", "antigravity-session-titles", "scripts", "set-title.mjs")}"`;
    assert.equal(ruleText.includes(`node ${expectedQuoted} --status`), true);

    // 若路径以 ~/ 开头且含空格，必须展开为绝对路径再加双引号，避免 shell 不展开引号内的 ~
    const tildeSpacedRule = renderAntigravityAgentsRule(
      "zh",
      "~/dir with spaces/antigravity-session-titles/scripts/set-title.mjs",
    );
    assert.equal(tildeSpacedRule.includes('"~/'), false);
    assert.equal(
      tildeSpacedRule.includes(
        `node "${path.join(os.homedir(), "dir with spaces", "antigravity-session-titles", "scripts", "set-title.mjs")}" --status`,
      ),
      true,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
