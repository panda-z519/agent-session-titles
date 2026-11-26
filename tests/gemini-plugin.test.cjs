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

    // 4. 非法状态词应返回错误
    const badRes = await handleJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "set_session_title",
          arguments: { status: "未知状态", progress: "测试" },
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
