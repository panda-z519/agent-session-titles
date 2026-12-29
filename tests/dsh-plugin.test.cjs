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

test("DSH 中间段在进入实施阶段提前定型锁定，且满 5 轮硬锁定不再漂移", async () => {
  const { apply } = await indexPromise;
  const { ctx, tools, listeners, state } = createMockContext();
  apply(ctx, { language: "zh", maxTitleBytes: 80 });

  // 1. 实施阶段提前定型：第 1 轮摸底可改，第 2 轮进入「开发中」定型，第 3 轮试图改 summary 被锁定
  const implEvents = [userEvent(1, "分析标题漂移问题")];
  const sessionImpl = createSession(implEvents);
  state.session = sessionImpl;
  const r1 = await tools[0].execute(
    { status: "摸底", summary: "标题漂移调研", progress: "查看现状" },
    { agent: { session: sessionImpl }, signal: new AbortController().signal },
  );
  assert.equal(r1.title, "摸底｜标题漂移调研｜查看现状");
  implEvents.push(titleEvent(2, r1.title, { kind: "provider", provider: "agent-session-titles" }));

  implEvents.push(userEvent(3, "开始实现 5 轮定型"));
  const r2 = await tools[0].execute(
    { status: "开发中", summary: "中间段 5 轮定型", progress: "改状态机" },
    { agent: { session: sessionImpl }, signal: new AbortController().signal },
  );
  assert.equal(r2.title, "开发中｜中间段 5 轮定型｜改状态机");
  implEvents.push(titleEvent(4, r2.title, { kind: "provider", provider: "agent-session-titles" }));

  implEvents.push(userEvent(5, "跑回归测试"));
  const r3 = await tools[0].execute(
    { status: "测试", summary: "单步测试操作", progress: "跑回归" },
    { agent: { session: sessionImpl }, signal: new AbortController().signal },
  );
  assert.equal(r3.title, "测试｜中间段 5 轮定型｜跑回归");

  // 2. 讨论阶段满 5 轮后硬锁定：第 6 轮再改 summary 必须忽略
  state.title = undefined;
  const turnEvents = [
    userEvent(1, "先聊架构"),
    userEvent(2, "对比方案"),
    userEvent(3, "讨论边界"),
    userEvent(4, "确认细节"),
    userEvent(5, "定方案"),
  ];
  const sessionTurns = createSession(turnEvents);
  state.session = sessionTurns;
  const t5 = await tools[0].execute(
    { status: "方案", summary: "最终架构定稿", progress: "形成方案" },
    { agent: { session: sessionTurns }, signal: new AbortController().signal },
  );
  assert.equal(t5.title, "方案｜最终架构定稿｜形成方案");
  turnEvents.push(titleEvent(6, t5.title, { kind: "provider", provider: "agent-session-titles" }));

  turnEvents.push(userEvent(7, "再确认一个问题"));
  const t6 = await tools[0].execute(
    { status: "待确认", summary: "试图第 6 轮改写", progress: "等确认" },
    { agent: { session: sessionTurns }, signal: new AbortController().signal },
  );
  assert.equal(t6.title, "待确认｜最终架构定稿｜等确认");

  // 3. 第 5 轮定型锁定后，即使中间段字数偏长，第 6 轮新用户消息也不应触发 watcher 覆写
  const longLockedTitle = "方案｜这是一段超过十二个汉字的定型中间段｜整理";
  turnEvents.push(titleEvent(8, longLockedTitle, { kind: "provider", provider: "agent-session-titles" }));
  state.title = { title: longLockedTitle, source: { kind: "provider", provider: "agent-session-titles" } };
  const refreshBefore = state.refreshCalls;
  const userMsg8 = userEvent(9, "第 7 轮消息");
  turnEvents.push(userMsg8);
  // 触发 watcher
  listeners.get("session/event")(sessionTurns, userMsg8);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(state.refreshCalls, refreshBefore);
});

test("DSH 支持默认灵活状态与 strict + customStatuses 配置", async () => {
  const { apply } = await indexPromise;
  const flex = createMockContext();
  apply(flex.ctx, { language: "zh", maxTitleBytes: 80 });
  const flexSession = createSession([userEvent(1, "发版成本票二期")]);
  flex.state.session = flexSession;
  const rFlex = await flex.tools[0].execute(
    { status: "生产发布中", summary: "成本票二期上线", progress: "滚动发布" },
    { agent: { session: flexSession }, signal: new AbortController().signal },
  );
  assert.equal(rFlex.title, "生产发布中｜成本票二期上线｜滚动发布");

  const strict = createMockContext();
  apply(strict.ctx, { language: "zh", maxTitleBytes: 80, statusMode: "strict", customStatuses: ["审查中"] });
  const strictSession = createSession([userEvent(1, "代码审查")]);
  strict.state.session = strictSession;
  await assert.rejects(
    () =>
      strict.tools[0].execute(
        { status: "生产发布中", summary: "严格模式", progress: "拒绝" },
        { agent: { session: strictSession }, signal: new AbortController().signal },
      ),
    /状态词不合法/,
  );
  const rCustom = await strict.tools[0].execute(
    { status: "审查中", summary: "严格模式", progress: "核对改动" },
    { agent: { session: strictSession }, signal: new AbortController().signal },
  );
  assert.equal(rCustom.title, "审查中｜严格模式｜核对改动");
});
