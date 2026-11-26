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
