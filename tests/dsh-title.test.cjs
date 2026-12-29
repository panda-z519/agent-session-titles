const test = require("node:test");
const assert = require("node:assert/strict");

const titlePromise = import("../plugins/dsh-session-titles/lib/title.js");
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

function makeSession(events, header = {}) {
  return {
    id: header.id ?? "session-1",
    header,
    snapshotEvents: () => events,
  };
}

test("normalizeText 去控制字符并折叠空白", async () => {
  const { normalizeText } = await titlePromise;
  assert.equal(normalizeText("  a\u001b[31mb\u001b[0m\n c  "), "ab c");
  assert.equal(normalizeText("\u202Eevil\u202C"), "evil");
});

test("parseTitle 支持中英文分隔符并拒绝歧义/非法格式", async () => {
  const { parseTitle } = await titlePromise;
  assert.deepEqual(parseTitle("开发中｜会话标题｜适配 DSH"), {
    language: "zh",
    parts: ["开发中", "会话标题", "适配 DSH"],
  });
  assert.deepEqual(parseTitle("Building | Session titles | Add DSH"), {
    language: "en",
    parts: ["Building", "Session titles", "Add DSH"],
  });
  assert.equal(parseTitle("开发中｜会话标题 | 适配 DSH"), null);
  assert.equal(parseTitle("开发中｜会话标题"), null);
  assert.equal(parseTitle("开发中｜｜适配"), null);
  assert.equal(parseTitle(""), null);
});

test("formatTitle 与 validateStatus", async () => {
  const { formatTitle, validateStatus } = await titlePromise;
  assert.equal(formatTitle(["开发中", "标题", "实现"], "zh"), "开发中｜标题｜实现");
  assert.equal(formatTitle(["Building", "Titles", "Work"], "en"), "Building | Titles | Work");
  assert.equal(formatTitle(["", "标题", "实现"], "zh"), "");
  assert.equal(validateStatus("开发中", "zh"), "开发中");
  assert.equal(validateStatus("Building", "en"), "Building");
  // 默认灵活模式放行 2–6 字无标点精准状态，同时拒绝长句、标点、路径、跨语言
  assert.equal(validateStatus("生产发布中", "zh"), "生产发布中");
  assert.equal(validateStatus("审查中", "zh"), "审查中");
  assert.equal(validateStatus("生产验收中", "zh"), "生产验收中");
  assert.equal(validateStatus("K3s发布中", "zh"), "K3s发布中");
  assert.equal(validateStatus("Prod deploy", "en"), "Prod deploy");
  assert.equal(validateStatus("Code review", "en"), "Code review");
  assert.equal(validateStatus("生产发布中！", "zh"), null);
  assert.equal(validateStatus("正在进行漫长的生产发布流程", "zh"), null);
  assert.equal(validateStatus("Building", "zh"), null);
  assert.equal(validateStatus("测", "zh"), null);
  assert.equal(validateStatus("测试", "en"), null);
  // 严格模式仍拒绝白名单外词，并放行 customStatuses
  assert.equal(validateStatus("瞎写", "zh", { statusMode: "strict" }), null);
  assert.equal(validateStatus("生产发布中", "zh", { statusMode: "strict" }), null);
  assert.equal(
    validateStatus("生产发布中", "zh", { statusMode: "strict", customStatuses: ["生产发布中"] }),
    "生产发布中",
  );
});

test("fallbackTitle 生成三段式且不超过字节预算", async () => {
  const { fallbackTitle, parseTitle } = await titlePromise;
  const zh = fallbackTitle("这个项目需要兼容 DeepSeek Harness 的会话命名", "zh", 80);
  assert.ok(Buffer.byteLength(zh, "utf8") <= 80);
  assert.deepEqual(parseTitle(zh)?.parts[0], "聊天");
  assert.equal(parseTitle(zh)?.parts[1], "DeepSeek Harness 会话命名");
  assert.deepEqual(parseTitle(zh)?.parts[2], "刚开始");

  const en = fallbackTitle("Make the session titles work", "en", 80);
  assert.ok(Buffer.byteLength(en, "utf8") <= 80);
  assert.equal(parseTitle(en)?.parts[0], "Chatting");
});

test("topicFromMessage 提取短主题而不是截断整句", async () => {
  const { topicFromMessage } = await titlePromise;
  assert.equal(
    topicFromMessage("这个项目需要兼容当前软件 deepseek harness 的会话命名，找出合理方案", "zh", 60),
    "DeepSeek Harness 会话命名",
  );
  assert.equal(topicFromMessage("帮我修复登录页的样式问题", "zh", 60), "登录页 样式问题");
  assert.equal(topicFromMessage("这个中间部分的文案太丑了", "zh", 60), "中间部分 文案太丑");
  assert.equal(topicFromMessage("Make the session titles work", "en", 60), "Session titles work");
  assert.equal(topicFromMessage("", "zh", 60), "");
  assert.equal(
    topicFromMessage(
      "/Users/zsq/Downloads/WeTypeInstaller.app /Users/zsq/Downloads/DoubaoImeInstaller_v1000302.app\n\n这三个输入法，我想做到将对应的我个人的输入词频信息互相导入导出。验证一下方案",
      "zh",
      60,
    ),
    "这三个输入法",
  );
  assert.equal(
    topicFromMessage("/Users/zsq/Downloads/WeTypeInstaller.app", "zh", 60),
    "WeTypeInstaller",
  );
});

test("looksLikeBadTopic 识别截断整句", async () => {
  const { looksLikeBadTopic } = await titlePromise;
  assert.equal(looksLikeBadTopic("这个项目需要兼容当前软件 deepseek harness 的", "zh"), true);
  assert.equal(looksLikeBadTopic("DeepSeek Harness 会话命名", "zh"), false);
  assert.equal(looksLikeBadTopic("登录页 样式问题", "zh"), false);
  assert.equal(looksLikeBadTopic("Make the session titles work", "en"), true);
  assert.equal(looksLikeBadTopic("session titles", "en"), false);
  assert.equal(looksLikeBadTopic("/Users/zsq/Downloads/WeTypeInstaller.app", "zh"), true);
  assert.equal(looksLikeBadTopic("WeTypeInstaller", "zh"), false);
});

test("summarizeConversation 从整个会话选摘要", async () => {
  const { summarizeConversation } = await titlePromise;
  assert.equal(
    summarizeConversation(
      [
        "这个项目需要兼容 DeepSeek Harness 的会话命名",
        "中间段的要根据整个会话进行简短总结",
        "把插件装到 desktop",
      ],
      "zh",
      60,
    ),
    "DeepSeek Harness 会话命名",
  );
  assert.equal(
    summarizeConversation(
      [
        "/Users/zsq/Downloads/WeTypeInstaller.app",
        "这三个输入法，我想做到将对应的我个人的输入词频信息互相导入导出。验证一下方案",
      ],
      "zh",
      60,
    ),
    "这三个输入法",
  );
});

test("mergeTitle 用 summary 更新整个会话摘要", async () => {
  const { mergeTitle } = await titlePromise;
  const result = mergeTitle({
    current: { title: "聊天｜旧摘要｜刚开始" },
    state: { lastAuto: "聊天｜旧摘要｜刚开始", locks: [], whole: false },
    args: { status: "开发中", summary: "DSH 会话标题总结", progress: "实现插件" },
    language: "zh",
    maxBytes: 80,
    messages: ["这个项目需要兼容 DeepSeek Harness 的会话命名", "中间段要总结整个会话"],
  });
  assert.equal(result.title, "开发中｜DSH 会话标题总结｜实现插件");
});

test("fitTitle 先裁进展，再裁初始需求", async () => {
  const { fitTitle, parseTitle } = await titlePromise;
  const title = fitTitle(
    ["开发中", "一个非常非常长的初始需求描述", "一个同样非常非常长的当前进展描述"],
    "zh",
    60,
  );
  assert.ok(Buffer.byteLength(title, "utf8") <= 60);
  const parsed = parseTitle(title);
  assert.equal(parsed.parts[0], "开发中");
  assert.ok(parsed.parts[1].length > 0);
  assert.ok(parsed.parts[2].length > 0);
});

test("foldTitleStateEvent 锁定被手动修改的段", async () => {
  const { foldTitleStateEvent } = await titlePromise;
  let state = { lastAuto: null, locks: [], whole: false };
  state = foldTitleStateEvent(state, {
    title: "开发中｜会话标题｜实现插件",
    source: { kind: "provider", provider: "agent-session-titles" },
  });
  assert.equal(state.lastAuto, "开发中｜会话标题｜实现插件");
  assert.deepEqual(state.locks, []);

  state = foldTitleStateEvent(state, {
    title: "开发中｜会话标题｜手改进展",
    source: { kind: "user" },
  });
  assert.deepEqual(state.locks, ["progress"]);
  assert.equal(state.whole, false);

  state = foldTitleStateEvent(state, {
    title: "已完成｜会话标题｜手改进展",
    source: { kind: "user" },
  });
  assert.deepEqual(state.locks, ["status", "progress"]);
});

test("foldTitleStateEvent 处理自由格式与恢复", async () => {
  const { foldTitleStateEvent } = await titlePromise;
  let state = { lastAuto: "开发中｜会话标题｜实现", locks: [], whole: false };
  state = foldTitleStateEvent(state, {
    title: "我的自定义标题",
    source: { kind: "user" },
  });
  assert.equal(state.whole, true);

  state = foldTitleStateEvent(state, {
    title: "方案｜会话标题｜重新开始",
    source: { kind: "user" },
  });
  assert.equal(state.whole, false);
  assert.deepEqual(state.locks, []);
  assert.equal(state.lastAuto, "方案｜会话标题｜重新开始");
});

test("mergeTitle 可修正未锁定的中间段并保留已锁定的进展", async () => {
  const { mergeTitle } = await titlePromise;
  const result = mergeTitle({
    current: { title: "开发中｜原始需求｜手改进展" },
    state: { lastAuto: "开发中｜原始需求｜旧进展", locks: ["progress"], whole: false },
    args: { status: "测试", initial_request: "新主题", progress: "自动进展" },
    language: "zh",
    maxBytes: 80,
    firstMessage: "原始需求",
  });
  assert.equal(result.error, undefined);
  assert.equal(result.title, "测试｜新主题｜手改进展");
});

test("mergeTitle 保留用户手动锁定的中间段", async () => {
  const { mergeTitle } = await titlePromise;
  const result = mergeTitle({
    current: { title: "开发中｜手改主题｜进展" },
    state: { lastAuto: "开发中｜原始主题｜进展", locks: ["initial_request"], whole: false },
    args: { status: "测试", initial_request: "新主题", progress: "新进展" },
    language: "zh",
    maxBytes: 80,
    firstMessage: "原始主题",
  });
  assert.equal(result.title, "测试｜手改主题｜新进展");
});

test("mergeTitle 校验状态词与自由格式", async () => {
  const { mergeTitle } = await titlePromise;
  const invalid = mergeTitle({
    current: undefined,
    state: { lastAuto: null, locks: [], whole: false },
    args: { status: "生产发布中！", progress: "进展" },
    language: "zh",
    maxBytes: 80,
    firstMessage: "需求",
  });
  assert.equal(invalid.error, "status");

  const strictInvalid = mergeTitle({
    current: undefined,
    state: { lastAuto: null, locks: [], whole: false },
    args: { status: "生产发布中", progress: "进展" },
    language: "zh",
    maxBytes: 80,
    firstMessage: "需求",
    statusMode: "strict",
  });
  assert.equal(strictInvalid.error, "status");

  const flexibleValid = mergeTitle({
    current: undefined,
    state: { lastAuto: null, locks: [], whole: false },
    args: { status: "生产发布中", summary: "订单服务升级", progress: "灰度滚动" },
    language: "zh",
    maxBytes: 80,
    firstMessage: "需求",
  });
  assert.equal(flexibleValid.error, undefined);
  assert.equal(flexibleValid.title, "生产发布中｜订单服务升级｜灰度滚动");

  const whole = mergeTitle({
    current: { title: "自由格式" },
    state: { lastAuto: null, locks: [], whole: true },
    args: { status: "开发中", progress: "进展" },
    language: "zh",
    maxBytes: 80,
    firstMessage: "需求",
  });
  assert.equal(whole.error, "whole");

  const separator = mergeTitle({
    current: undefined,
    state: { lastAuto: null, locks: [], whole: false },
    args: { status: "开发中", progress: "实现｜插件" },
    language: "zh",
    maxBytes: 80,
    firstMessage: "需求",
  });
  assert.equal(separator.error, "separator");
});

test("foldTitleState 增量折叠并识别第一条用户消息", async () => {
  const { foldTitleState, firstUserMessage } = await indexPromise;
  const events = [
    userEvent(1, "把这个项目兼容 DSH"),
    titleEvent(2, "聊天｜把这个项目兼容 DSH｜刚开始", { kind: "fallback" }),
    titleEvent(3, "开发中｜把这个项目兼容 DSH｜实现插件", {
      kind: "provider",
      provider: "agent-session-titles",
    }),
  ];
  const session = makeSession(events);
  const runtime = { foldCache: new WeakMap() };
  const first = foldTitleState(runtime, session);
  assert.equal(first.lastAuto, "开发中｜把这个项目兼容 DSH｜实现插件");
  assert.equal(firstUserMessage({}, session), "把这个项目兼容 DSH");

  events.push(
    titleEvent(4, "开发中｜把这个项目兼容 DSH｜手改进展", { kind: "user" }),
  );
  const second = foldTitleState(runtime, session);
  assert.deepEqual(second.locks, ["progress"]);
});

test("firstUserMessage 优先使用 titleInput 投影", async () => {
  const { firstUserMessage } = await indexPromise;
  const session = makeSession([]);
  const ctx = {
    sessionProjections: {
      stateOf: () => ({ first: { text: "来自 titleInput 投影" } }),
    },
  };
  assert.equal(firstUserMessage(ctx, session), "来自 titleInput 投影");
});

test("validateStatus 支持零歧义词形变体、灵活短语护栏与严格模式切换", async () => {
  const { validateStatus, shouldAutoLockSummary } = await titlePromise;
  assert.equal(validateStatus("测试中", "zh"), "测试");
  assert.equal(validateStatus("修复中", "zh"), "修复");
  assert.equal(validateStatus("完成", "zh"), "已完成");
  assert.equal(validateStatus("done", "en"), "Completed");
  // 严格模式下拒绝白名单外词
  assert.equal(validateStatus("进行中", "zh", { statusMode: "strict" }), null);
  assert.equal(validateStatus("处理中", "zh", { statusMode: "strict" }), null);
  // 灵活模式下放行精准细分状态，并拒绝超长/标点/路径/报错
  assert.equal(validateStatus("生产验收中", "zh"), "生产验收中");
  assert.equal(validateStatus("审查中", "zh"), "审查中");
  assert.equal(validateStatus("/tmp/deploy.sh", "zh"), null);
  assert.equal(validateStatus("Error: timeout", "en"), null);
  assert.equal(validateStatus("Too many words in status", "en"), null);
  // 前期探索态不提前锁定中间段，灵活实施/交付态提前锁定中间段
  assert.equal(
    shouldAutoLockSummary({ status: "线上排查", summary: "排查超时根因", turnCount: 1, language: "zh" }),
    false,
  );
  assert.equal(
    shouldAutoLockSummary({ status: "生产发布中", summary: "成本票二期上线", turnCount: 2, language: "zh" }),
    true,
  );
  assert.equal(
    shouldAutoLockSummary({ status: "审查中", summary: "核对代码改动", turnCount: 2, language: "zh" }),
    true,
  );
});

test("topicFromMessage 过滤报错原文与无意义短词，保留打招呼与自然语言需求，mergeTitle 报告字节截断", async () => {
  const { topicFromMessage, mergeTitle } = await titlePromise;
  assert.equal(
    topicFromMessage('invalid skill name "头脑风暴" (must be kebab-case)', "zh", 80),
    "报错排查",
  );
  assert.equal(topicFromMessage("SyntaxError: unexpected token", "zh", 80), "报错排查");
  assert.equal(topicFromMessage("使用", "zh", 80), "当前任务");
  // 不应误杀打招呼或以英文 error/invalid 开头的自然语言需求
  assert.equal(topicFromMessage("你好", "zh", 80), "你好");
  assert.notEqual(topicFromMessage("error handling 方案设计", "zh", 80), "报错排查");
  assert.notEqual(topicFromMessage("invalid token 登录页提示优化", "zh", 80), "报错排查");

  const merged = mergeTitle({
    current: undefined,
    state: { lastAuto: null, locks: [], whole: false },
    args: {
      status: "方案",
      summary: "代理测试失败与窗口聚合排查",
      progress: "已定位根因并给出完整修复方案与验证步骤",
    },
    language: "zh",
    maxBytes: 80,
  });
  assert.equal(merged.truncated, true);
  assert.ok(Buffer.byteLength(merged.title, "utf8") <= 80);
});
