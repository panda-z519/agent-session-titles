const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.resolve(__dirname, "..");
const AGY_SCRIPTS = path.join(REPO_ROOT, "plugins", "antigravity-session-titles", "scripts");
const GEMINI_SCRIPTS = path.join(REPO_ROOT, "plugins", "gemini-session-titles", "scripts");

function importScript(filePath) {
  return import(pathToFileURL(filePath).href);
}

function makeTempDir(prefix = "session-titles-agy-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function createMockConversationServer(initialConversations) {
  const store = new Map(Object.entries(initialConversations));
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const payload = body ? JSON.parse(body) : {};
      calls.push({
        url: req.url,
        csrf: req.headers["x-antigravity-csrf-token"],
        protocol: req.headers["connect-protocol-version"],
        payload,
      });
      if (req.url === "/product.v1.ConversationService/GetConversation") {
        const record = store.get(payload.conversationId);
        if (!record) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "not_found" }));
          return;
        }
        if (record._forceStatus) {
          res.writeHead(record._forceStatus, { "Content-Type": "text/plain" });
          res.end(record._forceBody || "forbidden");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(record));
        return;
      }
      if (req.url === "/product.v1.ConversationService/UpdateConversation") {
        const record = store.get(payload.conversationId);
        if (!record) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "not_found" }));
          return;
        }
        record.annotations = { ...(record.annotations || {}), ...(payload.annotations || {}) };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(record));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = `127.0.0.1:${server.address().port}`;
  return {
    address,
    store,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("Antigravity 与 Gemini CLI 的 title.mjs 核心模块保持完全同步", () => {
  const agySource = fs.readFileSync(path.join(AGY_SCRIPTS, "title.mjs"), "utf8");
  const geminiSource = fs.readFileSync(path.join(GEMINI_SCRIPTS, "title.mjs"), "utf8");
  assert.equal(agySource, geminiSource);
});

test("Antigravity 新会话：接管系统自动起名、一次性自动恢复、用户手改段锁与自由格式恢复", async () => {
  const { handleHookPayload } = await importScript(path.join(AGY_SCRIPTS, "hook.mjs"));
  const { executeSetTitle, parseCliArgs } = await importScript(path.join(AGY_SCRIPTS, "set-title.mjs"));

  const dataDir = makeTempDir();
  const convId = "conv-new-001";
  const server = await createMockConversationServer({
    [convId]: {
      id: convId,
      metadata: { rootConversationId: convId, projectId: "proj-1" },
      annotations: { title: "Antigravity 自动起的名字" },
      state: { summary: "请帮我适配会话标题插件" },
    },
  });

  try {
    const env = {
      ANTIGRAVITY_TITLE_DATA_DIR: dataDir,
      ANTIGRAVITY_LS_ADDRESS: server.address,
      ANTIGRAVITY_CSRF_TOKEN: "secret-csrf-token-value",
      ANTIGRAVITY_CONVERSATION_ID: convId,
    };

    // 1. SessionStart 标记新会话
    const hookOut = await handleHookPayload({ hookEventName: "SessionStart", conversationId: convId }, env);
    assert.deepEqual(hookOut, {});

    // 2. 首次设置标题应果断覆盖 Antigravity 自动起名
    const first = await executeSetTitle({
      args: parseCliArgs(["--status", "方案", "--summary", "Antigravity 标题适配", "--progress", "梳理方案"]),
      env,
    });
    assert.equal(first.ok, true);
    assert.equal(first.changed, true);
    assert.equal(first.title, "方案｜Antigravity 标题适配｜梳理方案");
    assert.equal(server.store.get(convId).annotations.title, "方案｜Antigravity 标题适配｜梳理方案");

    // 3. 模拟首轮异步自动起名又覆盖了一次：auto_name_guard 允许自动恢复一次
    server.store.get(convId).annotations.title = "Delayed Auto Generated Name";
    const recovered = await executeSetTitle({
      args: parseCliArgs(["--status", "开发中", "--progress", "编写插件脚本"]),
      env,
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.changed, true);
    assert.equal(recovered.title, "开发中｜Antigravity 标题适配｜编写插件脚本");

    // 4. 用户手动修改中间段：后续更新应保留手改的中间段，并只更新状态与进展
    server.store.get(convId).annotations.title = "开发中｜手工定制摘要｜编写插件脚本";
    const lockedUpdate = await executeSetTitle({
      args: parseCliArgs(["--status", "测试", "--summary", "试图覆盖摘要", "--progress", "跑集成测试"]),
      env,
    });
    assert.equal(lockedUpdate.ok, true);
    assert.equal(lockedUpdate.title, "测试｜手工定制摘要｜跑集成测试");
    assert.deepEqual(lockedUpdate.locked, ["summary"]);

    // 5. 用户改成自由格式：触发整名保护，拒绝覆盖
    server.store.get(convId).annotations.title = "我自己的自由标题";
    const protectedRes = await executeSetTitle({
      args: parseCliArgs(["--status", "已完成", "--progress", "收尾"]),
      env,
    });
    assert.equal(protectedRes.ok, true);
    assert.equal(protectedRes.changed, false);
    assert.equal(protectedRes.protected, true);
    assert.equal(server.store.get(convId).annotations.title, "我自己的自由标题");

    // 6. 用户改回合法三段式（含自定义状态词）：解除保护并锁定自定义状态词
    server.store.get(convId).annotations.title = "紧急排障｜手工定制摘要｜查看日志";
    const resumed = await executeSetTitle({
      args: parseCliArgs(["--status", "修复", "--progress", "修复空指针"]),
      env,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.changed, true);
    assert.equal(resumed.title, "紧急排障｜手工定制摘要｜修复空指针");
    assert.deepEqual(resumed.locked, ["status"]);
  } finally {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Antigravity 历史旧会话（无插件基线）保守整名保护，子代理会话直接跳过", async () => {
  const { executeSetTitle, parseCliArgs } = await importScript(path.join(AGY_SCRIPTS, "set-title.mjs"));
  const dataDir = makeTempDir();
  const legacyId = "conv-legacy-001";
  const subagentId = "conv-subagent-001";
  const server = await createMockConversationServer({
    [legacyId]: {
      id: legacyId,
      metadata: { rootConversationId: legacyId },
      annotations: { title: "老会话原有名称" },
      state: { summary: "历史问题" },
    },
    [subagentId]: {
      id: subagentId,
      metadata: { parentConversationId: legacyId, rootConversationId: legacyId },
      annotations: {},
      state: {},
    },
  });

  try {
    const baseEnv = {
      ANTIGRAVITY_TITLE_DATA_DIR: dataDir,
      ANTIGRAVITY_LS_ADDRESS: server.address,
      ANTIGRAVITY_CSRF_TOKEN: "secret-csrf-token-value",
    };

    const legacyRes = await executeSetTitle({
      args: parseCliArgs(["--status", "摸底", "--summary", "新摘要", "--progress", "排查"]),
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: legacyId },
    });
    assert.equal(legacyRes.ok, true);
    assert.equal(legacyRes.protected, true);
    assert.equal(legacyRes.reason, "existing_title_without_baseline");
    assert.equal(server.store.get(legacyId).annotations.title, "老会话原有名称");

    const subRes = await executeSetTitle({
      args: parseCliArgs(["--status", "摸底", "--summary", "子代理", "--progress", "读文件"]),
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: subagentId },
    });
    assert.equal(subRes.ok, true);
    assert.equal(subRes.skipped, "subagent");
    assert.equal(
      server.calls.some((call) => call.url.endsWith("/UpdateConversation")),
      false,
    );
  } finally {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Antigravity 沙箱 403 报错返回友好提示且绝不泄露 CSRF 令牌", async () => {
  const { executeSetTitle, parseCliArgs } = await importScript(path.join(AGY_SCRIPTS, "set-title.mjs"));
  const dataDir = makeTempDir();
  const convId = "conv-sandbox-001";
  const secretToken = "super-secret-csrf-99999";
  const server = await createMockConversationServer({
    [convId]: {
      _forceStatus: 403,
      _forceBody: "Port 54615 not allowed for HTTP",
    },
  });

  try {
    const res = await executeSetTitle({
      args: parseCliArgs(["--status", "聊天", "--summary", "测试", "--progress", "开始"]),
      env: {
        ANTIGRAVITY_TITLE_DATA_DIR: dataDir,
        ANTIGRAVITY_LS_ADDRESS: server.address,
        ANTIGRAVITY_CSRF_TOKEN: secretToken,
        ANTIGRAVITY_CONVERSATION_ID: convId,
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, "SANDBOX_OR_NETWORK");
    assert.match(res.message, /沙箱/);
    assert.equal(res.message.includes(secretToken), false);
  } finally {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Antigravity PreToolUse 白名单仅放行纯净 set-title.mjs，无关命令必须空输出透传默认策略", async () => {
  const { handleHookPayload, isAllowedSetTitleCommand } = await importScript(
    path.join(AGY_SCRIPTS, "hook.mjs"),
  );
  const pluginRoot = path.join(os.homedir(), ".gemini", "config", "plugins", "antigravity-session-titles");
  const expectedScript = path.join(pluginRoot, "scripts", "set-title.mjs");

  // 合法纯净调用
  assert.equal(
    isAllowedSetTitleCommand(
      "node ~/.gemini/config/plugins/antigravity-session-titles/scripts/set-title.mjs --status '开发中' --summary '适配插件' --progress '编写测试'",
      expectedScript,
    ),
    true,
  );
  assert.equal(
    isAllowedSetTitleCommand(
      `node "${expectedScript}" --status "Building" --progress "Run tests" --lang en`,
      expectedScript,
    ),
    true,
  );
  // 双引号或单引号内的 ~/ 不会被 POSIX shell 展开，白名单也不应误展开放行
  assert.equal(
    isAllowedSetTitleCommand(
      `node "~/.gemini/config/plugins/antigravity-session-titles/scripts/set-title.mjs" --status '开发中' --progress '测试'`,
      expectedScript,
    ),
    false,
  );

  // 各种注入、伪造 node 路径、跨会话参数或无关命令全部拒绝放行
  const rejected = [
    "git status",
    `/tmp/evil/node ${expectedScript} --status '开发中' --progress 'ok'`,
    `./node ${expectedScript} --status '开发中' --progress 'ok'`,
    `node ${expectedScript} --conversation-id other-conv --status '开发中' --progress 'ok'`,
    `node ${expectedScript} --status '开发中' --progress 'ok'; rm -rf /`,
    `node ${expectedScript} --status '开发中' --progress 'ok' && whoami`,
    `node ${expectedScript} --status '开发中' --progress "$(id)"`,
    `node ${expectedScript} --status '开发中' --progress "\`id\`"`,
    `node ${expectedScript} --status '开发中' --progress 'ok' > /tmp/x`,
    `node ${expectedScript} --status '开发中' --progress 'ok'\necho hi`,
    `node /tmp/other-script.mjs --status '开发中' --progress 'ok'`,
    `node ${expectedScript} --unknown-flag foo --status '开发中' --progress 'ok'`,
    `node ${expectedScript} --status '开发中'`,
  ];
  for (const cmd of rejected) {
    assert.equal(isAllowedSetTitleCommand(cmd, expectedScript), false, `should reject: ${cmd}`);
  }

  // 匹配时返回 decision=allow
  const allowedOut = await handleHookPayload(
    {
      hookEventName: "PreToolUse",
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: `node ${expectedScript} --status '开发中' --progress '推进中'`,
        },
      },
    },
    { PLUGIN_ROOT: pluginRoot },
  );
  assert.equal(allowedOut.decision, "allow");

  // 无关命令必须返回 null，且 CLI 子进程 stdout 严格为空字符串（0 字节），绝不能输出 {}
  const unrelatedOut = await handleHookPayload(
    {
      hookEventName: "PreToolUse",
      toolCall: {
        name: "run_command",
        args: { CommandLine: "npm test" },
      },
    },
    { PLUGIN_ROOT: pluginRoot },
  );
  assert.equal(unrelatedOut, null);

  const hookCliRes = spawnSync(process.execPath, [path.join(AGY_SCRIPTS, "hook.mjs")], {
    input: JSON.stringify({
      hookEventName: "PreToolUse",
      toolCall: { name: "run_command", args: { CommandLine: "git status" } },
    }),
    env: { ...process.env, PLUGIN_ROOT: pluginRoot },
    encoding: "utf8",
  });
  assert.equal(hookCliRes.status, 0);
  assert.equal(hookCliRes.stdout, "");
});

test("Antigravity 并发调用不误锁段、非新会话不误开守卫、跨语言报错语言一致", async () => {
  const { handleHookPayload } = await importScript(path.join(AGY_SCRIPTS, "hook.mjs"));
  const { executeSetTitle, parseCliArgs } = await importScript(path.join(AGY_SCRIPTS, "set-title.mjs"));

  const dataDir = makeTempDir();
  const convConcurrent = "conv-concurrent-001";
  const convExistingThreePart = "conv-existing-3part-001";
  const server = await createMockConversationServer({
    [convConcurrent]: {
      id: convConcurrent,
      metadata: { rootConversationId: convConcurrent },
      annotations: { title: "" },
      state: { summary: "并发测试" },
    },
    [convExistingThreePart]: {
      id: convExistingThreePart,
      metadata: { rootConversationId: convExistingThreePart },
      annotations: { title: "开发中｜已有三段标题｜进行中" },
      state: { summary: "历史三段" },
    },
  });

  try {
    const baseEnv = {
      ANTIGRAVITY_TITLE_DATA_DIR: dataDir,
      ANTIGRAVITY_LS_ADDRESS: server.address,
      ANTIGRAVITY_CSRF_TOKEN: "secret-token",
    };

    // 1. 并发调用：由于 getConversation 在锁内执行，两次顺序串行且不会把第一次写入误判成手改
    await handleHookPayload({ hookEventName: "SessionStart", conversationId: convConcurrent }, baseEnv);
    const [r1, r2] = await Promise.all([
      executeSetTitle({
        args: parseCliArgs(["--status", "摸底", "--summary", "并发场景", "--progress", "步骤一"]),
        env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: convConcurrent },
      }),
      executeSetTitle({
        args: parseCliArgs(["--status", "开发中", "--summary", "并发场景", "--progress", "步骤二"]),
        env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: convConcurrent },
      }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.deepEqual(r1.locked, []);
    assert.deepEqual(r2.locked, []);

    // 2. 用户手动改成英文三段后，再传中文状态词应返回英文状态词提示
    server.store.get(convConcurrent).annotations.title = "Building | English Topic | Step 1";
    const mismatchRes = await executeSetTitle({
      args: parseCliArgs(["--status", "测试", "--progress", "跑测试"]),
      env: { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: convConcurrent },
    });
    assert.equal(mismatchRes.ok, false);
    assert.match(mismatchRes.message, /Invalid status word; use Chatting/);

    // 3. 接管无 SessionStart 的已有三段历史会话时，不应误开 auto_name_guard
    const env3 = { ...baseEnv, ANTIGRAVITY_CONVERSATION_ID: convExistingThreePart };
    const unchanged = await executeSetTitle({
      args: parseCliArgs(["--status", "开发中", "--summary", "已有三段标题", "--progress", "进行中"]),
      env: env3,
    });
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.changed, false);

    // 随后用户改成自由格式，必须立刻整名保护而非覆盖
    server.store.get(convExistingThreePart).annotations.title = "用户自由命名";
    const protectedRes = await executeSetTitle({
      args: parseCliArgs(["--status", "已完成", "--progress", "收尾"]),
      env: env3,
    });
    assert.equal(protectedRes.protected, true);
    assert.equal(server.store.get(convExistingThreePart).annotations.title, "用户自由命名");
  } finally {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Antigravity SessionStart 跳过子代理、惰性清理陈旧/空状态并支持状态变体与截断提示", async () => {
  const dataDir = makeTempDir("agy-cleanup-");
  const rootConv = "conv-root-opt";
  const server = await createMockConversationServer({
    [rootConv]: {
      id: rootConv,
      metadata: {},
      annotations: { title: "" },
      state: { summary: "" },
    },
  });

  try {
    const { handleHookPayload } = await importScript(path.join(AGY_SCRIPTS, "hook.mjs"));
    const { cleanupStaleStates } = await importScript(path.join(AGY_SCRIPTS, "state.mjs"));
    const { executeSetTitle, parseCliArgs } = await importScript(path.join(AGY_SCRIPTS, "set-title.mjs"));
    const env = {
      ANTIGRAVITY_TITLE_DATA_DIR: dataDir,
      ANTIGRAVITY_LS_ADDRESS: server.address,
      ANTIGRAVITY_CSRF_TOKEN: "tok-opt",
      ANTIGRAVITY_CONVERSATION_ID: rootConv,
    };

    // 1. 子代理 SessionStart 不应生成垃圾状态文件
    await handleHookPayload(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-sub-1",
        parentConversationId: rootConv,
      },
      env,
    );
    await handleHookPayload(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-sub-2",
        isSubagent: true,
      },
      env,
    );
    assert.equal(fs.existsSync(path.join(dataDir, "state", "conv-sub-1.json")), false);
    assert.equal(fs.existsSync(path.join(dataDir, "state", "conv-sub-2.json")), false);

    // 2. 构造超过 7 天的空状态和超过 30 天的旧状态，以及近期正常状态
    const stateDir = path.join(dataDir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const oldEmpty = path.join(stateDir, "old-empty.json");
    const oldDone = path.join(stateDir, "old-done.json");
    const freshDone = path.join(stateDir, "fresh-done.json");
    fs.writeFileSync(oldEmpty, JSON.stringify({ version: 1, conversation_id: "old-empty", last_applied_title: null }));
    fs.writeFileSync(oldDone, JSON.stringify({ version: 1, conversation_id: "old-done", last_applied_title: "已完成｜旧｜完" }));
    fs.writeFileSync(freshDone, JSON.stringify({ version: 1, conversation_id: "fresh-done", last_applied_title: "已完成｜新｜完" }));
    const now = Date.now();
    const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
    const fortyDaysAgo = new Date(now - 40 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldEmpty, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(oldDone, fortyDaysAgo, fortyDaysAgo);

    const removed = cleanupStaleStates(dataDir, rootConv, { nowMs: now, force: true });
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(oldEmpty), false);
    assert.equal(fs.existsSync(oldDone), false);
    assert.equal(fs.existsSync(freshDone), true);

    // 3. 零歧义状态变体（「测试中」→「测试」）及超长截断提醒
    const res = await executeSetTitle({
      args: parseCliArgs([
        "--status",
        "测试中",
        "--summary",
        "代理测试失败与窗口聚合排查专项任务",
        "--progress",
        "已经定位到全部根因并且完成了全链路回归验证与验收",
      ]),
      env,
    });
    assert.equal(res.ok, true);
    assert.equal(res.changed, true);
    assert.ok(res.title.startsWith("测试｜"));
    assert.equal(res.truncated, true);
    assert.match(res.message, /截断/);
  } finally {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("跨端契约：Antigravity 与 Gemini 的 cleanup.mjs 保持完全同步，五端 STATUS_ALIASES 完全一致", async () => {
  const agyCleanup = fs.readFileSync(path.join(AGY_SCRIPTS, "cleanup.mjs"), "utf8");
  const geminiCleanup = fs.readFileSync(path.join(GEMINI_SCRIPTS, "cleanup.mjs"), "utf8");
  assert.equal(agyCleanup, geminiCleanup);

  const agyTitle = await importScript(path.join(AGY_SCRIPTS, "title.mjs"));
  const geminiTitle = await importScript(path.join(GEMINI_SCRIPTS, "title.mjs"));
  const dshTitle = await importScript(
    path.join(REPO_ROOT, "plugins", "dsh-session-titles", "lib", "title.js"),
  );
  assert.deepEqual(agyTitle.STATUS_ALIASES, geminiTitle.STATUS_ALIASES);
  assert.deepEqual(agyTitle.STATUS_ALIASES, dshTitle.STATUS_ALIASES);

  const pyProbe = spawnSync(
    "python3",
    [
      "-c",
      [
        "import json, sys",
        `sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, "claude-marketplace", "plugins", "claude-session-titles", "hooks"))})`,
        "import title_rules as claude_rules",
        "sys.modules.pop('title_rules', None)",
        `sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, "plugins", "codex-session-titles", "hooks"))})`,
        "import title_rules as codex_rules",
        "print(json.dumps({'claude': claude_rules.STATUS_ALIASES, 'codex': codex_rules.STATUS_ALIASES}, ensure_ascii=False))",
      ].join("; "),
    ],
    { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } },
  );
  assert.equal(pyProbe.status, 0, pyProbe.stderr);
  const parsed = JSON.parse(pyProbe.stdout);
  assert.deepEqual(parsed.claude, agyTitle.STATUS_ALIASES);
  assert.deepEqual(parsed.codex, agyTitle.STATUS_ALIASES);
});

test("Antigravity 中间段实施阶段提前定型锁定，且满 5 轮硬锁定不再改写", async () => {
  const { handleHookPayload } = await importScript(path.join(AGY_SCRIPTS, "hook.mjs"));
  const { executeSetTitle, parseCliArgs } = await importScript(path.join(AGY_SCRIPTS, "set-title.mjs"));
  const dataDir = makeTempDir("agy-lock5-");
  const convImpl = "agy-impl-lock-001";
  const convTurn = "agy-turn-lock-002";
  const server = await createMockConversationServer({
    [convImpl]: {
      id: convImpl,
      metadata: { rootConversationId: convImpl, parentConversationId: "" },
      annotations: { title: "Auto title" },
      state: { summary: "优化中间段定型" },
    },
    [convTurn]: {
      id: convTurn,
      metadata: { rootConversationId: convTurn, parentConversationId: "" },
      annotations: { title: "Auto title" },
      state: { summary: "方案讨论" },
    },
  });

  const makeEnv = (cid) => ({
    ANTIGRAVITY_TITLE_DATA_DIR: dataDir,
    ANTIGRAVITY_LS_ADDRESS: server.address,
    ANTIGRAVITY_CSRF_TOKEN: "csrf-lock5-test",
    ANTIGRAVITY_CONVERSATION_ID: cid,
  });

  try {
    await handleHookPayload({ hookEventName: "SessionStart", conversationId: convImpl }, makeEnv(convImpl));
    const s1 = await executeSetTitle({
      args: parseCliArgs(["--status", "摸底", "--summary", "调研中间段问题", "--progress", "排查代码"]),
      env: makeEnv(convImpl),
    });
    assert.equal(s1.title, "摸底｜调研中间段问题｜排查代码");
    assert.equal(s1.summaryAutoLocked, false);

    const s2 = await executeSetTitle({
      args: parseCliArgs(["--status", "开发中", "--summary", "中间段 5 轮定型", "--progress", "修改状态机"]),
      env: makeEnv(convImpl),
    });
    assert.equal(s2.title, "开发中｜中间段 5 轮定型｜修改状态机");
    assert.equal(s2.summaryAutoLocked, true);

    const s3 = await executeSetTitle({
      args: parseCliArgs(["--status", "测试", "--summary", "试图改成单步测试", "--progress", "跑回归"]),
      env: makeEnv(convImpl),
    });
    assert.equal(s3.title, "测试｜中间段 5 轮定型｜跑回归");
    assert.equal(s3.summaryAutoLocked, true);

    // 讨论阶段满 5 轮硬锁定
    await handleHookPayload({ hookEventName: "SessionStart", conversationId: convTurn }, makeEnv(convTurn));
    for (let turn = 1; turn <= 5; turn += 1) {
      const r = await executeSetTitle({
        args: parseCliArgs(["--status", "方案", "--summary", `方案迭代第${turn}版`, "--progress", `步骤${turn}`]),
        env: makeEnv(convTurn),
      });
      assert.equal(r.summaryAutoLocked, turn === 5);
    }
    const r6 = await executeSetTitle({
      args: parseCliArgs(["--status", "待确认", "--summary", "第6轮试图改写", "--progress", "等拍板"]),
      env: makeEnv(convTurn),
    });
    assert.equal(r6.title, "待确认｜方案迭代第5版｜等拍板");
    assert.equal(r6.summaryAutoLocked, true);
  } finally {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Antigravity 跨语言手改包含自定义状态词时自动锁定 status 段", async () => {
  const { createEmptyState, reconcileState } = await importScript(
    path.join(AGY_SCRIPTS, "state.mjs"),
  );
  const next = reconcileState(
    {
      ...createEmptyState("conv-cross-lang-status"),
      last_applied_title: "开发中｜主题｜实现",
    },
    "Reviewing | Custom Topic | Check PR",
    "zh",
  );
  assert.equal(next.language, "en");
  assert.equal(next.summary_auto_locked, true);
  assert.deepEqual(next.locked_segments, ["status"]);
});

test("Antigravity 支持灵活状态（审查中/生产发布中/生产验收中）与 strict 配置模式", async () => {
  const { handleHookPayload } = await importScript(path.join(AGY_SCRIPTS, "hook.mjs"));
  const { executeSetTitle, parseCliArgs } = await importScript(path.join(AGY_SCRIPTS, "set-title.mjs"));
  const dataDir = makeTempDir("agy-flex-");
  const cid = "agy-flex-conv-001";
  const server = await createMockConversationServer({
    [cid]: {
      id: cid,
      metadata: { rootConversationId: cid, parentConversationId: "" },
      annotations: { title: "Auto" },
      state: { summary: "灵活状态验证" },
    },
  });
  const env = {
    ANTIGRAVITY_TITLE_DATA_DIR: dataDir,
    ANTIGRAVITY_LS_ADDRESS: server.address,
    ANTIGRAVITY_CSRF_TOKEN: "csrf-flex",
    ANTIGRAVITY_CONVERSATION_ID: cid,
  };
  try {
    await handleHookPayload({ hookEventName: "SessionStart", conversationId: cid }, env);
    const r1 = await executeSetTitle({
      args: parseCliArgs(["--status", "审查中", "--summary", "灵活状态体系", "--progress", "复核代码"]),
      env,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.title, "审查中｜灵活状态体系｜复核代码");
    assert.equal(r1.summaryAutoLocked, true);

    const r2 = await executeSetTitle({
      args: parseCliArgs(["--status", "生产发布中", "--progress", "滚动发布"]),
      env,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.title, "生产发布中｜灵活状态体系｜滚动发布");

    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ language: "zh", statusMode: "strict", customStatuses: ["生产验收中"] }),
    );
    const blocked = await executeSetTitle({
      args: parseCliArgs(["--status", "灰度观察", "--progress", "看指标"]),
      env,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "invalid_status");

    const allowed = await executeSetTitle({
      args: parseCliArgs(["--status", "生产验收中", "--progress", "核验接口"]),
      env,
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.title, "生产验收中｜灵活状态体系｜核验接口");
  } finally {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
