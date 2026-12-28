const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const INSTALLER_PATH = path.join(REPO_ROOT, "bin", "agent-session-titles.cjs");
const { parseOptions, resolveStableNodeCommand } = require("../bin/agent-session-titles.cjs");

function makeTempDir(prefix = "session-titles-inst-t3-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runInstaller(args, env) {
  return spawnSync(process.execPath, [INSTALLER_PATH, ...args], {
    env: { ...process.env, NO_COLOR: "1", ...env },
    encoding: "utf8",
  });
}

test("parseOptions 支持 --t3 / --t3-code / --remove-t3 与互斥校验", () => {
  const t3 = parseOptions(["--t3"]);
  assert.equal(t3.target, "none");
  assert.equal(t3.t3, true);
  assert.equal(t3.t3Explicit, true);
  assert.equal(t3.removeT3, false);

  const alias = parseOptions(["--t3-code", "--lang", "en"]);
  assert.equal(alias.t3, true);
  assert.equal(alias.language, "en");

  const rm = parseOptions(["--remove-t3-code"]);
  assert.equal(rm.removeT3, true);

  const all = parseOptions(["--all"]);
  assert.equal(all.t3, true);
  assert.equal(all.t3Explicit, false);

  assert.throws(() => parseOptions(["--t3", "--all"]), /不能/);
  assert.throws(() => parseOptions(["--t3", "--t3-code"]), /不能/);
  assert.throws(() => parseOptions(["--remove-t3", "--lang", "zh"]), /不能与其它安装参数/);
  assert.throws(() => parseOptions(["--remove-t3", "--t3"]), /不能与其它安装参数/);
});

test("安装器端到端安装 T3 Code 插件、备份并更新 settings.json、切语言与卸载", () => {
  const root = makeTempDir();
  const t3Home = path.join(root, "t3-home");
  const userdataDir = path.join(t3Home, "userdata");
  fs.mkdirSync(userdataDir, { recursive: true });

  const settingsFile = path.join(userdataDir, "settings.json");
  const initialSettings = {
    environmentName: "Test Mac",
    mcpServers: {
      codegraph: {
        enabled: true,
        transport: { type: "stdio", command: "codegraph", args: ["serve", "--mcp"], env: [] },
      },
    },
  };
  fs.writeFileSync(settingsFile, `${JSON.stringify(initialSettings, null, 2)}\n`, { mode: 0o600 });

  const env = { T3CODE_HOME: t3Home };

  try {
    // 1. 首次安装（默认中文）
    const first = runInstaller(["--t3"], env);
    assert.equal(first.status, 0, first.stderr || first.stdout);

    const pluginEntry = path.join(t3Home, "plugins", "t3-session-titles", "scripts", "mcp-server.mjs");
    assert.equal(fs.existsSync(pluginEntry), true);

    const configFile = path.join(t3Home, "session-titles", "config.json");
    assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).language, "zh");

    const updatedSettings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    assert.equal(updatedSettings.environmentName, "Test Mac");
    assert.deepEqual(updatedSettings.mcpServers.codegraph, initialSettings.mcpServers.codegraph);
    assert.deepEqual(updatedSettings.mcpServers["agent-session-titles"], {
      enabled: true,
      transport: {
        type: "stdio",
        command: resolveStableNodeCommand(),
        args: [pluginEntry],
        env: [{ name: "T3CODE_HOME", value: t3Home, sensitive: false }],
      },
    });
    const backupsAfterInstall = fs.readdirSync(userdataDir).filter((name) => name.startsWith("settings.json.bak-")).sort();
    assert.equal(backupsAfterInstall.length, 1, "首次修改 settings.json 应生成 1 份备份");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(userdataDir, backupsAfterInstall[0]), "utf8")),
      initialSettings,
      "首份备份内容应与原始 settings.json 完全一致",
    );

    // 2. 切换英文并验证不传 --lang 重装保留英文
    const enInstall = runInstaller(["--t3-code", "--lang", "en"], env);
    assert.equal(enInstall.status, 0, enInstall.stderr || enInstall.stdout);
    assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).language, "en");

    const keepEn = runInstaller(["--t3"], env);
    assert.equal(keepEn.status, 0, keepEn.stderr || keepEn.stdout);
    assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).language, "en");

    // 3. 卸载（与首次安装可能在同一秒内完成，必须保留独立备份且不覆盖首份原始备份）
    const removed = runInstaller(["--remove-t3"], env);
    assert.equal(removed.status, 0, removed.stderr || removed.stdout);
    assert.equal(fs.existsSync(path.join(t3Home, "plugins", "t3-session-titles")), false);
    const afterRemove = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    assert.equal(afterRemove.mcpServers["agent-session-titles"], undefined);
    assert.deepEqual(afterRemove.mcpServers.codegraph, initialSettings.mcpServers.codegraph);
    assert.equal(fs.existsSync(configFile), true);
    const backupsAfterRemove = fs.readdirSync(userdataDir).filter((name) => name.startsWith("settings.json.bak-")).sort();
    assert.equal(backupsAfterRemove.length, 2, "同秒连续修改必须保留两份独立备份");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(userdataDir, backupsAfterRemove[0]), "utf8")),
      initialSettings,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("自定义 T3_TITLE_DATA_DIR 与自定义 T3CODE_HOME 时自动写入 MCP transport.env", () => {
  const root = makeTempDir();
  const t3Home = path.join(root, "t3-home");
  const customDataDir = path.join(root, "custom-title-data");
  fs.mkdirSync(path.join(t3Home, "userdata"), { recursive: true });
  fs.writeFileSync(path.join(t3Home, "userdata", "settings.json"), "{}\n");

  try {
    const res = runInstaller(["--t3", "--lang", "zh"], {
      T3CODE_HOME: t3Home,
      T3_TITLE_DATA_DIR: customDataDir,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const settings = JSON.parse(fs.readFileSync(path.join(t3Home, "userdata", "settings.json"), "utf8"));
    assert.deepEqual(settings.mcpServers["agent-session-titles"].transport.env, [
      { name: "T3CODE_HOME", value: t3Home, sensitive: false },
      { name: "T3_TITLE_DATA_DIR", value: customDataDir, sensitive: false },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("安装器异常边界：损坏 JSON、非法 mcpServers 拒绝修改；缺失 settings.json 自动新建", () => {
  const root = makeTempDir();
  const badJsonHome = path.join(root, "bad-json");
  fs.mkdirSync(path.join(badJsonHome, "userdata"), { recursive: true });
  fs.writeFileSync(path.join(badJsonHome, "userdata", "settings.json"), "{ invalid json");

  const badServersHome = path.join(root, "bad-servers");
  fs.mkdirSync(path.join(badServersHome, "userdata"), { recursive: true });
  const badServersRaw = JSON.stringify({ mcpServers: ["not-an-object"] });
  fs.writeFileSync(path.join(badServersHome, "userdata", "settings.json"), badServersRaw);

  const emptyHome = path.join(root, "empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });

  try {
    const resBadJson = runInstaller(["--t3"], { T3CODE_HOME: badJsonHome });
    assert.notEqual(resBadJson.status, 0);
    assert.equal(fs.readFileSync(path.join(badJsonHome, "userdata", "settings.json"), "utf8"), "{ invalid json");

    const resBadServers = runInstaller(["--t3"], { T3CODE_HOME: badServersHome });
    assert.notEqual(resBadServers.status, 0);
    assert.equal(fs.readFileSync(path.join(badServersHome, "userdata", "settings.json"), "utf8"), badServersRaw);

    const resNewSettings = runInstaller(["--t3"], { T3CODE_HOME: emptyHome });
    assert.equal(resNewSettings.status, 0, resNewSettings.stderr || resNewSettings.stdout);
    const created = JSON.parse(fs.readFileSync(path.join(emptyHome, "userdata", "settings.json"), "utf8"));
    assert.equal(created.mcpServers["agent-session-titles"].enabled, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveStableNodeCommand 在 macOS Homebrew Cellar 下优先返回稳定软链入口", () => {
  // 1. 默认 Homebrew node 配方：/opt/homebrew/bin/node 指向 Cellar 补丁目录
  const defaultFormula = resolveStableNodeCommand({
    execPath: "/opt/homebrew/Cellar/node/24.11.0/bin/node",
    platform: "darwin",
    env: { PATH: "/opt/homebrew/bin:/usr/bin" },
    existsSyncImpl: (p) => p === "/opt/homebrew/bin/node",
    realpathSyncImpl: (p) =>
      p === "/opt/homebrew/bin/node" ? "/opt/homebrew/Cellar/node/24.11.0/bin/node" : p,
  });
  assert.equal(defaultFormula, "/opt/homebrew/bin/node");

  // 2. Homebrew keg-only node@24 配方：回退到 /opt/homebrew/opt/node@24/bin/node
  const kegOnly = resolveStableNodeCommand({
    execPath: "/opt/homebrew/Cellar/node@24/24.11.0/bin/node",
    platform: "darwin",
    env: { PATH: "/opt/homebrew/Cellar/node@24/24.11.0/bin:/usr/bin" },
    existsSyncImpl: (p) => p === "/opt/homebrew/opt/node@24/bin/node",
    realpathSyncImpl: (p) => p,
  });
  assert.equal(kegOnly, "/opt/homebrew/opt/node@24/bin/node");

  // 3. 普通独立路径原样返回
  const plain = resolveStableNodeCommand({
    execPath: "/custom/node/bin/node",
    platform: "linux",
    env: { PATH: "/usr/bin" },
    existsSyncImpl: () => false,
    realpathSyncImpl: (p) => p,
  });
  assert.equal(plain, "/custom/node/bin/node");
});
