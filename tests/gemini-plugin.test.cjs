const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.resolve(__dirname, "..");
const GEMINI_SCRIPTS = path.join(REPO_ROOT, "plugins", "gemini-session-titles", "scripts");

function importScript(filePath) {
  return import(pathToFileURL(filePath).href);
}

function makeTempDir(prefix = "session-titles-gemini-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Gemini CLI 完整生命周期：SessionStart -> MCP set_session_title -> 终端标题 -> SessionEnd 落盘 JSON", async () => {
  const { handleGeminiHook } = await importScript(path.join(GEMINI_SCRIPTS, "hook.mjs"));
  const { handleJsonRpcRequest } = await importScript(path.join(GEMINI_SCRIPTS, "mcp-server.mjs"));

  const tempRoot = makeTempDir();
  const dataDir = path.join(tempRoot, "data");
  const ttyFile = path.join(tempRoot, "mock.tty");
  const projectDir = path.join(tempRoot, "workspace");
  fs.mkdirSync(projectDir, { recursive: true });
  const transcriptPath = path.join(tempRoot, "session-2026-11-26-abc.json");
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify(
      {
        sessionId: "gem-sess-001",
        messages: [{ type: "user", content: "帮我适配 Gemini CLI 的会话标题" }],
      },
      null,
      2,
    ),
  );

  const env = {
    GEMINI_TITLE_DATA_DIR: dataDir,
    GEMINI_TITLE_TTY: ttyFile,
  };

  try {
    // 1. SessionStart 登记活跃会话并注入上下文
    const startOut = await handleGeminiHook(
      {
        hook_event_name: "SessionStart",
        session_id: "gem-sess-001",
        cwd: projectDir,
        transcript_path: transcriptPath,
      },
      env,
    );
    assert.match(startOut.hookSpecificOutput.additionalContext, /gem-sess-001/);

    // 2. MCP initialize & tools/list
    const initRes = await handleJsonRpcRequest(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
      { env, cwd: projectDir },
    );
    assert.equal(initRes.result.serverInfo.name, "gemini-session-titles");

    const listRes = await handleJsonRpcRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { env, cwd: projectDir },
    );
    assert.equal(listRes.result.tools.length, 1);
    assert.equal(listRes.result.tools[0].name, "set_session_title");

    // 3. MCP tools/call（省略 session_id，自动按 cwd 命中活跃会话）
    const callRes = await handleJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "set_session_title",
          arguments: {
            status: "开发中",
            summary: "Gemini CLI 标题扩展",
            progress: "实现 MCP 与钩子",
          },
        },
      },
      { env, cwd: projectDir },
    );
    assert.equal(callRes.result.isError, false);
    assert.match(callRes.result.content[0].text, /开发中｜Gemini CLI 标题扩展｜实现 MCP 与钩子/);

    // 终端标题应已实时写入 OSC 0 控制序列
    const ttyOutput = fs.readFileSync(ttyFile, "utf8");
    assert.equal(ttyOutput, "\u001B]0;开发中｜Gemini CLI 标题扩展｜实现 MCP 与钩子\u0007");

    // 4. 灵活状态词（生产验收中）应正常放行，含标点或超长非法状态词应返回错误
    const flexRes = await handleJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: {
          name: "set_session_title",
          arguments: { status: "生产验收中", progress: "核验接口" },
        },
      },
      { env, cwd: projectDir },
    );
    assert.equal(flexRes.result.isError, false);
    assert.match(flexRes.result.content[0].text, /生产验收中｜Gemini CLI 标题扩展｜核验接口/);

    // 切回原状态供后续 SessionEnd 断言
    await handleJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "set_session_title",
          arguments: { status: "开发中", progress: "实现 MCP 与钩子" },
        },
      },
      { env, cwd: projectDir },
    );

    const badRes = await handleJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "set_session_title",
          arguments: { status: "未知状态！超长非法状态描述", progress: "测试" },
        },
      },
      { env, cwd: projectDir },
    );
    assert.equal(badRes.result.isError, true);

    // 5. SessionEnd 将最终三段标题原子写回 session-*.json 的 summary 字段，保留原消息
    await handleGeminiHook(
      {
        hook_event_name: "SessionEnd",
        session_id: "gem-sess-001",
        cwd: projectDir,
        transcript_path: transcriptPath,
      },
      env,
    );
    const saved = JSON.parse(fs.readFileSync(transcriptPath, "utf8"));
    assert.equal(saved.summary, "开发中｜Gemini CLI 标题扩展｜实现 MCP 与钩子");
    assert.equal(saved.messages.length, 1);
    assert.equal(saved.messages[0].content, "帮我适配 Gemini CLI 的会话标题");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Gemini CLI：AfterAgent 首轮纯聊天自动兜底，以及 JSONL 会话记录与外部段锁", async () => {
  const { handleGeminiHook } = await importScript(path.join(GEMINI_SCRIPTS, "hook.mjs"));
  const { updateSessionTitle } = await importScript(path.join(GEMINI_SCRIPTS, "state.mjs"));

  const tempRoot = makeTempDir();
  const dataDir = path.join(tempRoot, "data");
  const ttyFile = path.join(tempRoot, "mock.tty");
  const jsonlPath = path.join(tempRoot, "session-002.jsonl");
  fs.writeFileSync(
    jsonlPath,
    [
      JSON.stringify({ sessionId: "gem-sess-002", summary: "" }),
      JSON.stringify({ type: "user", content: "解释一下 TCP 三次握手" }),
    ].join("\n") + "\n",
  );

  const env = {
    GEMINI_TITLE_DATA_DIR: dataDir,
    GEMINI_TITLE_TTY: ttyFile,
  };

  try {
    await handleGeminiHook(
      {
        hook_event_name: "SessionStart",
        session_id: "gem-sess-002",
        cwd: tempRoot,
        transcript_path: jsonlPath,
      },
      env,
    );
    await handleGeminiHook(
      {
        hook_event_name: "BeforeAgent",
        session_id: "gem-sess-002",
        cwd: tempRoot,
        transcript_path: jsonlPath,
        prompt: "解释一下 TCP 三次握手",
      },
      env,
    );
    // 首轮未调 MCP 工具，AfterAgent 自动用确定性兜底标题刷新终端
    await handleGeminiHook(
      {
        hook_event_name: "AfterAgent",
        session_id: "gem-sess-002",
        cwd: tempRoot,
        transcript_path: jsonlPath,
        prompt: "解释一下 TCP 三次握手",
      },
      env,
    );
    const ttyAfterFallback = fs.readFileSync(ttyFile, "utf8");
    assert.match(ttyAfterFallback, /\u001B\]0;聊天｜.*TCP.*｜刚开始\u0007/);

    // SessionEnd 同步更新 JSONL 首行 header 的 summary，保留后续消息行
    await handleGeminiHook(
      {
        hook_event_name: "SessionEnd",
        session_id: "gem-sess-002",
        cwd: tempRoot,
        transcript_path: jsonlPath,
      },
      env,
    );
    const lines = fs.readFileSync(jsonlPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    const header = JSON.parse(lines[0]);
    assert.match(header.summary, /^聊天｜.*｜刚开始$/);
    assert.equal(JSON.parse(lines[1]).content, "解释一下 TCP 三次握手");

    // 外部手动改动了 summary 的中间段，下次工具更新时应锁定并保留该中间段
    header.summary = "聊天｜网络协议问答｜刚开始";
    fs.writeFileSync(jsonlPath, `${JSON.stringify(header)}\n${lines[1]}\n`);
    const nextRes = await updateSessionTitle({
      args: { session_id: "gem-sess-002", status: "已完成", summary: "别改这里", progress: "解答完毕" },
      cwd: tempRoot,
      env,
    });
    assert.equal(nextRes.ok, true);
    assert.equal(nextRes.title, "已完成｜网络协议问答｜解答完毕");
    assert.deepEqual(nextRes.locked, ["summary"]);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("终端控制序列过滤：防止转义字符或换行注入", async () => {
  const { formatOscTitleSequence } = await importScript(path.join(GEMINI_SCRIPTS, "terminal.mjs"));
  const seq = formatOscTitleSequence("开发中｜\u001B]0;evil\u0007摘要\n换行｜进展");
  assert.equal(seq, "\u001B]0;开发中｜摘要 换行｜进展\u0007");
});

test("Gemini CLI 防回归：单行 .jsonl 不被写坏、软链目录命中、多终端不串会话、历史非三段 summary 保护", async () => {
  const { handleGeminiHook } = await importScript(path.join(GEMINI_SCRIPTS, "hook.mjs"));
  const { updateSessionTitle } = await importScript(path.join(GEMINI_SCRIPTS, "state.mjs"));
  const { writeTranscriptSummary } = await importScript(path.join(GEMINI_SCRIPTS, "transcript.mjs"));

  const tempRoot = makeTempDir();
  const dataDir = path.join(tempRoot, "data");
  const ttyFile = path.join(tempRoot, "mock.tty");
  const realWorkspaceA = path.join(tempRoot, "real-a");
  const realWorkspaceB = path.join(tempRoot, "real-b");
  const unknownWorkspace = path.join(tempRoot, "other-c");
  const symlinkWorkspaceA = path.join(tempRoot, "link-a");
  fs.mkdirSync(realWorkspaceA, { recursive: true });
  fs.mkdirSync(realWorkspaceB, { recursive: true });
  fs.mkdirSync(unknownWorkspace, { recursive: true });
  fs.symlinkSync(realWorkspaceA, symlinkWorkspaceA);

  const env = { GEMINI_TITLE_DATA_DIR: dataDir, GEMINI_TITLE_TTY: ttyFile };

  try {
    // 1. 单行 .jsonl 写回后仍必须是单行 JSONL，绝不能被格式化成多行 JSON
    const singleLineJsonl = path.join(tempRoot, "single.jsonl");
    fs.writeFileSync(singleLineJsonl, `${JSON.stringify({ sessionId: "s-single", summary: "" })}\n`);
    const writeRes = writeTranscriptSummary(singleLineJsonl, "开发中｜单行日志测试｜验证格式");
    assert.equal(writeRes.updated, true);
    assert.equal(writeRes.format, "jsonl");
    const rawLines = fs.readFileSync(singleLineJsonl, "utf8").trim().split("\n");
    assert.equal(rawLines.length, 1);
    assert.equal(JSON.parse(rawLines[0]).summary, "开发中｜单行日志测试｜验证格式");

    // 2. 软链工作目录精确命中 + 多项目并开时未知 cwd 不串会话
    await handleGeminiHook(
      { hook_event_name: "SessionStart", session_id: "sess-a", cwd: realWorkspaceA },
      env,
    );
    await handleGeminiHook(
      { hook_event_name: "SessionStart", session_id: "sess-b", cwd: realWorkspaceB },
      env,
    );
    const hitBySymlink = await updateSessionTitle({
      args: { status: "开发中", summary: "项目 A", progress: "开发" },
      cwd: symlinkWorkspaceA,
      env,
    });
    assert.equal(hitBySymlink.ok, true);
    assert.equal(hitBySymlink.title, "开发中｜项目 A｜开发");

    const unknownCwdRes = await updateSessionTitle({
      args: { status: "开发中", summary: "未知项目", progress: "测试" },
      cwd: unknownWorkspace,
      env,
    });
    assert.equal(unknownCwdRes.ok, false);
    assert.equal(unknownCwdRes.code, "no_session");

    // 3. 历史旧会话已有非三段 summary：保守整名保护，工具和 SessionEnd 均不覆盖
    const legacyTranscript = path.join(tempRoot, "legacy.json");
    fs.writeFileSync(
      legacyTranscript,
      JSON.stringify({ sessionId: "sess-legacy", summary: "历史自定义名称", messages: [] }),
    );
    await handleGeminiHook(
      {
        hook_event_name: "SessionStart",
        session_id: "sess-legacy",
        cwd: realWorkspaceA,
        transcript_path: legacyTranscript,
      },
      env,
    );
    const legacyTry = await updateSessionTitle({
      args: { session_id: "sess-legacy", status: "摸底", summary: "试图覆盖", progress: "开始" },
      cwd: realWorkspaceA,
      env,
    });
    assert.equal(legacyTry.ok, true);
    assert.equal(legacyTry.protected, true);
    await handleGeminiHook(
      {
        hook_event_name: "SessionEnd",
        session_id: "sess-legacy",
        cwd: realWorkspaceA,
        transcript_path: legacyTranscript,
      },
      env,
    );
    assert.equal(JSON.parse(fs.readFileSync(legacyTranscript, "utf8")).summary, "历史自定义名称");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Gemini CLI 按真实对话轮次（BeforeAgent）在 5 轮内定型，进入实施阶段提前锁定", async () => {
  const { handleGeminiHook } = await importScript(path.join(GEMINI_SCRIPTS, "hook.mjs"));
  const { updateSessionTitle } = await importScript(path.join(GEMINI_SCRIPTS, "state.mjs"));
  const tempRoot = makeTempDir("gem-lock5-");
  const dataDir = path.join(tempRoot, "data");
  const workspace = path.join(tempRoot, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  const env = { GEMINI_TITLE_DATA_DIR: dataDir, GEMINI_TITLE_TTY_PATH: path.join(tempRoot, "tty") };

  try {
    // 1. 实施阶段提前定型
    const sidImpl = "gem-impl-001";
    await handleGeminiHook({ hook_event_name: "SessionStart", session_id: sidImpl, cwd: workspace }, env);
    await handleGeminiHook({ hook_event_name: "BeforeAgent", session_id: sidImpl, cwd: workspace, prompt: "先看看架构" }, env);
    const r1 = await updateSessionTitle({
      args: { session_id: sidImpl, status: "摸底", summary: "架构现状排查", progress: "读源码" },
      cwd: workspace,
      env,
    });
    assert.equal(r1.summaryAutoLocked, false);

    await handleGeminiHook({ hook_event_name: "BeforeAgent", session_id: sidImpl, cwd: workspace, prompt: "开始改状态机" }, env);
    const r2 = await updateSessionTitle({
      args: { session_id: sidImpl, status: "开发中", summary: "中间段 5 轮定型", progress: "实现锁策略" },
      cwd: workspace,
      env,
    });
    assert.equal(r2.title, "开发中｜中间段 5 轮定型｜实现锁策略");
    assert.equal(r2.summaryAutoLocked, true);

    await handleGeminiHook({ hook_event_name: "BeforeAgent", session_id: sidImpl, cwd: workspace, prompt: "跑回归" }, env);
    const r3 = await updateSessionTitle({
      args: { session_id: sidImpl, status: "测试", summary: "单步测试操作", progress: "跑回归" },
      cwd: workspace,
      env,
    });
    assert.equal(r3.title, "测试｜中间段 5 轮定型｜跑回归");

    // 2. 讨论阶段满 5 轮后硬锁定
    const sidTurn = "gem-turn-002";
    await handleGeminiHook({ hook_event_name: "SessionStart", session_id: sidTurn, cwd: workspace }, env);
    for (let i = 1; i <= 5; i += 1) {
      await handleGeminiHook({ hook_event_name: "BeforeAgent", session_id: sidTurn, cwd: workspace, prompt: `第${i}轮讨论` }, env);
    }
    const t5 = await updateSessionTitle({
      args: { session_id: sidTurn, status: "方案", summary: "五轮定型方案", progress: "定稿" },
      cwd: workspace,
      env,
    });
    assert.equal(t5.summaryAutoLocked, true);

    await handleGeminiHook({ hook_event_name: "BeforeAgent", session_id: sidTurn, cwd: workspace, prompt: "第6轮继续聊" }, env);
    const t6 = await updateSessionTitle({
      args: { session_id: sidTurn, status: "待确认", summary: "第6轮试图改写", progress: "等拍板" },
      cwd: workspace,
      env,
    });
    assert.equal(t6.title, "待确认｜五轮定型方案｜等拍板");
    assert.equal(t6.summaryAutoLocked, true);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Gemini CLI 回归：非法参数不污染轮次/自动锁定状态，跨语言自定义状态词自动锁 status", async () => {
  const { handleGeminiHook } = await importScript(path.join(GEMINI_SCRIPTS, "hook.mjs"));
  const { loadState, reconcileWithExternalSummary, stateFilePath, updateSessionTitle } =
    await importScript(path.join(GEMINI_SCRIPTS, "state.mjs"));

  const tempRoot = makeTempDir();
  const dataDir = path.join(tempRoot, "data");
  const workspace = path.join(tempRoot, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const env = { GEMINI_TITLE_DATA_DIR: dataDir };

  try {
    // 1. 跨语言手改包含自定义状态词时锁定 status 段
    const reconciled = reconcileWithExternalSummary(
      {
        version: 1,
        session_id: "gem-cross-lang",
        language: "zh",
        cwd: workspace,
        transcript_path: "",
        last_applied_title: "开发中｜主题｜实现",
        locked_segments: [],
        summary_auto_locked: false,
        user_turn_count: 2,
        whole_name_protected: false,
        protection_reason: null,
        user_messages: [],
      },
      "Reviewing | Custom Topic | Check PR",
    );
    assert.equal(reconciled.language, "en");
    assert.equal(reconciled.summary_auto_locked, true);
    assert.deepEqual(reconciled.locked_segments, ["status"]);

    // 2. 非法状态词调用不得修改持久化 user_turn_count 与 summary_auto_locked
    const sid = "gem-invalid-no-pollute";
    const transcriptPath = path.join(tempRoot, "session-invalid.json");
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        sessionId: sid,
        messages: [
          { type: "user", content: "第1轮" },
          { type: "user", content: "第2轮" },
          { type: "user", content: "第3轮" },
          { type: "user", content: "第4轮" },
          { type: "user", content: "第5轮" },
          { type: "user", content: "第6轮" },
        ],
      }),
    );
    await handleGeminiHook(
      { hook_event_name: "SessionStart", session_id: sid, cwd: workspace, transcript_path: transcriptPath },
      env,
    );
    const bad = await updateSessionTitle({
      args: { session_id: sid, status: "非法状态！超长句子描述", summary: "测试", progress: "校验" },
      cwd: workspace,
      env,
    });
    assert.equal(bad.ok, false);
    const persisted = loadState(stateFilePath(dataDir, sid), sid, { language: "zh", cwd: workspace });
    assert.equal(persisted.user_turn_count, 0);
    assert.equal(persisted.summary_auto_locked, false);

    // 3. config.json 切换 strict 模式并配置 customStatuses
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({ language: "zh", statusMode: "strict", customStatuses: ["审查中"] }),
    );
    const strictRejected = await updateSessionTitle({
      args: { session_id: sid, status: "生产发布中", summary: "严格模式校验", progress: "尝试发布" },
      cwd: workspace,
      env,
    });
    assert.equal(strictRejected.ok, false);
    assert.equal(strictRejected.code, "invalid_status");

    const strictAllowed = await updateSessionTitle({
      args: { session_id: sid, status: "审查中", summary: "严格模式校验", progress: "复核变更" },
      cwd: workspace,
      env,
    });
    assert.equal(strictAllowed.ok, true);
    assert.equal(strictAllowed.title, "审查中｜严格模式校验｜复核变更");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
