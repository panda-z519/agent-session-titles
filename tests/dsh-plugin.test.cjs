const test = require("node:test");
const assert = require("node:assert/strict");

const indexPromise = import("../plugins/dsh-session-titles/lib/index.js");

function titleEvent(seq, title, source) {
  return {
    seq,
    type: "session/title",
    time: seq,
    data: { title, messageSeqs: [1], source },
  };
}

function userEvent(seq, text) {
  return {
    seq,
    type: "user/message",
    time: seq,
    data: {
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text }],
    },
  };
}

function createMockContext() {
  const providers = [];
  const tools = [];
  const sections = [];
  const listeners = new Map();
  const state = { title: undefined, refreshCalls: 0 };
  const ctx = {
    logger: { warn() {} },
    sessionTitle: {
      register(provider) {
        providers.push(provider);
        return () => {};
      },
      get() {
        return state.title;
      },
      async refresh() {
        state.refreshCalls += 1;
        const provider = providers[0];
        const session = state.session;
        const result = await provider.generate({
          session,
          messages: [{ seq: 1, text: "把这个项目兼容 DSH" }],
          currentTitle: state.title,
          signal: new AbortController().signal,
        });
        state.title = {
          title: result.title,
          source: { kind: "provider", provider: "agent-session-titles" },
        };
        return state.title;
      },
    },
    tools: {
      register(tool) {
        tools.push(tool);
        return () => {};
      },
    },
    systemPrompt: {
      getSectionOrder() {
        return 2300;
      },
      section(section) {
        sections.push(section);
        return () => {};
      },
    },
    on(event, listener) {
      listeners.set(event, listener);
      return () => {};
    },
    effect(fn) {
      fn();
    },
  };
  return { ctx, providers, tools, sections, listeners, state };
}

function createSession(events, header = {}) {
  return {
    id: "session-1",
    header,
    snapshotEvents: () => events,
  };
}

test("apply 注册 provider、工具和系统提示段", async () => {
  const { apply } = await indexPromise;
  const { ctx, providers, tools, sections } = createMockContext();
  apply(ctx, { language: "zh" });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, "agent-session-titles");
  assert.equal(providers[0].automatic, "first-prompt");
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "set_session_title");
  assert.equal(sections.length, 1);
  assert.match(sections[0].text, /set_session_title/);
});

test("provider 无标题时返回三段式兜底", async () => {
  const { apply } = await indexPromise;
  const { ctx, providers } = createMockContext();
  apply(ctx, { language: "zh" });
  const events = [userEvent(1, "把这个项目兼容 DSH")];
  const session = createSession(events);
  const result = await providers[0].generate({
    session,
    messages: [{ seq: 1, text: "把这个项目兼容 DSH" }],
    currentTitle: undefined,
    signal: new AbortController().signal,
  });
  assert.match(result.title, /^聊天｜/);
  assert.match(result.title, /刚开始$/);
  assert.deepEqual(result.messageSeqs, [1]);
});

test("apply 支持英文配置", async () => {
  const { apply } = await indexPromise;
  const { ctx, providers, sections } = createMockContext();
  apply(ctx, { language: "en" });
  assert.match(sections[0].text, /Session title/);
  const result = await providers[0].generate({
    session: createSession([userEvent(1, "Make the title work")]),
    messages: [{ seq: 1, text: "Make the title work" }],
    currentTitle: undefined,
    signal: new AbortController().signal,
  });
  assert.match(result.title, /^Chatting \| /);
  assert.match(result.title, /Starting$/);
});

test("provider 自动修正截断的中间段", async () => {
  const { apply } = await indexPromise;
  const { ctx, providers } = createMockContext();
  apply(ctx, { language: "zh" });
  const bad = "聊天｜这个项目需要兼容当前软件 deepseek harness 的｜刚开始";
  const events = [
    userEvent(1, "这个项目需要兼容当前软件 deepseek harness 的会话命名，找出合理方案"),
    titleEvent(2, bad, { kind: "provider", provider: "agent-session-titles" }),
  ];
  const session = createSession(events);
  const result = await providers[0].generate({
    session,
    messages: [{ seq: 1, text: "这个项目需要兼容当前软件 deepseek harness 的会话命名，找出合理方案" }],
    currentTitle: {
      title: bad,
      source: { kind: "provider", provider: "agent-session-titles" },
    },
    signal: new AbortController().signal,
  });
  assert.equal(result.title, "聊天｜DeepSeek Harness 会话命名｜刚开始");
});

test("工具合并后通过 refresh 提交标题", async () => {
  const { apply } = await indexPromise;
  const { ctx, tools, state } = createMockContext();
  apply(ctx, { language: "zh" });
  const events = [userEvent(1, "把这个项目兼容 DSH")];
  const session = createSession(events);
  state.session = session;

  const tool = tools[0];
  const result = await tool.execute(
    { status: "开发中", summary: "DSH 兼容", progress: "实现插件" },
    { agent: { session }, signal: new AbortController().signal },
  );
  assert.equal(result.changed, true);
  assert.equal(result.title, "开发中｜DSH 兼容｜实现插件");
  assert.equal(state.refreshCalls, 1);
  assert.equal(state.title.title, result.title);
});

test("工具使用 summary 更新整个会话摘要", async () => {
  const { apply } = await indexPromise;
  const { ctx, tools, state } = createMockContext();
  apply(ctx, { language: "zh" });
  const events = [
    userEvent(1, "这个项目需要兼容 DeepSeek Harness 的会话命名"),
    userEvent(2, "中间段的要根据整个会话进行简短总结"),
  ];
  const session = createSession(events);
  state.session = session;
  const result = await tools[0].execute(
    { status: "开发中", summary: "DSH 会话标题总结", progress: "实现摘要" },
    { agent: { session }, signal: new AbortController().signal },
  );
  assert.equal(result.title, "开发中｜DSH 会话标题总结｜实现摘要");
});

test("provider 用整个会话生成兜底摘要", async () => {
  const { apply } = await indexPromise;
  const { ctx, providers } = createMockContext();
  apply(ctx, { language: "zh" });
  const result = await providers[0].generate({
    session: createSession([]),
    messages: [
      { seq: 1, text: "这个项目需要兼容 DeepSeek Harness 的会话命名" },
      { seq: 2, text: "中间段的要根据整个会话进行简短总结" },
    ],
    currentTitle: undefined,
    signal: new AbortController().signal,
  });
  assert.match(result.title, /DeepSeek Harness 会话命名/);
});

test("手动改名后下一次用户消息触发 refresh 并保留手改段", async () => {
  const { apply } = await indexPromise;
  const { ctx, tools, listeners, state } = createMockContext();
  apply(ctx, { language: "zh" });
  const events = [userEvent(1, "把这个项目兼容 DSH")];
  const session = createSession(events);
  state.session = session;
  state.title = {
    title: "开发中｜把这个项目兼容 DSH｜实现插件",
    source: { kind: "provider", provider: "agent-session-titles" },
  };
  events.push(titleEvent(2, state.title.title, state.title.source));
  events.push(titleEvent(3, "开发中｜把这个项目兼容 DSH｜手改进展", { kind: "user" }));
  state.title = {
    title: "开发中｜把这个项目兼容 DSH｜手改进展",
    source: { kind: "user" },
  };

  listeners.get("session/event")(session, userEvent(4, "继续"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(state.refreshCalls, 1);
  assert.equal(state.title.title, "开发中｜把这个项目兼容 DSH｜手改进展");
  assert.equal(state.title.source.kind, "provider");
});

test("自由格式标题下工具拒绝覆盖", async () => {
  const { apply } = await indexPromise;
  const { ctx, tools, state } = createMockContext();
  apply(ctx, { language: "zh" });
  const events = [
    userEvent(1, "把这个项目兼容 DSH"),
    titleEvent(2, "开发中｜把这个项目兼容 DSH｜实现", {
      kind: "provider",
      provider: "agent-session-titles",
    }),
    titleEvent(3, "我的自定义标题", { kind: "user" }),
  ];
  const session = createSession(events);
  state.session = session;
  state.title = { title: "我的自定义标题", source: { kind: "user" } };

  await assert.rejects(
    () =>
      tools[0].execute(
        { status: "开发中", progress: "实现插件" },
        { agent: { session }, signal: new AbortController().signal },
      ),
    /自由格式/,
  );
});

test("子代理工具调用是 no-op", async () => {
  const { apply } = await indexPromise;
  const { ctx, tools, state } = createMockContext();
  apply(ctx, { language: "zh" });
  const session = createSession([], { origin: "subagent" });
  state.session = session;
  const result = await tools[0].execute(
    { status: "开发中", progress: "实现插件" },
    { agent: { session }, signal: new AbortController().signal },
  );
  assert.equal(result.changed, false);
  assert.match(result.note, /子代理/);
  assert.equal(state.refreshCalls, 0);
});

test("超 80 字节时工具返回截断提醒且接受零歧义状态变体", async () => {
  const { apply } = await indexPromise;
  const { ctx, tools, state } = createMockContext();
  apply(ctx, { language: "zh", maxTitleBytes: 80 });
  const session = createSession([userEvent(1, "排查代理测试失败")]);
  state.session = session;
  const result = await tools[0].execute(
    {
      status: "测试中",
      summary: "代理测试失败与窗口聚合排查",
      progress: "已定位根因并给出完整修复方案与回归测试",
    },
    { agent: { session }, signal: new AbortController().signal },
  );
  assert.equal(result.changed, true);
  assert.ok(result.title.startsWith("测试｜"));
  assert.ok(Buffer.byteLength(result.title, "utf8") <= 80);
  assert.match(result.note, /截断/);
});
