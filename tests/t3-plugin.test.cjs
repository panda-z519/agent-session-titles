const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_ROOT = path.join(REPO_ROOT, "plugins", "t3-session-titles");

async function loadModules() {
  const titleMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "scripts", "title.mjs")).href);
  const bridgeMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "scripts", "t3-bridge.mjs")).href);
  const stateMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "scripts", "state.mjs")).href);
  const mcpMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "scripts", "mcp-server.mjs")).href);
  return { titleMod, bridgeMod, stateMod, mcpMod };
}

function makeTempDir(prefix = "t3-titles-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hasSqlite3() {
  const check = spawnSync("sqlite3", ["--version"], { encoding: "utf8" });
  return check.status === 0;
}

test("t3-bridge 使用真实只读 SQLite 读取 title、titleRenamed 与 subagent，且抵御畸形 ID", async () => {
  if (!hasSqlite3()) {
    return;
  }
  const { bridgeMod } = await loadModules();
  const root = makeTempDir();
  const userdataDir = path.join(root, "userdata");
  fs.mkdirSync(userdataDir, { recursive: true });
  const dbPath = path.join(userdataDir, "statev2.sqlite");

  const rootThreadId = "59529cda-1668-4d32-92aa-a6267743693d";
  const subThreadId = "thread:delegated-task:command%3Amcp%3A1234";
  const rootPayload = JSON.stringify({
    id: rootThreadId,
    title: "系统自动生成的标题",
    titleRenamed: false,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId },
  });
  const subPayload = JSON.stringify({
    id: subThreadId,
    title: "子任务标题",
    titleRenamed: true,
    lineage: { parentThreadId: rootThreadId, relationshipToParent: "subagent", rootThreadId },
  });

  const createSql = [
    "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, payload_json TEXT NOT NULL);",
    `INSERT INTO orchestration_v2_projection_threads VALUES ('${rootThreadId}', '系统自动生成的标题', '${rootPayload.replaceAll("'", "''")}');`,
    `INSERT INTO orchestration_v2_projection_threads VALUES ('${subThreadId}', '子任务标题', '${subPayload.replaceAll("'", "''")}');`,
  ].join("\n");
  execFileSync("sqlite3", [dbPath, createSql], { encoding: "utf8" });

  try {
    const snapRoot = bridgeMod.readThreadFromSqlite({ threadId: rootThreadId, env: { T3CODE_HOME: root } });
    assert.equal(snapRoot.title, "系统自动生成的标题");
    assert.equal(snapRoot.titleRenamed, false);
    assert.equal(snapRoot.isSubagent, false);
    assert.equal(snapRoot.source, "sqlite");

    const snapSub = bridgeMod.readThreadFromSqlite({ threadId: subThreadId, env: { T3CODE_HOME: root } });
    assert.equal(snapSub.title, "子任务标题");
    assert.equal(snapSub.titleRenamed, true);
    assert.equal(snapSub.isSubagent, true);

    // 注入、选项注入与路径穿越字符直接被拦截
    assert.equal(bridgeMod.isValidThreadId("abc'; DROP TABLE x;--"), false);
    assert.equal(bridgeMod.isValidThreadId("../etc/passwd"), false);
    assert.equal(bridgeMod.isValidThreadId("--help"), false);
    assert.equal(bridgeMod.isValidThreadId("-flag"), false);
    assert.equal(bridgeMod.isValidThreadId("."), false);
    assert.equal(
      bridgeMod.readThreadFromSqlite({ threadId: "abc' OR '1'='1", env: { T3CODE_HOME: root } }),
      null,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("t3-bridge：SQLite 缺 titleRenamed 时合并 CLI 的 runCount 与 title", async () => {
  if (!hasSqlite3()) {
    return;
  }
  const { bridgeMod } = await loadModules();
  const root = makeTempDir();
  fs.mkdirSync(path.join(root, "userdata"), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  const dbPath = path.join(root, "userdata", "statev2.sqlite");
  const fakeCli = path.join(root, "bin", "t3");
  fs.writeFileSync(fakeCli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const tid = "66666666-7777-8888-9999-000000000000";
  const partialPayload = JSON.stringify({ id: tid, title: "旧投影标题", lineage: { parentThreadId: null } });
  execFileSync(
    "sqlite3",
    [
      dbPath,
      [
        "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, payload_json TEXT NOT NULL);",
        `INSERT INTO orchestration_v2_projection_threads VALUES ('${tid}', '旧投影标题', '${partialPayload.replaceAll("'", "''")}');`,
      ].join("\n"),
    ],
    { encoding: "utf8" },
  );

  try {
    const cliArgsSeen = [];
    const snap = bridgeMod.readThreadSnapshot({
      threadId: tid,
      env: { T3CODE_HOME: root },
      execFileSyncImpl: (cmd, args, opts) => {
        if (cmd === "sqlite3") {
          return execFileSync(cmd, args, opts);
        }
        cliArgsSeen.push(args);
        return JSON.stringify({
          thread: {
            threadId: tid,
            title: "CLI 实时标题",
            titleRenamed: false,
            runCount: 1,
            parentThreadId: null,
          },
        });
      },
    });
    assert.equal(snap.source, "sqlite+cli");
    assert.equal(snap.runCount, 1);
    assert.equal(snap.title, "旧投影标题");
    assert.equal(snap.titleRenamed, false);
    assert.equal(cliArgsSeen.length, 1);
    assert.equal(cliArgsSeen[0].includes("--"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("单步直写模式（Antigravity / ACP 驱动）：首次接管自动标题、更新、段锁、自由格式保护与恢复", async () => {
  const { stateMod } = await loadModules();
  const dataDir = makeTempDir();
  const threadId = "11111111-2222-3333-4444-555555555555";
  const env = {
    T3CODE_THREAD_ID: threadId,
    T3_TITLE_DATA_DIR: dataDir,
    T3_ACP_MCP_NODE: "/fake/node",
    T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:9999/mcp",
    T3_ACP_MCP_AUTHORIZATION: "Bearer super-secret-token",
  };

  let remote = {
    threadId,
    title: "研究分析接入方案",
    titleRenamed: false,
    isSubagent: false,
    runCount: 1,
    source: "sqlite",
  };
  const renameCalls = [];
  const bridge = {
    readThreadSnapshot: () => ({ ...remote }),
    canDirectWrite: () => true,
    renameThreadDirect: ({ title }) => {
      renameCalls.push(title);
      remote = { ...remote, title, titleRenamed: true };
      return { ok: true, title };
    },
  };

  try {
    // 1. titleRenamed === false 允许首次安全接管自动生成的非三段标题
    const first = await stateMod.updateThreadTitle({
      args: { status: "摸底", summary: "T3 Code 接入", progress: "梳理线程与 MCP 机制" },
      env,
      bridge,
    });
    assert.equal(first.ok, true);
    assert.equal(first.changed, true);
    assert.equal(first.applied, "direct");
    assert.equal(first.title, "摸底｜T3 Code 接入｜梳理线程与 MCP 机制");
    assert.equal(renameCalls.length, 1);

    // 2. 用户手动修改中间段后，下次更新保留手改中间段并更新状态与进展
    remote.title = "摸底｜我的自定义主题｜梳理线程与 MCP 机制";
    const second = await stateMod.updateThreadTitle({
      args: { status: "开发中", summary: "试图覆盖", progress: "实现 MCP 状态机" },
      env,
      bridge,
    });
    assert.equal(second.ok, true);
    assert.equal(second.changed, true);
    assert.equal(second.title, "开发中｜我的自定义主题｜实现 MCP 状态机");
    assert.deepEqual(second.locked, ["summary"]);

    // 3. 用户改为自由格式标题 → 整名保护，不再调用 rename
    remote.title = "临时随手改的名字";
    const third = await stateMod.updateThreadTitle({
      args: { status: "测试", progress: "跑回归" },
      env,
      bridge,
    });
    assert.equal(third.ok, true);
    assert.equal(third.changed, false);
    assert.equal(third.protected, true);
    assert.equal(renameCalls.length, 2);

    // 4. 用户改回合法三段式（且含自定义状态词）→ 恢复管理并锁定状态段
    remote.title = "巡检｜我的自定义主题｜人工恢复";
    const fourth = await stateMod.updateThreadTitle({
      args: { status: "已完成", progress: "测试全绿" },
      env,
      bridge,
    });
    assert.equal(fourth.ok, true);
    assert.equal(fourth.changed, true);
    assert.equal(fourth.title, "巡检｜我的自定义主题｜测试全绿");
    assert.deepEqual(fourth.locked, ["status"]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("双步官方桥接模式（Codex / Claude Code）：pending_title 确认转正与漏调不误锁段", async () => {
  const { stateMod } = await loadModules();
  const dataDir = makeTempDir();
  const threadId = "22222222-3333-4444-5555-666666666666";
  const env = {
    T3CODE_THREAD_ID: threadId,
    T3_TITLE_DATA_DIR: dataDir,
  };

  let remote = {
    threadId,
    title: "初始自动标题",
    titleRenamed: false,
    isSubagent: false,
    runCount: 1,
    source: "sqlite",
  };
  const bridge = {
    readThreadSnapshot: () => ({ ...remote }),
    canDirectWrite: () => false,
    renameThreadDirect: () => {
      throw new Error("should not call direct write");
    },
  };

  try {
    // 1. 首次调用：返回 pending_agent_call，记录 pending_title 但不提前写 last_applied_title
    const step1 = await stateMod.updateThreadTitle({
      args: { status: "方案", summary: "T3 插件设计", progress: "起草架构" },
      env,
      bridge,
    });
    assert.equal(step1.ok, true);
    assert.equal(step1.applied, "pending_agent_call");
    assert.equal(step1.nextAction.tool, "t3_thread_update");
    assert.equal(step1.nextAction.arguments.title, "方案｜T3 插件设计｜起草架构");
    assert.match(step1.message, /t3_thread_update/);

    // 2. 模拟 Agent 偶发漏调 t3_thread_update（remote 仍为旧自动标题）→ 下次调用不误锁任何段
    const retry = await stateMod.updateThreadTitle({
      args: { status: "开发中", summary: "T3 插件设计", progress: "编写核心模块" },
      env,
      bridge,
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.applied, "pending_agent_call");
    assert.equal(retry.title, "开发中｜T3 插件设计｜编写核心模块");
    assert.deepEqual(retry.locked, []);

    // 3. 模拟 Agent 成功调用 t3_thread_update 落盘
    remote = { ...remote, title: retry.title, titleRenamed: true };

    // 4. 再次调用进入下一阶段：pending_title 自动转正为 last_applied_title，再产出新标题
    const step2 = await stateMod.updateThreadTitle({
      args: { status: "测试", progress: "运行单元测试" },
      env,
      bridge,
    });
    assert.equal(step2.ok, true);
    assert.equal(step2.applied, "pending_agent_call");
    assert.equal(step2.title, "测试｜T3 插件设计｜运行单元测试");
    assert.deepEqual(step2.locked, []);

    // 5. 模拟 Agent 漏调 step2，且用户手动把旧标题里的进展段改了 → 不误锁状态段，只锁用户真改的段
    remote.title = "开发中｜T3 插件设计｜手改进展";
    const step3 = await stateMod.updateThreadTitle({
      args: { status: "已完成", progress: "试图覆盖进展" },
      env,
      bridge,
    });
    assert.equal(step3.ok, true);
    assert.equal(step3.title, "已完成｜T3 插件设计｜手改进展");
    assert.deepEqual(step3.locked, ["progress"]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("双步模式落盘后用户手改任意段：首轮精准锁段不丢锁，非首轮不误锁全三段", async () => {
  const { stateMod } = await loadModules();
  const dataDir = makeTempDir();

  try {
    // 场景 1：首轮双步落盘后，用户手改中间段 → 只锁 summary，绝不丢失锁定
    const tid1 = "aaaa1111-2222-3333-4444-555566667777";
    let remote1 = { threadId: tid1, title: "自动首轮标题", titleRenamed: false, isSubagent: false, runCount: 1 };
    const bridge1 = {
      readThreadSnapshot: () => ({ ...remote1 }),
      canDirectWrite: () => false,
      renameThreadDirect: () => ({ ok: false }),
    };
    const r1 = await stateMod.updateThreadTitle({
      args: { status: "方案", summary: "初版主题", progress: "梳理设计" },
      env: { T3CODE_THREAD_ID: tid1, T3_TITLE_DATA_DIR: dataDir },
      bridge: bridge1,
    });
    assert.equal(r1.title, "方案｜初版主题｜梳理设计");
    // Agent 成功落盘后，用户只改了中间段
    remote1 = { ...remote1, title: "方案｜用户手改主题｜梳理设计", titleRenamed: true };
    const r2 = await stateMod.updateThreadTitle({
      args: { status: "开发中", summary: "试图覆盖", progress: "编写代码" },
      env: { T3CODE_THREAD_ID: tid1, T3_TITLE_DATA_DIR: dataDir },
      bridge: bridge1,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.title, "开发中｜用户手改主题｜编写代码");
    assert.deepEqual(r2.locked, ["summary"]);

    // 场景 2：非首轮双步落盘后，用户只改中间段 → 只锁 summary，绝不误锁 status 和 progress
    remote1 = { ...remote1, title: "开发中｜用户手改主题｜编写代码" };
    const r3 = await stateMod.updateThreadTitle({
      args: { status: "测试", progress: "跑回归" },
      env: { T3CODE_THREAD_ID: tid1, T3_TITLE_DATA_DIR: dataDir },
      bridge: bridge1,
    });
    assert.equal(r3.title, "测试｜用户手改主题｜跑回归");
    // Agent 成功落盘 r3 后，用户再微调进展段
    remote1 = { ...remote1, title: "测试｜用户手改主题｜用户手改进展" };
    const r4 = await stateMod.updateThreadTitle({
      args: { status: "已完成", progress: "试图覆盖进展" },
      env: { T3CODE_THREAD_ID: tid1, T3_TITLE_DATA_DIR: dataDir },
      bridge: bridge1,
    });
    assert.equal(r4.ok, true);
    assert.equal(r4.title, "已完成｜用户手改主题｜用户手改进展");
    assert.deepEqual(r4.locked, ["summary", "progress"]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("readThreadSnapshot 失败返回 null 时安全报错，绝不触发整名保护或擦除段锁", async () => {
  const { stateMod } = await loadModules();
  const dataDir = makeTempDir();
  const tid = "bbbb1111-2222-3333-4444-555566667777";
  const env = { T3CODE_THREAD_ID: tid, T3_TITLE_DATA_DIR: dataDir };

  let snap = { threadId: tid, title: "摸底｜核心主题｜调研", titleRenamed: true, isSubagent: false };
  const bridge = {
    readThreadSnapshot: () => snap,
    canDirectWrite: () => true,
    renameThreadDirect: ({ title }) => {
      snap = { ...snap, title };
      return { ok: true, title };
    },
  };

  try {
    // 先锁定中间段
    await stateMod.updateThreadTitle({ args: { status: "摸底", summary: "核心主题", progress: "调研" }, env, bridge });
    snap = { ...snap, title: "摸底｜锁定主题｜调研" };
    const locked = await stateMod.updateThreadTitle({ args: { status: "开发中", progress: "编码" }, env, bridge });
    assert.deepEqual(locked.locked, ["summary"]);

    // 模拟读取瞬时失败（snapshot === null）
    const savedSnap = snap;
    snap = null;
    const failed = await stateMod.updateThreadTitle({ args: { status: "测试", progress: "回归" }, env, bridge });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "snapshot_unavailable");

    // 恢复读取后，先前锁定的 summary 必须完整保留，不得进入整名保护也不得清锁
    snap = savedSnap;
    const after = await stateMod.updateThreadTitle({
      args: { status: "测试", summary: "试图覆盖", progress: "回归" },
      env,
      bridge,
    });
    assert.equal(after.ok, true);
    assert.equal(after.title, "测试｜锁定主题｜回归");
    assert.deepEqual(after.locked, ["summary"]);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("跨语言手改包含自定义状态词时锁定 status 段", async () => {
  const { stateMod } = await loadModules();
  const next = stateMod.reconcileState(
    {
      ...stateMod.createEmptyState("cccc-1111"),
      last_applied_title: "开发中｜主题｜实现",
    },
    { currentTitle: "Reviewing | Topic | Check PR", titleRenamed: true },
    "zh",
  );
  assert.equal(next.language, "en");
  assert.deepEqual(next.locked_segments, ["status"]);
});

test("已有手动改名的历史旧线程（titleRenamed=true）保守整名保护，子代理自动跳过", async () => {
  const { stateMod } = await loadModules();
  const dataDir = makeTempDir();

  try {
    // 1. 历史旧线程（titleRenamed: true 且非三段式）→ 保守保护
    const oldRes = await stateMod.updateThreadTitle({
      args: { status: "开发中", summary: "新标题", progress: "尝试覆盖" },
      env: { T3CODE_THREAD_ID: "33333333-4444-5555-6666-777777777777", T3_TITLE_DATA_DIR: dataDir },
      bridge: {
        readThreadSnapshot: () => ({
          threadId: "33333333-4444-5555-6666-777777777777",
          title: "用户以前手起的名字",
          titleRenamed: true,
          isSubagent: false,
          runCount: 5,
          source: "sqlite",
        }),
        canDirectWrite: () => false,
        renameThreadDirect: () => ({ ok: false }),
      },
    });
    assert.equal(oldRes.ok, true);
    assert.equal(oldRes.changed, false);
    assert.equal(oldRes.protected, true);
    assert.equal(oldRes.reason, "existing_title_without_baseline");

    // 2. 子代理线程（带冒号与百分号的真实委托线程 ID）→ 自动跳过
    const subRes = await stateMod.updateThreadTitle({
      args: { status: "摸底", summary: "子代理", progress: "调研" },
      env: {
        T3CODE_THREAD_ID: "thread:delegated-task:command%3Amcp%3Aabc",
        T3_TITLE_DATA_DIR: dataDir,
      },
      bridge: {
        readThreadSnapshot: () => ({
          threadId: "thread:delegated-task:command%3Amcp%3Aabc",
          title: "子代理任务",
          titleRenamed: false,
          isSubagent: true,
          source: "sqlite",
        }),
        canDirectWrite: () => true,
        renameThreadDirect: () => {
          throw new Error("subagent must not rename");
        },
      },
    });
    assert.equal(subRes.ok, true);
    assert.equal(subRes.changed, false);
    assert.equal(subRes.skipped, "subagent");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("单步直写报错时脱敏令牌并优雅降级为双步官方桥接", async () => {
  const { bridgeMod, stateMod } = await loadModules();
  const dataDir = makeTempDir();
  const secret = "Bearer VERY_SENSITIVE_TOKEN_12345";
  const env = {
    T3CODE_THREAD_ID: "44444444-5555-6666-7777-888888888888",
    T3_TITLE_DATA_DIR: dataDir,
    T3_ACP_MCP_NODE: "/fake/node",
    T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1234/mcp",
    T3_ACP_MCP_AUTHORIZATION: secret,
  };

  // 先测 bridge 脱敏（含完整 Bearer、小写 bearer 与裸 token）
  const directFail = bridgeMod.renameThreadDirect({
    threadId: env.T3CODE_THREAD_ID,
    title: "测试｜脱敏｜验证",
    env: { ...env, T3_ACP_MCP_AUTHORIZATION: `  ${secret}  ` },
    execFileSyncImpl: () => {
      throw new Error(
        `request failed with header ${secret}, lower bearer VERY_SENSITIVE_TOKEN_12345, bare VERY_SENSITIVE_TOKEN_12345`,
      );
    },
  });
  assert.equal(directFail.ok, false);
  assert.equal(directFail.error.includes("VERY_SENSITIVE_TOKEN_12345"), false);
  assert.match(directFail.error, /\[REDACTED\]/);

  // 再测 state 优雅降级为 pending_agent_call
  try {
    const res = await stateMod.updateThreadTitle({
      args: { status: "测试", summary: "脱敏降级", progress: "验证兜底" },
      env,
      bridge: {
        readThreadSnapshot: () => ({
          threadId: env.T3CODE_THREAD_ID,
          title: "自动标题",
          titleRenamed: false,
          isSubagent: false,
          source: "sqlite",
        }),
        canDirectWrite: () => true,
        renameThreadDirect: () => directFail,
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.applied, "pending_agent_call");
    assert.equal(res.title, "测试｜脱敏降级｜验证兜底");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Stdio MCP JSON-RPC 2.0 协议完整交互（initialize / tools/list / tools/call / 英文切换）", async () => {
  const { mcpMod } = await loadModules();
  const dataDir = makeTempDir();
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ language: "en" }));

  const env = {
    T3CODE_THREAD_ID: "55555555-6666-7777-8888-999999999999",
    T3_TITLE_DATA_DIR: dataDir,
  };
  const bridge = {
    readThreadSnapshot: () => ({
      threadId: env.T3CODE_THREAD_ID,
      title: "Auto title",
      titleRenamed: false,
      isSubagent: false,
      source: "cli",
    }),
    canDirectWrite: () => false,
    renameThreadDirect: () => ({ ok: false }),
  };

  try {
    const init = await mcpMod.handleJsonRpcRequest(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { env, bridge },
    );
    assert.equal(init.result.serverInfo.name, "t3-session-titles");

    const list = await mcpMod.handleJsonRpcRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { env, bridge },
    );
    assert.equal(list.result.tools.length, 1);
    assert.equal(list.result.tools[0].name, "set_session_title");
    assert.match(list.result.tools[0].description, /Status \| Core change \| Current progress/);

    const call = await mcpMod.handleJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "set_session_title",
          arguments: { status: "Building", summary: "T3 integration", progress: "Implement MCP" },
        },
      },
      { env, bridge },
    );
    assert.equal(call.result.isError, false);
    assert.match(call.result.content[0].text, /Building \| T3 integration \| Implement MCP/);
    assert.match(call.result.content[0].text, /t3_thread_update/);

    // JSON-RPC 2.0 缺少 method 必须返回 -32600，通知返回 null
    const badReq = await mcpMod.handleJsonRpcRequest({ jsonrpc: "2.0", id: 4 }, { env, bridge });
    assert.equal(badReq.error.code, -32600);
    const notif = await mcpMod.handleJsonRpcRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, { env, bridge });
    assert.equal(notif, null);

    // 真实子进程 Stdio 冒烟测试（含通过符号链接路径启动 + 空行跳过）
    const linkDir = makeTempDir("t3-symlink-");
    const symlinkEntry = path.join(linkDir, "mcp-link.mjs");
    fs.symlinkSync(path.join(PLUGIN_ROOT, "scripts", "mcp-server.mjs"), symlinkEntry);
    try {
      const proc = spawnSync(process.execPath, [symlinkEntry], {
        input: `\n${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" })}\n`,
        encoding: "utf8",
        env: { ...process.env, T3_TITLE_DATA_DIR: dataDir },
      });
      assert.equal(proc.status, 0, proc.stderr);
      assert.deepEqual(JSON.parse(proc.stdout.trim()), { jsonrpc: "2.0", id: 10, result: {} });
    } finally {
      fs.rmSync(linkDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("跨端契约：T3 / Antigravity / Gemini / DSH 四端标题核心规则与锁定函数保持完全一致", async () => {
  const { titleMod: t3Title } = await loadModules();
  const agyTitle = await import(
    pathToFileURL(path.join(REPO_ROOT, "plugins", "antigravity-session-titles", "scripts", "title.mjs")).href
  );
  const geminiTitle = await import(
    pathToFileURL(path.join(REPO_ROOT, "plugins", "gemini-session-titles", "scripts", "title.mjs")).href
  );
  const dshTitle = await import(
    pathToFileURL(path.join(REPO_ROOT, "plugins", "dsh-session-titles", "lib", "title.js")).href
  );

  for (const mod of [agyTitle, geminiTitle, dshTitle]) {
    assert.deepEqual(t3Title.STATUSES, mod.STATUSES);
    assert.deepEqual(t3Title.STATUS_ALIASES, mod.STATUS_ALIASES);
    assert.deepEqual(t3Title.IMPLEMENTATION_STATUSES, mod.IMPLEMENTATION_STATUSES);
    assert.deepEqual(t3Title.PRE_IMPLEMENTATION_STATUSES, mod.PRE_IMPLEMENTATION_STATUSES);
    assert.equal(t3Title.SUMMARY_LOCK_MAX_TURNS, mod.SUMMARY_LOCK_MAX_TURNS);

    const flexSamples = [
      ["生产发布中", "zh", true],
      ["审查中", "zh", true],
      ["生产验收中", "zh", true],
      ["K3s发布中", "zh", true],
      ["生产发布中！", "zh", false],
      ["Building", "zh", false],
      ["Prod deploy", "en", true],
      ["Failed to deploy", "en", false],
      ["测试", "en", false],
    ];
    for (const [val, lang, expected] of flexSamples) {
      assert.equal(t3Title.isValidFlexibleStatus(val, lang), expected, `t3 flex: ${val}`);
      assert.equal(mod.isValidFlexibleStatus(val, lang), expected, `mod flex: ${val}`);
    }

    const preSamples = [
      ["线上排查", "zh", true],
      ["待审批", "zh", true],
      ["排查修复中", "zh", false],
      ["方案开发中", "zh", false],
      ["生产发布中", "zh", false],
      ["Bug investigation", "en", true],
      ["Pending confirmation", "en", true],
      ["Quick chatting", "en", true],
      ["Prod confirm", "en", false],
      ["Confirm deploy", "en", false],
      ["Prod QA", "en", false],
    ];
    for (const [val, lang, expected] of preSamples) {
      assert.equal(t3Title.isPreImplementationStatus(val, lang), expected, `t3 pre: ${val}`);
      assert.equal(mod.isPreImplementationStatus(val, lang), expected, `mod pre: ${val}`);
    }

    const cases = [
      { status: "摸底", summary: "项目接入调研", turnCount: 2, language: "zh" },
      { status: "线上排查", summary: "排查日志根因", turnCount: 2, language: "zh" },
      { status: "开发中", summary: "接入 T3 标题插件", turnCount: 2, language: "zh" },
      { status: "生产发布中", summary: "成本票二期上线", turnCount: 2, language: "zh" },
      { status: "开发中", summary: "当前任务", turnCount: 2, language: "zh" },
      { status: "方案", summary: "架构评审", turnCount: 5, language: "zh" },
      { status: "Building", summary: "Add T3 title plugin", turnCount: 2, language: "en" },
      { status: "Bug investigation", summary: "Trace auth timeout", turnCount: 2, language: "en" },
      { status: "Prod deploy", summary: "Roll out billing v2", turnCount: 2, language: "en" },
      { status: "Planning", summary: "Current task", turnCount: 5, language: "en" },
    ];
    for (const sample of cases) {
      assert.equal(
        t3Title.shouldAutoLockSummary(sample),
        mod.shouldAutoLockSummary(sample),
      );
    }

    const beforeCases = [
      { currentTitle: "方案｜主题｜推进", summaryAutoLocked: false, turnCount: 5 },
      { currentTitle: "方案｜主题｜推进", summaryAutoLocked: false, turnCount: 6 },
      { currentTitle: "自由格式", summaryAutoLocked: false, turnCount: 6 },
      { currentTitle: "方案｜主题｜推进", summaryAutoLocked: true, turnCount: 2 },
    ];
    for (const sample of beforeCases) {
      assert.equal(
        t3Title.shouldLockSummaryBeforeMerge(sample),
        mod.shouldLockSummaryBeforeMerge(sample),
      );
    }
  }
});

test("中间段核心改动定型策略：实施阶段提前定型锁定 + 讨论阶段满 5 轮硬锁定 + SQLite 读取 runCount", async () => {
  const { stateMod, bridgeMod } = await loadModules();
  const dataDir = makeTempDir();

  try {
    // 场景 A：第 1～2 轮摸底/方案允许收窄核心改动，第 3 轮进入「开发中」立即提前定型，第 4 轮尝试改写中间段被忽略
    const tidImpl = "dddd1111-2222-3333-4444-555566667777";
    let remoteA = { threadId: tidImpl, title: "自动起名", titleRenamed: false, isSubagent: false, runCount: 1 };
    const bridgeA = {
      readThreadSnapshot: () => ({ ...remoteA }),
      canDirectWrite: () => true,
      renameThreadDirect: ({ title }) => {
        remoteA = { ...remoteA, title, titleRenamed: true };
        return { ok: true, title };
      },
    };
    const envA = { T3CODE_THREAD_ID: tidImpl, T3_TITLE_DATA_DIR: dataDir };

    const t1 = await stateMod.updateThreadTitle({
      args: { status: "摸底", summary: "项目接入调研", progress: "盘点现状" },
      env: envA,
      bridge: bridgeA,
    });
    assert.equal(t1.title, "摸底｜项目接入调研｜盘点现状");
    assert.equal(t1.summaryAutoLocked, false);

    remoteA.runCount = 2;
    const t2 = await stateMod.updateThreadTitle({
      args: { status: "方案", summary: "接入 T3 标题插件", progress: "对比三种方案" },
      env: envA,
      bridge: bridgeA,
    });
    assert.equal(t2.title, "方案｜接入 T3 标题插件｜对比三种方案");
    assert.equal(t2.summaryAutoLocked, false);

    remoteA.runCount = 3;
    const t3 = await stateMod.updateThreadTitle({
      args: { status: "开发中", summary: "实现 T3 标题 MCP 插件", progress: "编写核心状态机" },
      env: envA,
      bridge: bridgeA,
    });
    assert.equal(t3.title, "开发中｜实现 T3 标题 MCP 插件｜编写核心状态机");
    assert.equal(t3.summaryAutoLocked, true);

    remoteA.runCount = 4;
    const t4 = await stateMod.updateThreadTitle({
      args: { status: "测试", summary: "试图漂移成单步测试描述", progress: "跑回归测试" },
      env: envA,
      bridge: bridgeA,
    });
    assert.equal(t4.title, "测试｜实现 T3 标题 MCP 插件｜跑回归测试");
    assert.equal(t4.summaryAutoLocked, true);

    // 场景 B：一直停在摸底/方案讨论阶段，第 5 轮落盘后硬锁定，第 6 轮再改 summary 一律忽略
    const tidTurns = "eeee1111-2222-3333-4444-555566667777";
    let remoteB = { threadId: tidTurns, title: "自动起名", titleRenamed: false, isSubagent: false, runCount: 1 };
    const bridgeB = {
      readThreadSnapshot: () => ({ ...remoteB }),
      canDirectWrite: () => true,
      renameThreadDirect: ({ title }) => {
        remoteB = { ...remoteB, title, titleRenamed: true };
        return { ok: true, title };
      },
    };
    const envB = { T3CODE_THREAD_ID: tidTurns, T3_TITLE_DATA_DIR: dataDir };

    await stateMod.updateThreadTitle({
      args: { status: "摸底", summary: "初版调研主题", progress: "收集信息" },
      env: envB,
      bridge: bridgeB,
    });
    remoteB.runCount = 5;
    const turn5 = await stateMod.updateThreadTitle({
      args: { status: "方案", summary: "最终定型方案主题", progress: "敲定架构" },
      env: envB,
      bridge: bridgeB,
    });
    assert.equal(turn5.title, "方案｜最终定型方案主题｜敲定架构");
    assert.equal(turn5.summaryAutoLocked, true);

    remoteB.runCount = 6;
    const turn6 = await stateMod.updateThreadTitle({
      args: { status: "待确认", summary: "第 6 轮试图改写", progress: "等待拍板" },
      env: envB,
      bridge: bridgeB,
    });
    assert.equal(turn6.title, "待确认｜最终定型方案主题｜等待拍板");
    assert.equal(turn6.summaryAutoLocked, true);

    // 场景 C：真实只读 SQLite 含 runs 表时一次查出精确 runCount
    if (hasSqlite3()) {
      const dbHome = makeTempDir("t3-runs-db-");
      fs.mkdirSync(path.join(dbHome, "userdata"), { recursive: true });
      const dbPath = path.join(dbHome, "userdata", "statev2.sqlite");
      const sampleTid = "ffff1111-2222-3333-4444-555566667777";
      const payload = JSON.stringify({ id: sampleTid, title: "自动标题", titleRenamed: false, lineage: {} });
      execFileSync(
        "sqlite3",
        [
          dbPath,
          [
            "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, payload_json TEXT NOT NULL);",
            "CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL);",
            `INSERT INTO orchestration_v2_projection_threads VALUES ('${sampleTid}', '自动标题', '${payload.replaceAll("'", "''")}');`,
            `INSERT INTO orchestration_v2_projection_runs VALUES ('r1', '${sampleTid}'), ('r2', '${sampleTid}'), ('r3', '${sampleTid}');`,
          ].join("\n"),
        ],
        { encoding: "utf8" },
      );
      try {
        const snap = bridgeMod.readThreadFromSqlite({ threadId: sampleTid, env: { T3CODE_HOME: dbHome } });
        assert.equal(snap.runCount, 3);
        assert.equal(snap.titleRenamed, false);
      } finally {
        fs.rmSync(dbHome, { recursive: true, force: true });
      }
    }

    // 场景 D：英文动宾核心改动短语进入 Building 立即提前定型；泛泛占位词不提前锁；参数校验失败不消耗轮次
    const tidEn = "99991111-2222-3333-4444-555566667777";
    let remoteEn = { threadId: tidEn, title: "Auto", titleRenamed: false, isSubagent: false, runCount: null };
    const bridgeEn = {
      readThreadSnapshot: () => ({ ...remoteEn }),
      canDirectWrite: () => true,
      renameThreadDirect: ({ title }) => {
        remoteEn = { ...remoteEn, title, titleRenamed: true };
        return { ok: true, title };
      },
    };
    const envEn = { T3CODE_THREAD_ID: tidEn, T3_TITLE_DATA_DIR: dataDir };
    // 先传非法状态词，绝不能递增 observed_turn_count
    const bad = await stateMod.updateThreadTitle({
      args: { status: "InvalidStatus", summary: "Add T3 plugin", progress: "Init" },
      env: envEn,
      bridge: bridgeEn,
    });
    assert.equal(bad.ok, false);
    const stAfterBad = stateMod.loadState(stateMod.stateFilePath(dataDir, tidEn), tidEn);
    assert.equal(stAfterBad.observed_turn_count, 0);

    // 泛泛占位词「当前任务」进入开发中不提前锁
    const genericRes = await stateMod.updateThreadTitle({
      args: { status: "开发中", summary: "当前任务", progress: "摸索中" },
      env: envEn,
      bridge: bridgeEn,
    });
    assert.equal(genericRes.summaryAutoLocked, false);

    // 英文动宾短语「Add DSH title plugin」进入 Building 立即提前定型锁定（独立英文会话）
    const tidEnOnly = "99992222-2222-3333-4444-555566667777";
    let remoteEnOnly = { threadId: tidEnOnly, title: "Scoping | Draft | Read code", titleRenamed: false, isSubagent: false, runCount: 2 };
    const bridgeEnOnly = {
      readThreadSnapshot: () => ({ ...remoteEnOnly }),
      canDirectWrite: () => true,
      renameThreadDirect: ({ title }) => {
        remoteEnOnly = { ...remoteEnOnly, title, titleRenamed: true };
        return { ok: true, title };
      },
    };
    const envEnOnly = { T3CODE_THREAD_ID: tidEnOnly, T3_TITLE_DATA_DIR: dataDir };
    const enImpl = await stateMod.updateThreadTitle({
      args: { status: "Building", summary: "Add DSH title plugin", progress: "Implement MCP" },
      env: envEnOnly,
      bridge: bridgeEnOnly,
    });
    assert.equal(enImpl.title, "Building | Add DSH title plugin | Implement MCP");
    assert.equal(enImpl.summaryAutoLocked, true);

    const enNext = await stateMod.updateThreadTitle({
      args: { status: "Testing", summary: "Fix minor typo", progress: "Run tests" },
      env: envEnOnly,
      bridge: bridgeEnOnly,
    });
    assert.equal(enNext.title, "Testing | Add DSH title plugin | Run tests");

    // 场景 E：双步模式下 pending_summary_auto_lock 漏调不误锁，落盘确认后才转正锁定
    const tidTwo = "88881111-2222-3333-4444-555566667777";
    let remoteTwo = { threadId: tidTwo, title: "Auto", titleRenamed: false, isSubagent: false, runCount: 2 };
    const bridgeTwo = {
      readThreadSnapshot: () => ({ ...remoteTwo }),
      canDirectWrite: () => false,
      renameThreadDirect: () => ({ ok: false }),
    };
    const envTwo = { T3CODE_THREAD_ID: tidTwo, T3_TITLE_DATA_DIR: dataDir };
    const p1 = await stateMod.updateThreadTitle({
      args: { status: "开发中", summary: "初版实施改动", progress: "写代码" },
      env: envTwo,
      bridge: bridgeTwo,
    });
    assert.equal(p1.applied, "pending_agent_call");
    assert.equal(p1.summaryAutoLocked, true);
    // 模拟漏调（remoteTwo 仍是 Auto），下次调用允许修正中间段，不被误锁
    const p2 = await stateMod.updateThreadTitle({
      args: { status: "开发中", summary: "修正后的核心改动", progress: "继续写代码" },
      env: envTwo,
      bridge: bridgeTwo,
    });
    assert.equal(p2.title, "开发中｜修正后的核心改动｜继续写代码");
    // 模拟落盘成功后，下轮再尝试改 summary 被锁定
    remoteTwo = { ...remoteTwo, title: p2.title, titleRenamed: true, runCount: 3 };
    const p3 = await stateMod.updateThreadTitle({
      args: { status: "测试", summary: "试图覆盖", progress: "跑回归" },
      env: envTwo,
      bridge: bridgeTwo,
    });
    assert.equal(p3.title, "测试｜修正后的核心改动｜跑回归");
    assert.equal(p3.summaryAutoLocked, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T3 灵活状态支持（生产发布中/审查中/生产验收中）、格式护栏、strict 模式与 customStatuses", async () => {
  const { stateMod } = await loadModules();
  const dataDir = makeTempDir();
  const tid = "99990000-1111-2222-3333-444455556666";
  let remote = { threadId: tid, title: "Auto", titleRenamed: false, isSubagent: false, runCount: 1 };
  const bridge = {
    readThreadSnapshot: () => ({ ...remote }),
    canDirectWrite: () => true,
    renameThreadDirect: ({ title }) => {
      remote = { ...remote, title, titleRenamed: true };
      return { ok: true, title };
    },
  };
  const env = { T3CODE_THREAD_ID: tid, T3_TITLE_DATA_DIR: dataDir };

  try {
    // 1. 前期排查态不提前锁定中间段
    const r1 = await stateMod.updateThreadTitle({
      args: { status: "线上排查", summary: "初版排查目标", progress: "查日志" },
      env,
      bridge,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.title, "线上排查｜初版排查目标｜查日志");
    assert.equal(r1.summaryAutoLocked, false);

    // 2. 进入灵活交付态「生产发布中」放行且自动定型中间段
    remote.runCount = 2;
    const r2 = await stateMod.updateThreadTitle({
      args: { status: "生产发布中", summary: "成本票二期上线", progress: "滚动发布 K3s" },
      env,
      bridge,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.title, "生产发布中｜成本票二期上线｜滚动发布 K3s");
    assert.equal(r2.summaryAutoLocked, true);

    // 3. 切到「生产验收中」继续流转，且已定型的中间段不再被改写
    remote.runCount = 3;
    const r3 = await stateMod.updateThreadTitle({
      args: { status: "生产验收中", summary: "试图漂移", progress: "核验接口与页面" },
      env,
      bridge,
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.title, "生产验收中｜成本票二期上线｜核验接口与页面");

    // 4. 非法格式（含标点/超长句/跨语言）在灵活模式下依然被拒
    const badPunct = await stateMod.updateThreadTitle({
      args: { status: "生产验收中！", progress: "核验" },
      env,
      bridge,
    });
    assert.equal(badPunct.ok, false);
    assert.equal(badPunct.code, "invalid_status");

    const badLong = await stateMod.updateThreadTitle({
      args: { status: "正在进行非常漫长的生产验证", progress: "核验" },
      env,
      bridge,
    });
    assert.equal(badLong.ok, false);

    const badCrossLang = await stateMod.updateThreadTitle({
      args: { status: "Reviewing", progress: "核验" },
      env,
      bridge,
    });
    assert.equal(badCrossLang.ok, false);

    // 5. config.json 切换为 strict 模式 + customStatuses
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ language: "zh", statusMode: "strict", customStatuses: ["审查中"] }),
    );
    const strictBlocked = await stateMod.updateThreadTitle({
      args: { status: "生产验收中", progress: "严格模式拒绝" },
      env,
      bridge,
    });
    assert.equal(strictBlocked.ok, false);
    assert.equal(strictBlocked.code, "invalid_status");

    const strictCustom = await stateMod.updateThreadTitle({
      args: { status: "审查中", progress: "复核提交" },
      env,
      bridge,
    });
    assert.equal(strictCustom.ok, true);
    assert.equal(strictCustom.title, "审查中｜成本票二期上线｜复核提交");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
